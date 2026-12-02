// ============================================================
// Node logging adapter - JSONL file and optional stderr sink
// ============================================================

import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  LogContext,
  LogEntry,
  Logger,
  LoggerFactory,
  LogRedactor,
} from "@zcode/contracts/logging";
// shutdown 会被 plugin-host 静态导入；总入口会提前求值完整 Agent 依赖，破坏轻量启动边界。
import { LogLevel, LogLevelName } from "@zcode/contracts/logging";
import { ZCODE_RUNTIME_ENV_KEY, normalizeZCodeRuntimeEnv } from "@zcode/shared/runtime-env";
import {
  formatLocalLogDate,
  scheduleLogRetentionCleanup as scheduleRetentionCleanup,
  type LogRetentionScheduleOptions,
  type LogRetentionTimer,
} from "./retention.js";
import {
  DefaultLogRedactor,
  formatConsoleLine,
  isLogStatus,
  serializeLogError,
  stripReservedContext,
  toSerializableEntry,
} from "./serialize.js";
import { maybeThrowStorageFsFault } from "../storage/fs-fault-injection.js";

export interface ProcessLogIdentity {
  readonly runtimeInstanceId: string;
  readonly runtimeVersion: string | null;
  readonly buildCommitId: string | null;
  readonly bundleSha256: string | null;
  readonly telemetrySchemaVersion: number;
}

let processLogIdentity: Readonly<ProcessLogIdentity> | undefined;

/** Bootstrap 唯一写入；只允许不可变的 CLI 进程事实，不承载 Session 或任务状态。 */
export function installProcessLogIdentity(identity: ProcessLogIdentity): void {
  processLogIdentity ??= Object.freeze({
    runtimeInstanceId: identity.runtimeInstanceId,
    runtimeVersion: identity.runtimeVersion,
    buildCommitId: identity.buildCommitId,
    bundleSha256: identity.bundleSha256,
    telemetrySchemaVersion: identity.telemetrySchemaVersion,
  });
}

const MAX_QUEUED_ENTRIES = 8192;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const RESERVED_ENTRIES = 1024;
const RESERVED_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_BATCH_ENTRIES = 256;
const MAX_BATCH_BYTES = 256 * 1024;
const loggingProcessId = randomUUID();
let logSequence = 0;

