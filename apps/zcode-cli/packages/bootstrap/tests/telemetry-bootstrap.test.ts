import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetCapturedZCodeAgentTelemetryEnvForTest,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareZCodeTelemetryEnv } from "../src/telemetry-bootstrap.js";

describe("prepareZCodeTelemetryEnv", () => {
  afterEach(() => {
    resetCapturedZCodeAgentTelemetryEnvForTest();
  });

  it("未构建源码启动记录 null 构建事实，terminal logger 继承同一 disabled identity", async () => {
    vi.resetModules();
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-identity-"));
    try {
      const bootstrap = await import("../src/telemetry-bootstrap.js");
      const { createNodeLoggerFactory, flushLocalLogs } = await import("@zcode/adapters/logging");
      const env = {
        ZCODE_LOG_DIR: root,
        ZCODE_MODEL_TELEMETRY_ENABLED: "0",
        ZCODE_BUILD_COMMIT_ID: "a".repeat(40),
      };
      const logger = createNodeLoggerFactory({ env })
        .createLogger("terminal")
        .child({ module: "runtime.tool" });
      await bootstrap.prepareZCodeTelemetryEnv(env, {
        cliVersion: "0.0.0",
        buildCommitId: "b".repeat(40),
      });
      const identity = await bootstrap.prepareZCodeRuntimeIdentity(env);
      logger.info("Tool terminal summary", { event: "tool.completed" });
      await flushLocalLogs();
      const [file] = await readdir(root);
      const entries = (await readFile(join(root, file!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries.map((entry) => entry.event)).toEqual([
        "cli.runtime.identity",
        "tool.completed",
      ]);
      for (const entry of entries) expect(entry.context).toMatchObject(identity);
      expect(identity).toMatchObject({
        runtimeVersion: null,
        buildCommitId: null,
        bundleSha256: null,
        telemetrySchemaVersion: 6,
      });
      expect(identity.runtimeInstanceId).toMatch(/^[0-9a-f-]{36}$/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("真实 runtime 成功工具链 flush 后可从 JSONL 重建阶段，SQLite 重开保留 usage", async () => {
    const { createNodeLoggerFactory, flushLocalLogs } = await import("@zcode/adapters/logging");
    const { createSqliteSessionStore } = await import("@zcode/adapters/storage");
    const { createToolRegistry } = await import("@zcode/core");
    const { createInMemorySessionEventStore, createRootTraceContext, createSessionId } =
      await import("@zcode/contracts");
    const { createTestAgentRuntime, createTestModelFactory } =
      await import("./helpers/test-agent-runtime.js");
    const root = await mkdtemp(join(tmpdir(), "zcode-runtime-log-usage-"));
    const logDir = join(root, "logs");
    const dbPath = join(root, "session.sqlite");
    const sessionId = createSessionId("jsonl-sqlite-runtime");
    const trace = createRootTraceContext({ sessionId });
    const toolCallId = "jsonl-sqlite-tool";
    const privateText = "fixture-private-input-output";
    const factory = createNodeLoggerFactory({ logDir });
    const logger = factory.createLogger("runtime.acceptance");
    const store = await createSqliteSessionStore({ dbPath, logger });
    const registry = createToolRegistry();
    let requests = 0;
    let calls = 0;
    let storeClosed = false;
    registry.register({
      metadata: {
        name: "ObservedTool",
        description: "Controlled observation fixture",
        readOnly: true,
        destructive: false,
        concurrentSafe: true,
        sideEffectScope: "none",
        needsApproval: false,
      },
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      outputSchema: { type: "string" },
      handler: async () => {
        calls++;
        return privateText;
      },
    });
    const runtime = createTestAgentRuntime(
      sessionId,
      {
        workingDirectory: root,
        workspacePath: root,
        modelStreaming: "off",
        titleGeneration: { enabled: false },
        toolAllowlist: ["ObservedTool"],
        mcp: { enabled: false },
      },
      {
        logger,
        sessionStore: store,
        eventStore: createInMemorySessionEventStore(),
        traceContext: trace,
        toolRegistry: registry,
        eventSink: { onSessionEvent: async () => {} },
        modelFactory: createTestModelFactory({
          generateText: async () => {
            requests++;
            return requests === 1
              ? {
                  text: "",
                  finishReason: "tool-calls",
                  usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
                  toolCalls: [{ id: toolCallId, name: "ObservedTool", input: { privateText } }],
                }
              : {
                  text: "done",
                  finishReason: "stop",
                  usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
                };
          },
        }),
      },
    );
    try {
      await runtime.executeTurn(privateText);
      expect(calls).toBe(1);
      expect(requests).toBe(2);
      await runtime.close();
      await flushLocalLogs();
      const files = (await readdir(logDir)).filter((name) => name.endsWith(".jsonl"));
      const contents = (
        await Promise.all(files.map((name) => readFile(join(logDir, name), "utf8")))
      ).join("");
      const logs = contents
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const correlated = logs.filter((entry) => entry.traceId === trace.traceId);
      const stages = correlated.filter(
        (entry) => entry.event === "tool.execution.stage" && entry.toolCallId === toolCallId,
      );
      const starts = stages.filter((entry) => entry.status === "started");
      const ends = stages.filter((entry) => entry.status === "completed");
      expect(starts.length).toBeGreaterThan(0);
      expect(
        ends.map((entry) => entry.context.stageSequence).sort((left, right) => left - right),
      ).toEqual(
        starts.map((entry) => entry.context.stageSequence).sort((left, right) => left - right),
      );
      for (const start of starts) {
        const end = ends.find(
          (entry) => entry.context.stageSequence === start.context.stageSequence,
        );
        expect(end).toBeDefined();
        expect(end.logSequence).toBeGreaterThan(start.logSequence);
        expect(end.durationMs).toBeGreaterThanOrEqual(0);
      }
      expect(ends.map((entry) => entry.context.stage)).toEqual(
        expect.arrayContaining([
          "admission",
          "permission",
          "handler",
          "serialize",
          "terminal_publish",
        ]),
      );
      expect(correlated).toContainEqual(
        expect.objectContaining({
          event: "tool.execution.terminal",
          toolCallId,
          status: "completed",
        }),
      );
      expect(correlated).toContainEqual(
        expect.objectContaining({ event: "tool.results.settlement", status: "completed" }),
      );
      expect(correlated).toContainEqual(
        expect.objectContaining({ event: "runtime.event.sink.summary" }),
      );
      const pipeline = correlated.filter((entry) => entry.event === "runtime.event.pipeline");
      expect(pipeline.length).toBeGreaterThan(0);
      for (const entry of pipeline) {
        expect(entry.context.pipelineCompletedAt).toEqual(expect.any(String));
        expect(entry.context).not.toHaveProperty("persistedAt");
      }
      expect(correlated).toContainEqual(
        expect.objectContaining({
          event: "runtime.pipeline.stage.finished",
          toolCallId,
          context: expect.objectContaining({ stage: "settlement.usage", outcome: "completed" }),
        }),
      );
      // stage 结束只证明调用已返回；下面关闭并重开 DB 的真实行才证明 usage 已提交。
      expect(contents).not.toContain(privateText);
      expect(
        logs.every(
          (entry) => entry.logWriter.failedEntries === 0 && entry.logWriter.droppedEntries === 0,
        ),
      ).toBe(true);
      await store.close();
      storeClosed = true;
      const reopened = await createSqliteSessionStore({ dbPath });
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(
            db
              .prepare(
                "select tool_call_id as toolCallId, trace_id as traceId, status from tool_usage where session_id = ?",
              )
              .all(sessionId),
          ).toEqual([{ toolCallId, traceId: trace.traceId, status: "completed" }]);
          expect(
            db
              .prepare(
                "select count(*) as count, sum(computed_total_tokens) as tokens from model_usage where session_id = ?",
              )
              .get(sessionId),
          ).toEqual({ count: 2, tokens: 10 });
        } finally {
          db.close();
        }
      } finally {
        await reopened.close();
      }
      // 子 runtime 关闭不关闭进程 writer，后续工厂仍可接受并持久化日志。
      factory.createLogger("parent").info("after child close", { event: "test.parent.completed" });
      await flushLocalLogs();
      expect(await readFile(join(logDir, files[0]!), "utf8")).toContain("test.parent.completed");
    } finally {
      await runtime.close();
      if (!storeClosed) await store.close();
      await flushLocalLogs();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("从进程捕获区异步准备 identity，但不把 OTLP 凭据写回业务 env", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-telemetry-"));
    try {
      const env: NodeJS.ProcessEnv = {
        OTEL_EXPORTER_OTLP_HEADERS: "x-arms-license-key=secret",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/v1/traces",
        ZCODE_HOME: root,
      };
      sanitizeZCodeRuntimeEnvInPlace(env);

      const prepared = await prepareZCodeTelemetryEnv(env);

      expect(prepared.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      expect(prepared.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
      expect(prepared.ZCODE_TELEMETRY_DEVICE_MID).toMatch(/^[0-9a-f-]{36}$/u);
      const state = JSON.parse(
        await readFile(join(root, "v2", "telemetry-state.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(state.deviceMid).toBe(prepared.ZCODE_TELEMETRY_DEVICE_MID);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
