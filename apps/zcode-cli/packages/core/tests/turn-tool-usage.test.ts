import { describe, expect, it, vi } from "vitest";
import { createSessionId, createSessionEvent, SessionEventType } from "@zcode/contracts";
import type {
  SessionStorePort,
  ToolExecutionResult,
  TraceContext,
  UsageStorePort,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { recordToolUsageFromResult } from "../src/runtime/methods/turn-tool-usage.js";
import {
  recordToolUsageFromEvent,
  recordTurnUsageFact,
} from "../src/runtime/methods/usage-observability.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

describe("recordToolUsageFromResult", () => {
  it("把 Bash exit code 写入本地 Usage，并保证写失败不阻断主链路", async () => {
    const upsertToolUsage = vi
      .fn<UsageStorePort["upsertToolUsage"]>()
      .mockRejectedValue(new Error("database locked"));
    const warn = vi.fn();
    const runtime = {
      logger: { warn },
      registry: { get: () => undefined },
      sessionId: "session-tool-usage",
      sessionStore: {
        recordModelUsage: vi.fn(),
        upsertToolUsage,
        upsertTurnUsage: vi.fn(),
      },
    } as unknown as AgentRuntimeInternal;
    const result = {
      completedAt: new Date("2026-07-27T00:00:00.100Z"),
      durationMs: 100,
      output: { stdout: "" },
      performance: {
        detail: {
          kind: "command",
          command: {
            exitCode: 2,
            status: "failed",
          },
        },
      },
      startedAt: new Date("2026-07-27T00:00:00.000Z"),
      success: true,
      toolCallId: "tool-call-usage",
      toolName: "Bash",
    } as ToolExecutionResult;
    const traceContext = {
      spanId: "span-tool-usage",
      traceId: "trace-tool-usage",
      turnId: "turn-tool-usage",
    } as TraceContext;

    await expect(recordToolUsageFromResult(runtime, result, traceContext)).resolves.toBeUndefined();
    expect(upsertToolUsage).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 2 }));
    expect(warn).toHaveBeenCalledWith(
      "Usage tool fact write failed",
      expect.objectContaining({ toolCallId: "tool-call-usage" }),
    );
  });

  it("取消结果保持 cancelled，与已接受错误事件的终态一致", async () => {
    const upsertToolUsage = vi.fn<UsageStorePort["upsertToolUsage"]>().mockResolvedValue();
    const runtime = {
      sessionId: "usage-cancelled-session",
      registry: { get: () => undefined },
      sessionStore: { recordModelUsage: vi.fn(), upsertTurnUsage: vi.fn(), upsertToolUsage },
    } as unknown as AgentRuntimeInternal;
    await recordToolUsageFromResult(
      runtime,
      {
        toolCallId: "cancelled-call",
        toolName: "Read",
        startedAt: new Date(0),
        completedAt: new Date(10),
        durationMs: 10,
        success: false,
        error: { type: "tool_cancelled", message: "cancelled", retryable: false },
      } as ToolExecutionResult,
      { traceId: "cancelled-trace" } as TraceContext,
    );
    expect(upsertToolUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "cancelled",
        cancelledByUser: true,
      }),
    );
  });

  it("非命令工具不伪造 exitCode", async () => {
    const upsertToolUsage = vi.fn<UsageStorePort["upsertToolUsage"]>().mockResolvedValue();
    const runtime = {
      registry: { get: () => undefined },
      sessionId: "session-read-usage",
      sessionStore: {
        recordModelUsage: vi.fn(),
        upsertToolUsage,
        upsertTurnUsage: vi.fn(),
      },
    } as unknown as AgentRuntimeInternal;
    const result = {
      completedAt: new Date("2026-07-27T00:00:00.010Z"),
      durationMs: 10,
      output: "content",
      performance: {
        detail: {
          kind: "filesystem",
          filesystem: {
            readMs: 8,
            totalBytes: 7,
          },
        },
      },
      startedAt: new Date("2026-07-27T00:00:00.000Z"),
      success: true,
      toolCallId: "tool-call-read",
      toolName: "Read",
    } as ToolExecutionResult;

    await recordToolUsageFromResult(runtime, result, {
      traceId: "trace-read",
      turnId: "turn-read",
    } as TraceContext);

    expect(upsertToolUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: undefined,
        toolName: "Read",
      }),
    );
    const fact = upsertToolUsage.mock.calls[0]![0];
    expect(fact).not.toHaveProperty("approvalStatus");
    expect(fact).not.toHaveProperty("firstOutputAt");
    expect(fact).not.toHaveProperty("timeToFirstOutputMs");
  });
});