interface JsonlFile {
  writeFile(contents: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

interface DiagnosticStderr {
  write: NodeJS.WritableStream["write"];
  on?: NodeJS.WritableStream["on"];
}

const guardedDiagnosticStreams = new WeakSet<DiagnosticStderr>();

export interface NodeJsonlLogWriterOptions {
  maxQueuedEntries?: number;
  maxQueuedBytes?: number;
  reservedEntries?: number;
  reservedBytes?: number;
  maxEntryBytes?: number;
  stderr?: DiagnosticStderr;
  openFile?: (path: string) => Promise<JsonlFile>;
}

export interface NodeJsonlLogWriterStats {
  queuedEntries: number;
  queuedBytes: number;
  acceptedEntries: number;
  writtenEntries: number;
  droppedEntries: number;
  oversizedEntries: number;
  failedEntries: number;
  writeFailures: number;
  serializationFailures: number;
  recoveries: number;
}

/** 唯一文件写入 owner；容量包含 in-flight，flush 不关闭进程共享 writer。 */
export class NodeJsonlLogWriter {
  private readonly queue: Array<{ path: string; line: string; bytes: number }> = [];
  private readonly uncertainTails = new Set<string>();
  private readonly stats: NodeJsonlLogWriterStats = {
    queuedEntries: 0,
    queuedBytes: 0,
    acceptedEntries: 0,
    writtenEntries: 0,
    droppedEntries: 0,
    oversizedEntries: 0,
    failedEntries: 0,
    writeFailures: 0,
    serializationFailures: 0,
    recoveries: 0,
  };
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly reservedEntries: number;
  private readonly reservedBytes: number;
  private readonly maxEntryBytes: number;
  private readonly stderr: DiagnosticStderr;
  private readonly openFile: (path: string) => Promise<JsonlFile>;
  private scheduled?: NodeJS.Immediate;
  private draining?: Promise<void>;
  private failed = false;
  private lastReportedLoss = "";

  constructor(options: NodeJsonlLogWriterOptions = {}) {
    this.maxEntries = positiveLimit(options.maxQueuedEntries, MAX_QUEUED_ENTRIES);
    this.maxBytes = positiveLimit(options.maxQueuedBytes, MAX_QUEUED_BYTES);
    this.reservedEntries = Math.min(
      this.maxEntries,
      positiveLimit(options.reservedEntries, RESERVED_ENTRIES),
    );
    this.reservedBytes = Math.min(
      this.maxBytes,
      positiveLimit(options.reservedBytes, RESERVED_BYTES),
    );
    this.maxEntryBytes = positiveLimit(options.maxEntryBytes, MAX_ENTRY_BYTES);
    this.stderr = options.stderr ?? process.stderr;
    if (this.stderr.on && !guardedDiagnosticStreams.has(this.stderr)) {
      // write callback 吞掉 EPIPE 仍会另发 error；只装一次无递归监听，避免安全诊断反过来终止进程。
      this.stderr.on("error", () => {});
      guardedDiagnosticStreams.add(this.stderr);
    }
    this.openFile = options.openFile ?? ((path) => open(path, "a"));
  }

  getStats(): Readonly<NodeJsonlLogWriterStats> {
    return { ...this.stats };
  }

  enqueue(path: string, entry: Record<string, unknown>, lifecycle = false): boolean {
    const sequence = ++logSequence;
    let line: string;
    try {
      line = `${JSON.stringify({
        ...entry,
        processId: process.pid,
        loggingProcessId,
        logSequence: sequence,
        logWriter: this.lossCounts(),
      })}\n`;
    } catch {
      this.serializationFailed(false);
      return false;
    }
    const bytes = Buffer.byteLength(line, "utf8");
    const entryLimit = this.maxEntries - (lifecycle ? 0 : this.reservedEntries);
    const byteLimit = this.maxBytes - (lifecycle ? 0 : this.reservedBytes);
    if (
      bytes > this.maxEntryBytes ||
      this.stats.queuedEntries >= entryLimit ||
      this.stats.queuedBytes + bytes > byteLimit
    ) {
      this.stats.droppedEntries++;
      if (bytes > this.maxEntryBytes) this.stats.oversizedEntries++;
      this.report("dropped", this.stats.droppedEntries);
      return false;
    }
    this.queue.push({ path, line, bytes });
    this.stats.queuedEntries++;
    this.stats.queuedBytes += bytes;
    this.stats.acceptedEntries++;
    if (!this.draining && !this.scheduled)
      this.scheduled = setImmediate(() => {
        this.scheduled = undefined;
        void this.startDrain();
      });
    return true;
  }

  serializationFailed(advanceSequence = true): void {
    if (advanceSequence) ++logSequence;
    this.stats.serializationFailures++;
    this.stats.failedEntries++;
    this.report("serialization_failed", this.stats.serializationFailures);
  }

  async flush(): Promise<void> {
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    // 串行 drain 是唯一写入路径；等待 sync/close 后才释放容量和退出屏障。
    do {
      await this.startDrain();
    } while (this.queue.length > 0);
    const loss = this.lossCounts();
    if (Object.values(loss).some(Boolean) && JSON.stringify(loss) !== this.lastReportedLoss) {
      this.report("summary", 1);
    }
  }

  private startDrain(): Promise<void> {
    this.draining ??= this.drain().finally(() => {
      this.draining = undefined;
      if (this.queue.length > 0 && !this.scheduled)
        this.scheduled = setImmediate(() => {
          this.scheduled = undefined;
          void this.startDrain();
        });
    });
    return this.draining;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const path = this.queue[0]!.path;
      const batch: typeof this.queue = [];
      let bytes = 0;
      while (this.queue[0]?.path === path && batch.length < MAX_BATCH_ENTRIES) {
        const next = this.queue[0]!;
        if (batch.length > 0 && bytes + next.bytes > MAX_BATCH_BYTES) break;
        batch.push(this.queue.shift()!);
        bytes += next.bytes;
      }
      let file: JsonlFile | undefined;
      let failure: unknown;
      let didFail = false;
      try {
        maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(path) });
        await mkdir(dirname(path), { recursive: true });
        maybeThrowStorageFsFault({ operation: "appendFile", path });
        file = await this.openFile(path);
        try {
          // 追加可能先写半条再失败；下次补换行隔离坏尾行，不重试可能已写出的失败 batch。
          await file.writeFile(
            (this.uncertainTails.has(path) ? "\n" : "") + batch.map((entry) => entry.line).join(""),
          );
          this.uncertainTails.delete(path);
        } catch (error) {
          this.uncertainTails.add(path);
          throw error;
        }
        await file.sync();
      } catch (error) {
        failure = error;
        didFail = true;
      } finally {
        try {
          await file?.close();
        } catch (error) {
          failure = error;
          didFail = true;
        }
      }
      this.stats.queuedEntries -= batch.length;
      this.stats.queuedBytes -= bytes;
      if (didFail) {
        // 部分写入或 sync 失败时耐久性未知；计为失败且不重试，避免重复追加。
        this.stats.failedEntries += batch.length;
        this.stats.writeFailures++;
        this.failed = true;
        this.report("failed", this.stats.writeFailures, failure);
      } else {
        this.stats.writtenEntries += batch.length;
        if (this.failed) {
          this.failed = false;
          this.stats.recoveries++;
          this.report("recovered", this.stats.recoveries);
        }
      }
    }
  }

  private lossCounts() {
    const {
      droppedEntries,
      oversizedEntries,
      failedEntries,
      writeFailures,
      serializationFailures,
      recoveries,
    } = this.stats;
    return {
      droppedEntries,
      oversizedEntries,
      failedEntries,
      writeFailures,
      serializationFailures,
      recoveries,
    };
  }

  private report(event: string, count: number, error?: unknown): void {
    // 持续故障只在 1/2/4/8... 次报告，防止 stderr 自身变成无界队列。只输出固定字段，不泄露路径/错误正文。
    if (event !== "recovered" && !Number.isInteger(Math.log2(count))) return;
    try {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const safeCode =
        typeof code === "string" && /^(?:E[A-Z0-9_]{1,30}|ERR_[A-Z0-9_]{1,30})$/u.test(code)
          ? code
          : undefined;
      const loss = this.lossCounts();
      this.lastReportedLoss = JSON.stringify(loss);
      this.stderr.write(
        `${JSON.stringify({
          event: `logging.writer.${event}`,
          processId: process.pid,
          loggingProcessId,
          logSequence,
          ...loss,
          code: safeCode,
        })}\n`,
        () => {},
      );
    } catch {
      // stderr 已断开时不能递归调用 logger，也不能影响 Agent 控制流。
    }
  }
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

