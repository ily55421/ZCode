import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogLevel } from "@zcode/contracts";
import {
  LOG_CLEANUP_STARTUP_DELAY_MS,
  cleanupLogRetention,
  createNodeLoggerFactory,
  formatLocalLogDate,
  flushLocalTtftLogs,
  flushLocalLogs,
  NodeJsonlLogWriter,
} from "../src/logging/index.js";
import {
  createStorageFsFaultInjector,
  resetStorageFsFaultInjectorForTests,
  setStorageFsFaultInjectorForTests,
} from "../src/storage/fs-fault-injection.js";

describe("Node logging adapter", () => {
  it("普通日志、TTFT、child 和不同 factory 共用异步保序队列，兼容旧 flush", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-order-"));
    try {
      const first = createNodeLoggerFactory({ logDir }).createLogger("first");
      const second = createNodeLoggerFactory({ logDir }).createLogger("second");
      first.info("one", { event: "tool.started" });
      second.info("two", { event: "ttft.model.first_content" });
      first.child({ sessionId: "child" }).info("three", { event: "tool.completed" });
      expect(await readdir(logDir)).toEqual([]);
      await flushLocalTtftLogs();
      // flush 不关闭进程共享 writer，后续子会话/主会话仍可继续写。
      second.info("four");
      await flushLocalLogs();
      const [file] = await readdir(logDir);
      const entries = (await readFile(join(logDir, file!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries.map((entry) => entry.message)).toEqual(["one", "two", "three", "four"]);
      expect(new Set(entries.map((entry) => entry.loggingProcessId)).size).toBe(1);
      expect(entries[0].processId).toBe(process.pid);
      expect(entries[0].loggingProcessId).toMatch(/^[0-9a-f-]{36}$/u);
      for (let index = 1; index < entries.length; index++) {
        expect(entries[index].logSequence).toBe(entries[index - 1].logSequence + 1);
      }
    } finally {
      await flushLocalLogs();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("慢写入时条数包含 in-flight，普通日志不能占用生命周期保留预算", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-bound-"));
    const path = join(logDir, "bounded.jsonl");
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const diagnostics: string[] = [];
    const writer = new NodeJsonlLogWriter({
      maxQueuedEntries: 3,
      reservedEntries: 1,
      stderr: {
        write: (line) => {
          diagnostics.push(String(line));
          return true;
        },
      },
      openFile: async (file) => {
        const handle = await open(file, "a");
        return {
          writeFile: async (contents) => {
            started();
            await blocked;
            await handle.writeFile(contents);
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    });
    try {
      expect(writer.enqueue(path, { event: "tool.progress", ordinal: 1 })).toBe(true);
      await writing;
      expect(writer.enqueue(path, { event: "tool.progress", ordinal: 2 })).toBe(true);
      expect(writer.enqueue(path, { event: "tool.progress", ordinal: 3 })).toBe(false);
      expect(writer.enqueue(path, { event: "tool.completed", ordinal: 4 }, true)).toBe(true);
      expect(writer.enqueue(path, { event: "tool.failed", ordinal: 5 }, true)).toBe(false);
      expect(writer.getStats()).toMatchObject({ queuedEntries: 3, droppedEntries: 2 });
      let flushed = false;
      const flushing = writer.flush().then(() => {
        flushed = true;
      });
      await Promise.resolve();
      expect(flushed).toBe(false);
      release();
      await flushing;
      const entries = (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries.map((entry) => entry.ordinal)).toEqual([1, 2, 4]);
      expect(entries[2].logSequence - entries[1].logSequence).toBe(2);
      expect(writer.getStats()).toMatchObject({
        queuedEntries: 0,
        queuedBytes: 0,
        writtenEntries: 3,
      });
      expect(diagnostics.join("")).toContain("logging.writer.dropped");
    } finally {
      release();
      await writer.flush();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("UTF-8 字节数和单条上限独立生效，超大记录留下可见缺口", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-bytes-"));
    const path = join(logDir, "bytes.jsonl");
    const writer = new NodeJsonlLogWriter({
      maxQueuedBytes: 4096,
      reservedBytes: 2048,
      maxEntryBytes: 4096,
      stderr: { write: () => true },
    });
    try {
      expect(writer.enqueue(path, { value: "中".repeat(450) })).toBe(true);
      expect(writer.enqueue(path, { value: "中".repeat(450) })).toBe(false);
      expect(writer.enqueue(path, { event: "turn.completed", value: "终".repeat(450) }, true)).toBe(
        true,
      );
      expect(writer.enqueue(path, { value: "x".repeat(4096) }, true)).toBe(false);
      expect(writer.getStats().queuedBytes).toBeLessThanOrEqual(4096);
      await writer.flush();
      expect(writer.getStats()).toMatchObject({
        writtenEntries: 2,
        droppedEntries: 2,
        oversizedEntries: 1,
      });
      const entries = (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries).toHaveLength(2);
    } finally {
      await writer.flush();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("flush 等待文件 sync 和 close，重复 flush 幂等且跨文件保序", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-sync-"));
    let release!: () => void;
    let syncing!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      syncing = resolve;
    });
    const events: string[] = [];
    const writer = new NodeJsonlLogWriter({
      openFile: async (path) => {
        const handle = await open(path, "a");
        return {
          writeFile: async (contents) => {
            events.push(path);
            await handle.writeFile(contents);
          },
          sync: async () => {
            syncing();
            await blocked;
            await handle.sync();
            events.push("sync");
          },
          close: async () => {
            await handle.close();
            events.push("close");
          },
        };
      },
    });
    try {
      const first = join(logDir, "zcode-2026-11-29.jsonl");
      const second = join(logDir, "zcode-2026-11-30.jsonl");
      writer.enqueue(first, { ordinal: 1 });
      writer.enqueue(second, { ordinal: 2 });
      writer.enqueue(first, { ordinal: 3 });
      let flushed = false;
      const flushing = writer.flush().then(() => {
        flushed = true;
      });
      await started;
      expect(flushed).toBe(false);
      release();
      await Promise.all([flushing, writer.flush()]);
      expect(events).toEqual([
        first,
        "sync",
        "close",
        second,
        "sync",
        "close",
        first,
        "sync",
        "close",
      ]);
      await writer.flush();
      expect(events).toHaveLength(9);
    } finally {
      release();
      await writer.flush();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it.each(["open", "write", "sync", "close"])(
    "%s 失败不重试，安全诊断和恢复计数可见",
    async (phase) => {
      const logDir = await mkdtemp(join(tmpdir(), "zcode-log-recover-"));
      const path = join(logDir, "recovery.jsonl");
      const diagnostics: string[] = [];
      let fail = true;
      const fault = () => {
        throw Object.assign(new Error("secret /private/path https://internal.invalid"), {
          code: "ENOSPC",
        });
      };
      const writer = new NodeJsonlLogWriter({
        stderr: {
          write: (line) => {
            diagnostics.push(String(line));
            return true;
          },
        },
        openFile: async (file) => {
          if (fail && phase === "open") fault();
          const handle = await open(file, "a");
          return {
            writeFile: async (contents) => {
              if (fail && phase === "write") fault();
              await handle.writeFile(contents);
            },
            sync: async () => {
              if (fail && phase === "sync") fault();
              await handle.sync();
            },
            close: async () => {
              await handle.close();
              if (fail && phase === "close") fault();
            },
          };
        },
      });
      try {
        writer.enqueue(path, { ordinal: 1 });
        await writer.flush();
        expect(writer.getStats()).toMatchObject({
          failedEntries: 1,
          writeFailures: 1,
          queuedEntries: 0,
        });
        const failures = diagnostics.join("");
        expect(failures).toContain("logging.writer.failed");
        expect(failures).not.toMatch(/secret|private|internal/);
        fail = false;
        writer.enqueue(path, { ordinal: 2 });
        await writer.flush();
        expect(writer.getStats()).toMatchObject({
          failedEntries: 1,
          writtenEntries: 1,
          recoveries: 1,
        });
        expect(diagnostics.join("")).toContain("logging.writer.recovered");
        const entries = (await readFile(path, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(entries.at(-1).ordinal).toBe(2);
        expect(entries.at(-1).logWriter.failedEntries).toBe(1);
      } finally {
        fail = false;
        await writer.flush();
        await rm(logDir, { recursive: true, force: true });
      }
    },
  );

  it("部分追加失败后隔离残缺尾行，不重试失败批次或损坏恢复记录", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-partial-"));
    const path = join(logDir, "partial.jsonl");
    let fail = true;
    const writer = new NodeJsonlLogWriter({
      stderr: { write: () => true },
      openFile: async (file) => {
        const handle = await open(file, "a");
        return {
          writeFile: async (contents) => {
            if (fail) {
              await handle.writeFile(contents.slice(0, Math.floor(contents.length / 2)));
              throw Object.assign(new Error("partial append"), { code: "ENOSPC" });
            }
            await handle.writeFile(contents);
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    });
    try {
      writer.enqueue(path, { ordinal: 1 });
      await writer.flush();
      fail = false;
      writer.enqueue(path, { ordinal: 2 });
      await writer.flush();
      writer.enqueue(path, { ordinal: 3 });
      await writer.flush();
      const lines = (await readFile(path, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(3);
      expect(() => JSON.parse(lines[0]!)).toThrow();
      expect(lines.slice(1).map((line) => JSON.parse(line).ordinal)).toEqual([2, 3]);
      expect(writer.getStats()).toMatchObject({
        failedEntries: 1,
        writtenEntries: 2,
        recoveries: 1,
        queuedEntries: 0,
      });
    } finally {
      fail = false;
      await writer.flush();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("flush 补报限流后的准确丢失计数，stderr 异步断管不会成为未处理异常", async () => {
    const diagnostics: string[] = [];
    const writer = new NodeJsonlLogWriter({
      maxEntryBytes: 0,
      stderr: {
        write: (line) => {
          diagnostics.push(String(line));
          return true;
        },
      },
    });
    for (let index = 0; index < 3; index++) writer.enqueue("unused", { index });
    await writer.flush();
    const summary = JSON.parse(diagnostics.at(-1)!);
    expect(summary).toMatchObject({
      event: "logging.writer.summary",
      droppedEntries: 3,
      oversizedEntries: 3,
    });
    const stderr = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("closed"), { code: "EPIPE" }));
      },
    });
    const broken = new NodeJsonlLogWriter({ maxEntryBytes: 0, stderr });
    broken.enqueue("unused", {});
    await broken.flush();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("redactor 后序列化失败也计数，BigInt 不影响后续 JSONL 恢复", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-serialize-"));
    const path = join(logDir, "serialization.jsonl");
    const writer = new NodeJsonlLogWriter({ stderr: { write: () => true } });
    try {
      expect(writer.enqueue(path, { value: 1n })).toBe(false);
      writer.enqueue(path, { value: 2 });
      await writer.flush();
      const entry = JSON.parse((await readFile(path, "utf8")).trim());
      expect(entry.logWriter).toMatchObject({ serializationFailures: 1, failedEntries: 1 });
    } finally {
      await writer.flush();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("序列化和 stderr 故障不能逃逸或递归调用 logger", async () => {
    const writer = new NodeJsonlLogWriter({
      stderr: {
        write: () => {
          throw new Error("broken pipe");
        },
      },
    });
    const logger = createNodeLoggerFactory({
      writer,
      redactor: {
        redact: () => {
          throw new Error("hostile");
        },
      },
    }).createLogger("test");
    expect(() => logger.info("safe")).not.toThrow();
    await writer.flush();
    expect(writer.getStats()).toMatchObject({ serializationFailures: 1, failedEntries: 1 });
  });

  it("进程构建身份只安装一次，已创建的 child 与后续 factory 都继承且不能覆盖", async () => {
    vi.resetModules();
    const logging = await import("../src/logging/index.js");
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-identity-"));
    try {
      const child = logging
        .createNodeLoggerFactory({ logDir })
        .createLogger("runtime")
        .child({ module: "tool" });
      const identity = {
        runtimeInstanceId: "instance-1",
        runtimeVersion: null,
        buildCommitId: null,
        bundleSha256: null,
        telemetrySchemaVersion: 6,
      };
      logging.installProcessLogIdentity(identity);
      logging.installProcessLogIdentity({ ...identity, runtimeInstanceId: "instance-2" });
      child.info("terminal summary", { event: "tool.completed", runtimeInstanceId: "wrong" });
      logging
        .createNodeLoggerFactory({ logDir })
        .withContext({ sessionId: "session" })
        .info("later factory");
      await logging.flushLocalLogs();
      const [file] = await readdir(logDir);
      const entries = (await readFile(join(logDir, file!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      for (const entry of entries) expect(entry.context).toMatchObject(identity);
      expect(entries[0].module).toBe("tool");
      expect(entries[1].sessionId).toBe("session");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("生产等级保留 TTFT，使用异步写入并沿用脱敏", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-ttft-"));
    try {
      const logger = createNodeLoggerFactory({ logDir, minLevel: LogLevel.Info }).createLogger(
        "model",
      );
      logger.info("model first content", {
        event: "ttft.model.first_content",
        requestId: "request",
        apiKey: "secret",
      });
      await flushLocalTtftLogs();
      const [file] = await readdir(logDir);
      const content = await readFile(join(logDir, file!), "utf8");
      expect(content).toContain("ttft.model.first_content");
      expect(content).not.toContain("secret");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });
  afterEach(() => {
    resetStorageFsFaultInjectorForTests();
  });

  it("formats log file dates from the local calendar day", () => {
    expect(formatLocalLogDate(new Date(2026, 4, 5, 2, 46, 0))).toBe("2026-05-05");
  });

  it("writes structured JSONL and redacts sensitive context keys", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-"));

    try {
      const logger = createNodeLoggerFactory({ logDir, minLevel: LogLevel.Debug })
        .createLogger("test")
        .child({
          event: "test.event",
          traceId: "trace_123" as never,
        });

      logger.info("hello", {
        apiKey: "secret",
        nested: {
          token: "token-value",
          safe: "visible",
        },
      });

      await flushLocalLogs();
      const files = await readdir(logDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^zcode-\d{4}-\d{2}-\d{2}\.jsonl$/);

      const content = await readFile(join(logDir, files[0]!), "utf8");
      const entry = JSON.parse(content.trim()) as {
        context: { apiKey: string; nested: { safe: string; token: string } };
        event: string;
        level: string;
        traceId: string;
      };

      expect(entry.level).toBe("info");
      expect(entry.event).toBe("test.event");
      expect(entry.traceId).toBe("trace_123");
      expect(entry.context.apiKey).toBe("[Redacted]");
      expect(entry.context.nested.token).toBe("[Redacted]");
      expect(entry.context.nested.safe).toBe("visible");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("does not throw when the log sink cannot be written", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-log-fail-"));
    const fileAsDirectory = join(tempRoot, "not-a-directory");

    try {
      await writeFile(fileAsDirectory, "");
      const logger = createNodeLoggerFactory({ logDir: fileAsDirectory }).createLogger("test");

      expect(() => logger.info("still returns")).not.toThrow();
      await flushLocalLogs();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("swallows injected fs faults before JSONL append", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-fault-"));

    setStorageFsFaultInjectorForTests(
      createStorageFsFaultInjector([
        {
          id: "D05-log-append-enospc",
          code: "ENOSPC",
          operations: ["appendFile"],
          pathEndsWith: ".jsonl",
        },
      ]),
    );

    try {
      const logger = createNodeLoggerFactory({ logDir }).createLogger("test");

      expect(() => logger.info("still returns")).not.toThrow();
      await flushLocalLogs();
      await expect(readdir(logDir)).resolves.toEqual([]);
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("swallows injected fs faults before log directory creation", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-log-fault-"));
    const logDir = join(tempRoot, "logs");

    setStorageFsFaultInjectorForTests(
      createStorageFsFaultInjector([
        {
          id: "D05-log-mkdir-eacces",
          code: "EACCES",
          operations: ["mkdir"],
          pathEndsWith: "logs",
        },
      ]),
    );

    try {
      const logger = createNodeLoggerFactory({ logDir }).createLogger("test");

      expect(() => logger.warn("still returns")).not.toThrow();
      await flushLocalLogs();
      await expect(readdir(tempRoot)).resolves.toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("defaults to debug logging in development mode", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-dev-"));

    try {
      const logger = createNodeLoggerFactory({
        env: { ZCODE_RUNTIME_ENV: "development" },
        logDir,
      }).createLogger("test");

      logger.debug("dev-only");

      await flushLocalLogs();
      const files = await readdir(logDir);
      expect(files).toHaveLength(1);
      const content = await readFile(join(logDir, files[0]!), "utf8");
      const entry = JSON.parse(content.trim()) as { level: string; message: string };
      expect(entry.level).toBe("debug");
      expect(entry.message).toBe("dev-only");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("ignores ambient NODE_ENV when resolving development logging", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-node-env-ignored-"));

    try {
      const logger = createNodeLoggerFactory({
        env: { NODE_ENV: "development" },
        logDir,
      }).createLogger("test");

      logger.debug("hidden");

      await flushLocalLogs();
      const files = await readdir(logDir);
      expect(files).toHaveLength(0);
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("ignores ZCODE_LOG_LEVEL so development mode keeps debug logging", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-dev-env-ignored-"));

    try {
      const logger = createNodeLoggerFactory({
        env: { ZCODE_RUNTIME_ENV: "development", ZCODE_LOG_LEVEL: "info" },
        logDir,
      }).createLogger("test");

      logger.debug("still-visible");

      await flushLocalLogs();
      const files = await readdir(logDir);
      expect(files).toHaveLength(1);
      const content = await readFile(join(logDir, files[0]!), "utf8");
      const entry = JSON.parse(content.trim()) as { level: string; message: string };
      expect(entry.level).toBe("debug");
      expect(entry.message).toBe("still-visible");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("writes error cause chains with redacted diagnostic context", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-cause-"));

    try {
      const logger = createNodeLoggerFactory({ logDir, minLevel: LogLevel.Debug })
        .createLogger("test")
        .child({
          event: "turn.failed",
          traceId: "trace_failed" as never,
        });
      const cause = new Error("Model provider is missing an API key: openai") as Error & {
        code?: string;
        context?: Record<string, unknown>;
      };
      cause.name = "AiSdkModelAdapterError";
      cause.code = "provider_not_configured";
      cause.context = {
        apiKey: "secret-value",
        envKey: "ZCODE_API_KEY",
        providerId: "openai",
      };

      const error = new Error("Turn execution failed") as Error & {
        cause?: unknown;
        code?: string;
        type?: string;
      };
      error.code = "UNKNOWN_ERROR";
      error.type = "unknown_error";
      error.cause = cause;

      logger.error("Turn failed", error, { module: "core.runtime", status: "failed" });

      await flushLocalLogs();
      const files = await readdir(logDir);
      const content = await readFile(join(logDir, files[0]!), "utf8");
      const entry = JSON.parse(content.trim()) as {
        error: {
          cause: {
            code: string;
            context: {
              apiKey: string;
              envKey: string;
              providerId: string;
            };
            message: string;
            name: string;
          };
          code: string;
          message: string;
          type: string;
        };
      };

      expect(entry.error.message).toBe("Turn execution failed");
      expect(entry.error.code).toBe("UNKNOWN_ERROR");
      expect(entry.error.type).toBe("unknown_error");
      expect(entry.error.cause.name).toBe("AiSdkModelAdapterError");
      expect(entry.error.cause.code).toBe("provider_not_configured");
      expect(entry.error.cause.message).toBe("Model provider is missing an API key: openai");
      expect(entry.error.cause.context.providerId).toBe("openai");
      expect(entry.error.cause.context.envKey).toBe("ZCODE_API_KEY");
      expect(entry.error.cause.context.apiKey).toBe("[Redacted]");
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("cleans only zcode JSONL logs older than the retention window", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-retention-"));

    try {
      await Promise.all([
        writeFile(join(logDir, "zcode-2026-05-01.jsonl"), "old\n"),
        writeFile(join(logDir, "zcode-2026-05-02.jsonl"), "cutoff\n"),
        writeFile(join(logDir, "zcode-2026-05-08.jsonl"), "today\n"),
        writeFile(join(logDir, "zcode-2026-04-30.txt"), "other\n"),
        writeFile(join(logDir, "other-2026-04-30.jsonl"), "other\n"),
      ]);

      const result = await cleanupLogRetention({
        logDir,
        now: new Date(2026, 4, 8, 12, 0, 0),
      });

      await expect(readdir(logDir).then((files) => files.sort())).resolves.toEqual([
        "other-2026-04-30.jsonl",
        "zcode-2026-04-30.txt",
        "zcode-2026-05-02.jsonl",
        "zcode-2026-05-08.jsonl",
      ]);
      expect(result).toMatchObject({
        cutoffDate: "2026-05-02",
        deletedFiles: ["zcode-2026-05-01.jsonl"],
        failedFiles: [],
        retentionDays: 7,
        scannedFiles: 3,
        status: "completed",
      });
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it("schedules retention cleanup once with the startup delay and unrefs the timer", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "zcode-log-schedule-"));
    const factory = createNodeLoggerFactory({ logDir });
    const timer = {
      unrefCalls: 0,
      unref() {
        this.unrefCalls += 1;
      },
    };
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];

    try {
      const first = factory.scheduleLogRetentionCleanup({
        setTimeout(callback, delayMs) {
          scheduled.push({ callback, delayMs });
          return timer;
        },
      });
      const second = factory.scheduleLogRetentionCleanup({
        setTimeout(callback, delayMs) {
          scheduled.push({ callback, delayMs });
          return timer;
        },
      });

      expect(first).toBe(timer);
      expect(second).toBeUndefined();
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.delayMs).toBe(LOG_CLEANUP_STARTUP_DELAY_MS);
      expect(timer.unrefCalls).toBe(1);
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });
});