describe("accepted tool usage events", () => {
  it("counts real executor failures missing from the turn-local event array", async () => {
    const sessionId = createSessionId("usage-error-regression");
    const upsertTurnUsage = vi.fn<UsageStorePort["upsertTurnUsage"]>().mockResolvedValue();
    const store = {
      ...createRecordingMessageStore(),
      getProjectPermission: async () => null,
      recordModelUsage: vi.fn().mockResolvedValue(undefined),
      upsertToolUsage: vi.fn().mockResolvedValue(undefined),
      upsertTurnUsage,
    };
    const registry = createToolRegistry();
    registry.register({
      inputSchema: {},
      metadata: {
        name: "FailForUsage",
        readOnly: true,
        concurrentSafe: true,
        destructive: false,
        needsApproval: false,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => {
        throw new Error("injected tool failure");
      },
    });
    let requestCount = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: store as unknown as SessionStorePort,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText() {
            requestCount++;
            return requestCount === 1
              ? {
                  text: "",
                  finishReason: "tool-calls",
                  usage: {},
                  toolCalls: [{ id: "usage-failed-call", name: "FailForUsage", input: {} }],
                }
              : { text: "done", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    await runtime.executeTurn("exercise tool failure");
    expect(upsertTurnUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "completed",
        toolCallCount: 1,
        toolErrorCount: 1,
      }),
    );
    expect(store.upsertToolUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallID: "usage-failed-call",
        status: "error",
      }),
    );
  });

  it("deduplicates accepted and streamed errors, isolates turns and releases the projection", async () => {
    const sessionId = createSessionId("usage-event-regression");
    const upsertTurnUsage = vi.fn<UsageStorePort["upsertTurnUsage"]>().mockResolvedValue();
    const runtime = {
      sessionId,
      registry: { get: () => undefined },
      sessionStore: {
        recordModelUsage: vi.fn(),
        upsertToolUsage: vi.fn().mockResolvedValue(undefined),
        upsertTurnUsage,
      },
    } as unknown as AgentRuntimeInternal;
    const traceContext = { turnId: "usage-turn-one", traceId: "usage-trace" } as TraceContext;
    const event = createSessionEvent(
      SessionEventType.ToolCallError,
      sessionId,
      {
        toolCallId: "streamed-error",
        error: { type: "tool_cancelled", message: "cancelled" },
      },
      { turnId: traceContext.turnId },
    );
    await recordToolUsageFromEvent(runtime, event, traceContext);
    await recordToolUsageFromEvent(runtime, event, traceContext);
    const recordTurn = (events: (typeof event)[], context = traceContext) =>
      recordTurnUsageFact(runtime, {
        completedAt: 100,
        startedAt: 0,
        events,
        status: "completed",
        traceContext: context,
        turnId: context.turnId!,
      });
    await recordTurn([], { ...traceContext, turnId: "usage-turn-other" } as TraceContext);
    expect(upsertTurnUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolErrorCount: 0 }),
    );
    await recordTurn([event]);
    expect(upsertTurnUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolErrorCount: 1 }),
    );
    await recordTurn([]);
    expect(upsertTurnUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolErrorCount: 0 }),
    );
  });
});