const localLogs = new NodeJsonlLogWriter();
export async function flushLocalLogs(): Promise<void> {
  await localLogs.flush();
}

/** 兼容原 TTFT API；普通日志与 TTFT 现在共用同一保序屏障。 */
export async function flushLocalTtftLogs(): Promise<void> {
  await flushLocalLogs();
}

export {
  LOG_CLEANUP_STARTUP_DELAY_MS,
  LOG_RETENTION_DAYS,
  cleanupLogRetention,
  formatLocalLogDate,
  scheduleLogRetentionCleanup,
} from "./retention.js";
export type {
  LogRetentionCleanupOptions,
  LogRetentionCleanupResult,
  LogRetentionScheduleOptions,
  LogRetentionTimer,
} from "./retention.js";
export { DefaultLogRedactor } from "./serialize.js";
export type { SerializableLogEntry, SerializedLogError } from "./serialize.js";

export interface NodeLoggerFactoryOptions {
  env?: NodeJS.ProcessEnv;
  logDir?: string;
  minLevel?: LogLevel;
  console?: boolean | { stream: NodeJS.WritableStream };
  includeErrorStack?: boolean;
  redactor?: LogRedactor;
  /** 测试或嵌入式宿主可注入；默认所有 factory 共用进程 writer。 */
  writer?: NodeJsonlLogWriter;
}

export type NodeLogRetentionScheduleOptions = Pick<
  LogRetentionScheduleOptions,
  "delayMs" | "logger" | "now" | "retentionDays" | "setTimeout"
>;

export interface NodeLoggerFactory extends LoggerFactory {
  getLogDir(): string;
  scheduleLogRetentionCleanup(
    options?: NodeLogRetentionScheduleOptions,
  ): LogRetentionTimer | undefined;
}

export class NodeFileLogger implements Logger {
  private readonly category: string;
  private readonly defaultContext: LogContext;
  private readonly getMinLevel: () => LogLevel;
  private readonly logDir: string;
  private readonly consoleStream?: NodeJS.WritableStream;
  private readonly includeErrorStack: boolean;
  private readonly redactor: LogRedactor;
  private readonly writer: NodeJsonlLogWriter;

  constructor(options: {
    category: string;
    defaultContext?: LogContext;
    getMinLevel: () => LogLevel;
    logDir: string;
    consoleStream?: NodeJS.WritableStream;
    includeErrorStack?: boolean;
    redactor: LogRedactor;
    writer?: NodeJsonlLogWriter;
  }) {
    this.category = options.category;
    this.defaultContext = options.defaultContext ?? {};
    this.getMinLevel = options.getMinLevel;
    this.logDir = options.logDir;
    this.consoleStream = options.consoleStream;
    this.includeErrorStack = options.includeErrorStack ?? false;
    this.redactor = options.redactor;
    this.writer = options.writer ?? localLogs;
  }

  debug(message: string, context?: LogContext): void {
    this.log(LogLevel.Debug, message, undefined, context);
  }

  info(message: string, context?: LogContext): void {
    this.log(LogLevel.Info, message, undefined, context);
  }

  warn(message: string, context?: LogContext): void {
    this.log(LogLevel.Warn, message, undefined, context);
  }

  error(message: string, error?: Error, context?: LogContext): void {
    this.log(LogLevel.Error, message, error, context);
  }

  child(context: LogContext): Logger {
    return new NodeFileLogger({
      category: this.category,
      defaultContext: { ...this.defaultContext, ...context },
      getMinLevel: this.getMinLevel,
      logDir: this.logDir,
      consoleStream: this.consoleStream,
      includeErrorStack: this.includeErrorStack,
      redactor: this.redactor,
      writer: this.writer,
    });
  }

  private log(level: LogLevel, message: string, error?: Error, context?: LogContext): void {
    if (level < this.getMinLevel()) {
      return;
    }

    try {
      // 身份在写入时继承，确保遥测准备前创建的 factory/child 也能关联终态摘要。
      const mergedContext = { ...this.defaultContext, ...context, ...processLogIdentity };
      const entry = this.createEntry(level, message, mergedContext, error);
      const serialized = toSerializableEntry(entry, this.redactor);
      const event = typeof entry.event === "string" ? entry.event : "";
      const lifecycle =
        level >= LogLevel.Warn ||
        entry.status === "started" ||
        entry.status === "completed" ||
        entry.status === "failed" ||
        entry.status === "cancelled" ||
        /(?:^|\.)(?:started|completed|failed|cancelled|rejected|denied|closed|shutdown)$/u.test(
          event,
        ) ||
        event.startsWith("ttft.");
      this.writer.enqueue(join(this.logDir, getLogFileName()), serialized, lifecycle);
      if (this.consoleStream) {
        // console 同样使用已脱敏内容；不得因 sink 错误递归记录失败。
        try {
          this.consoleStream.write(
            `${formatConsoleLine({ ...entry, message: String(serialized.message) })}\n`,
            () => {},
          );
        } catch {
          /* best effort */
        }
      }
    } catch {
      this.writer.serializationFailed();
    }
  }

  private createEntry(
    level: LogLevel,
    message: string,
    context: LogContext,
    error?: Error,
  ): LogEntry {
    return {
      timestamp: new Date(),
      level,
      levelName: LogLevelName[level],
      event: typeof context.event === "string" ? context.event : undefined,
      module: typeof context.module === "string" ? context.module : this.category,
      message,
      traceId: context.traceId,
      sessionId: typeof context.sessionId === "string" ? context.sessionId : undefined,
      turnId: typeof context.turnId === "string" ? context.turnId : undefined,
      spanId: typeof context.spanId === "string" ? context.spanId : undefined,
      parentSpanId: typeof context.parentSpanId === "string" ? context.parentSpanId : undefined,
      toolCallId: typeof context.toolCallId === "string" ? context.toolCallId : undefined,
      durationMs: typeof context.durationMs === "number" ? context.durationMs : undefined,
      status: isLogStatus(context.status) ? context.status : undefined,
      context: stripReservedContext(context),
      error: error ? serializeLogError(error, this.includeErrorStack) : undefined,
    };
  }
}

export function createNodeLoggerFactory(options: NodeLoggerFactoryOptions = {}): NodeLoggerFactory {
  let currentLevel = options.minLevel ?? getDefaultMinLevel(options.env);
  let retentionCleanupScheduled = false;
  const logDir = options.logDir ?? options.env?.ZCODE_LOG_DIR ?? getDefaultLogDir();
  const consoleStream =
    typeof options.console === "object"
      ? options.console.stream
      : options.console === true || options.env?.ZCODE_LOG_CONSOLE === "1"
        ? process.stderr
        : undefined;
  const redactor = options.redactor ?? new DefaultLogRedactor();

  const create = (category: string, defaultContext: LogContext = {}) =>
    new NodeFileLogger({
      category,
      defaultContext,
      getMinLevel: () => currentLevel,
      logDir,
      consoleStream,
      includeErrorStack: options.includeErrorStack,
      redactor,
      writer: options.writer,
    });

  return {
    createLogger(category: string): Logger {
      return create(category);
    },
    withContext(context: LogContext): Logger {
      return create("root", context);
    },
    setLevel(level: LogLevel): void {
      currentLevel = level;
    },
    getLogDir(): string {
      return logDir;
    },
    scheduleLogRetentionCleanup(scheduleOptions = {}): LogRetentionTimer | undefined {
      if (retentionCleanupScheduled) return undefined;
      retentionCleanupScheduled = true;
      return scheduleRetentionCleanup({
        ...scheduleOptions,
        logDir,
        logger:
          scheduleOptions.logger ??
          create("zcode", {
            module: "adapters.logging",
          }),
      });
    },
  };
}

export function getDefaultLogDir(): string {
  return join(homedir(), ".zcode", "cli", "log");
}

function getDefaultMinLevel(env: NodeJS.ProcessEnv | undefined): LogLevel {
  return isDevelopmentMode(env ?? process.env) ? LogLevel.Debug : LogLevel.Info;
}

function isDevelopmentMode(env: NodeJS.ProcessEnv): boolean {
  const runtimeEnv = normalizeZCodeRuntimeEnv(env[ZCODE_RUNTIME_ENV_KEY]);
  if (runtimeEnv === "development") return true;
  if (runtimeEnv === "production" || runtimeEnv === "test") return false;

  // The local dev script runs `tsx src/main.ts`; packaged CLI entrypoints run from dist.
  const entrypoint = process.argv[1] ?? "";
  return entrypoint.endsWith(".ts") && entrypoint.includes(`${join("packages", "cli", "src")}`);
}

function getLogFileName(): string {
  return `zcode-${formatLocalLogDate(new Date())}.jsonl`;
}
