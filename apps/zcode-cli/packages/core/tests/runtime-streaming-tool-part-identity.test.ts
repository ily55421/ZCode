import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createSessionId,
  getCurrentModelInvocationContext,
  type ModelNetworkStatusEvent,
  type TraceContext,
  type MessagePart,
  type ModelInputMessage,
  type ModelRequest,
  type ModelStreamEvent as ModelEvent,
  type SessionStorePort,
  type ToolPart,
  type Logger,
  type LogContext,
} from "@zcode/contracts";
import { MessageHistoryImpl } from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const CALL_ID = "stream-read";
const READ_OUTPUT = "read succeeded";
const READ_ERROR = "read failed";
const WRITE_ERROR = "injected session write failure";
const INTERRUPTED_RESULT = "[Tool execution was interrupted before resume]";

type FallbackOutcome =
  | "success"
  | "tool-error"
  | "pending-error"
  | "running-error"
  | "result-error";

function createFixture(
  options: {
    outcome?: FallbackOutcome;
    wrapped?: boolean;
    streamFailure?: boolean;
    earlyWriteFailure?: "pending" | "running" | false;
    delayEarlySchedule?: boolean;
    recordReadSnapshot?: boolean;
    physicalAttempts?: boolean;
    inputLifecycle?: "complete" | "missing_end" | "error";
    scheduling?: "batch" | "readyQueue";
  } = {},
) {
  const sessionId = createSessionId("streaming-part-identity");
  const store = {
    ...createRecordingMessageStore(),
    async getProjectPermission() {
      return null;
    },
  };
  const writes: ToolPart[] = [];
  const requests: ModelRequest[] = [];
  const invocations: ReturnType<typeof getCurrentModelInvocationContext>[] = [];
  const producerTraces: TraceContext[] = [];
  const earlyFailure = Promise.withResolvers<void>();
  const scheduleStarted = Promise.withResolvers<void>();
  const releaseSchedule = Promise.withResolvers<void>();
  const lateExecutionSettled = Promise.withResolvers<void>();
  const registry = createToolRegistry();
  const handler = vi.fn(async (_input: unknown, context: ToolExecutionContext) => {
    if (context.traceContext) producerTraces.push(context.traceContext);
    if (options.outcome === "tool-error") throw new Error(READ_ERROR);
    if (options.recordReadSnapshot) {
      context.recordReadFileStateMetadata?.({
        content: READ_OUTPUT,
        isPartialView: false,
        mtimeMs: 1,
        path: "/tmp/stream-read.txt",
        readAtMs: 1,
        revisionId: "rev:stream-read",
        schemaVersion: 1,
        sizeBytes: READ_OUTPUT.length,
        tool: "Read",
      });
    }
    return READ_OUTPUT;
  });
  let earlyWriteFailed = false;
  const savePart = store.savePart.bind(store);
  store.savePart = async (part: MessagePart) => {
    if (part.type === "tool" && part.callID === CALL_ID) {
      writes.push(part);
      const earlyWriteFailure = options.earlyWriteFailure ?? "running";
      if (!earlyWriteFailed && part.state.status === earlyWriteFailure) {
        earlyWriteFailed = true;
        earlyFailure.resolve();
        throw new Error(WRITE_ERROR);
      }
      if (
        earlyWriteFailed &&
        ((options.outcome === "pending-error" && part.state.status === "pending") ||
          (options.outcome === "running-error" && part.state.status === "running") ||
          (options.outcome === "result-error" && part.state.status === "completed"))
      )
        throw new Error(WRITE_ERROR);
    }
    await savePart(part);
  };
  registry.register({
    capability: "Read fixture for streaming persistence failures",
    inputSchema: {},
    outputSchema: { type: "string" },
    timeout: { kind: "none" },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Read cancelled" },
    permission: {
      permission: "read",
      reason: "Read fixture",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["none"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 1024, maxModelBytes: 1024, strategy: "inline" },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    metadata: {
      name: "StreamRead",
      shouldDefer: options.wrapped,
      concurrentSafe: true,
      destructive: false,
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
    handler,
  });
  if (options.physicalAttempts) {
    const entry = registry.get("StreamRead")!;
    registry.register({
      ...entry,
      metadata: { ...entry.metadata, name: "StreamReadLate", readOnly: false },
    });
  }
  const logs: LogContext[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: (_message, context) => {
      if (context) logs.push(context);
    },
    warn: (_message, context) => {
      if (context) logs.push(context);
    },
    error: () => undefined,
    child: () => logger,
  };
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: "yolo",
      toolSearch: { mode: options.wrapped ? "local" : "off" },
      toolConcurrency: options.scheduling ? { scheduling: options.scheduling } : undefined,
      modelStreaming: "on",
      titleGeneration: { enabled: false },
    },
    {
      logger,
      eventStore: createTestSessionEventStore(),
      sessionStore: store as unknown as SessionStorePort,
      toolRegistry: registry,
      modelFactory: createTestModelFactory({
        async *streamText(request) {
          requests.push(request);
          const invocation = getCurrentModelInvocationContext();
          invocations.push(invocation);
          const publishAttempt = async (requestId: string, attempt: number) => {
            if (!options.physicalAttempts || !invocation?.traceContext) return;
            await invocation.statusSink?.publish({
              ...invocation.traceContext,
              timestamp: new Date().toISOString(),
              type: "model_request_started",
              requestId,
              providerId: "test" as ModelNetworkStatusEvent["providerId"],
              modelId: "test" as ModelNetworkStatusEvent["modelId"],
              transport: "sse",
              attempt,
              maxAttempts: 2,
            });
          };
          if (requests.length === 1) {
            await publishAttempt("physical-one", 1);
            if (options.inputLifecycle) {
              yield { type: "tool_input_start", id: CALL_ID, toolName: "StreamRead" };
              yield { type: "tool_input_delta", id: CALL_ID, delta: "{}" };
              if (options.inputLifecycle === "error") throw new Error("Model request timed out.");
              if (options.inputLifecycle === "complete")
                yield { type: "tool_input_end", id: CALL_ID };
            }
            yield {
              type: "tool_call",
              toolCall: options.wrapped
                ? {
                    id: CALL_ID,
                    name: "DeferredToolCall",
                    input: { name: "StreamRead", input: {} },
                  }
                : { id: CALL_ID, name: "StreamRead", input: {} },
            };
            if (options.physicalAttempts) {
              await publishAttempt("physical-two", 2);
              yield {
                type: "tool_call",
                toolCall: { id: "post-stream", name: "StreamReadLate", input: {} },
              };
            }
            if (options.delayEarlySchedule) await scheduleStarted.promise;
            else if (options.earlyWriteFailure !== false) await earlyFailure.promise;
            if (options.streamFailure) throw new Error("Model request timed out.");
            yield { type: "finish", finishReason: "tool-calls", usage: {} };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "finish", finishReason: "stop", usage: {} };
        },
      }),
    },
  );
  if (options.delayEarlySchedule) {
    const internal = runtime as unknown as AgentRuntimeInternal;
    const scheduleTools = internal.scheduleTools.bind(internal);
    vi.spyOn(internal, "scheduleTools").mockImplementationOnce(async (...args) => {
      scheduleStarted.resolve();
      await releaseSchedule.promise;
      return scheduleTools(...args);
    });
    const executeTools = internal.executeTools.bind(internal);
    vi.spyOn(internal, "executeTools").mockImplementation(async (...args) => {
      try {
        return await executeTools(...args);
      } finally {
        if (args[0].some((call) => call.id === CALL_ID)) lateExecutionSettled.resolve();
      }
    });
  }
  const parts = () =>
    store.savedParts.filter(
      (part): part is ToolPart => part.type === "tool" && part.callID === CALL_ID,
    );
  const hydrate = async () => {
    const history = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history, messages: await store.messages() });
    return buildProviderRequestMessages({ entries: history.toRuntimeEntries() }).messages;
  };
  return {
    runtime,
    logs,
    parts,
    writes,
    requests,
    handler,
    hydrate,
    releaseSchedule,
    lateExecutionSettled,
    producerTraces,
    invocations,
  };
}

function expectSingleRead(
  messages: readonly ModelInputMessage[],
  isError: boolean,
  content: string,
) {
  expect(
    messages.flatMap((message) => (message.role === "assistant" ? (message.toolCalls ?? []) : [])),
  ).toEqual([{ id: CALL_ID, name: "StreamRead", input: {}, blockIndex: 0 }]);
  const results = messages.filter((message) => message.role === "tool");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ toolCallId: CALL_ID, isError });
  expect(JSON.stringify(results[0]?.content)).toContain(content);
}

describe("streaming tool attempt history", () => {
  it("keeps sequence ranges ordered when sink completions arrive out of order", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    internal.eventSinks.add({
      async onSessionEvent(event) {
        if ((event.payload as { delta?: string }).delta === "first") {
          reached.resolve();
          await release.promise;
        }
      },
    });
    const trace = { ...internal.rootTraceContext, requestId: "out-of-order-sink" };
    const pending = internal.appendEvent(
      internal.createEvent(
        SessionEventType.ModelStreaming,
        { kind: "text_delta", delta: "first" },
        trace,
      ),
      trace,
    );
    await reached.promise;
    try {
      await internal.appendEvent(
        internal.createEvent(
          SessionEventType.ModelStreaming,
          { kind: "text_delta", delta: "second" },
          trace,
        ),
        trace,
      );
    } finally {
      release.resolve();
      await pending;
    }
    await fixture.runtime.close();
    for (const event of ["runtime.event.pipeline.summary", "runtime.event.sink.summary"]) {
      expect(fixture.logs).toContainEqual(
        expect.objectContaining({
          event,
          requestId: trace.requestId,
          firstSessionEventSequenceNumber: 1,
          lastSessionEventSequenceNumber: 2,
        }),
      );
    }
  });

  it("flushes sub-threshold event and sink diagnostics when the runtime closes", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    internal.eventSinks.add({ onSessionEvent: async () => {} });
    const trace = { ...internal.rootTraceContext, requestId: "closing-aggregate" };
    await internal.appendEvent(
      internal.createEvent(
        SessionEventType.ModelStreaming,
        { kind: "text_delta", delta: "fixture" },
        trace,
      ),
      trace,
    );
    expect(fixture.logs.some((entry) => entry.event === "runtime.event.pipeline.summary")).toBe(
      false,
    );
    await fixture.runtime.close();
    await fixture.runtime.close();
    for (const event of ["runtime.event.pipeline.summary", "runtime.event.sink.summary"]) {
      const records = fixture.logs.filter(
        (entry) => entry.event === event && entry.requestId === trace.requestId,
      );
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ flushReason: "runtime_close", status: "completed" });
    }
  });

  it("keeps sink identities stable when an earlier subscription is removed", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    const firstSink = { onSessionEvent: async () => {} };
    internal.eventSinks.add(firstSink);
    internal.eventSinks.add({ onSessionEvent: async () => {} });
    const trace = { ...internal.rootTraceContext, requestId: "sink-identities" };
    await internal.appendEvent(
      internal.createEvent(
        SessionEventType.ModelStreaming,
        { kind: "text_delta", delta: "fixture" },
        trace,
      ),
      trace,
    );
    internal.eventSinks.delete(firstSink);
    await internal.appendEvent(
      internal.createEvent(SessionEventType.SessionTitleUpdated, { title: "fixture" }, trace),
      trace,
    );
    const summaries = fixture.logs.filter(
      (entry) =>
        entry.event === "runtime.event.sink.summary" && entry.requestId === trace.requestId,
    );
    expect(summaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sinkIndex: 0, count: 1 }),
        expect.objectContaining({ sinkIndex: 1, count: 2 }),
      ]),
    );
  });

  it("keeps aggregate producer traces when a later physical request triggers flushing", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    internal.eventSinks.add({ onSessionEvent: async () => {} });
    const first = { ...internal.rootTraceContext, requestId: "aggregate-first" };
    const next = { ...internal.rootTraceContext, requestId: "aggregate-next" };
    const event = internal.createEvent(
      SessionEventType.ModelStreaming,
      { kind: "text_delta", delta: "fixture" },
      first,
    );
    await internal.appendEvent(event, first);
    await internal.appendEvent(
      internal.createEvent(SessionEventType.SessionTitleUpdated, { title: "fixture" }, next),
      next,
    );
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "runtime.event.pipeline.summary",
        requestId: first.requestId,
        firstSessionEventSequenceNumber: expect.any(Number),
        eventCount: 1,
      }),
    );
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "runtime.event.sink.summary",
        requestId: first.requestId,
        count: 1,
      }),
    );
  });

  it("retains a sink completion when another event flushes during its await", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    internal.eventSinks.add({
      async onSessionEvent(event) {
        if (event.type === SessionEventType.ModelStreaming) {
          reached.resolve();
          await release.promise;
        }
      },
    });
    const trace = { ...internal.rootTraceContext, requestId: "concurrent-sink" };
    const pending = internal.appendEvent(
      internal.createEvent(
        SessionEventType.ModelStreaming,
        { kind: "text_delta", delta: "fixture" },
        trace,
      ),
      trace,
    );
    await reached.promise;
    try {
      await internal.appendEvent(
        internal.createEvent(SessionEventType.SessionTitleUpdated, { title: "fixture" }, trace),
        trace,
      );
    } finally {
      release.resolve();
      await pending;
    }
    await internal.appendEvent(
      internal.createEvent(SessionEventType.SessionTitleUpdated, { title: "fixture" }, trace),
      trace,
    );
    const summaries = fixture.logs.filter(
      (entry) =>
        entry.event === "runtime.event.sink.summary" && entry.requestId === trace.requestId,
    );
    expect(summaries.reduce((count, entry) => count + Number(entry.count), 0)).toBe(3);
    expect(summaries.every((entry) => Number(entry.count) > 0)).toBe(true);
  });

  it("attributes blocked final-call delivery to drain before dispatching the tool", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const reachedSink = Promise.withResolvers<void>();
    const releaseSink = Promise.withResolvers<void>();
    const internal = fixture.runtime as unknown as AgentRuntimeInternal;
    internal.eventSinks.add({
      async onSessionEvent(event) {
        const payload = event.payload as { kind?: string; toolCallId?: string };
        if (
          event.type === SessionEventType.ModelStreaming &&
          payload.kind === "tool_call" &&
          payload.toolCallId === CALL_ID
        ) {
          reachedSink.resolve();
          await releaseSink.promise;
        }
      },
    });
    const turn = fixture.runtime.executeTurn("read files");
    try {
      await reachedSink.promise;
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(
        fixture.logs
          .filter((log) => log.stage === "model.tool_call_drain")
          .map((log) => log.status),
      ).toEqual(["started"]);
    } finally {
      releaseSink.resolve();
      await turn;
    }
    expect(fixture.handler).toHaveBeenCalledOnce();
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "runtime.pipeline.stage.finished",
        stage: "model.tool_call_drain",
        outcome: "completed",
      }),
    );
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        event: "runtime.event.sink.summary",
        count: expect.any(Number),
        durationMs: expect.any(Number),
      }),
    );
  });

  it.each(["complete", "missing_end", "error"] as const)(
    "closes tool input stages once after %s and preserves the physical request",
    async (inputLifecycle) => {
      const fixture = createFixture({
        earlyWriteFailure: false,
        physicalAttempts: true,
        inputLifecycle,
      });
      if (inputLifecycle === "error")
        await expect(fixture.runtime.executeTurn("read files")).rejects.toBeDefined();
      else await fixture.runtime.executeTurn("read files");
      const starts = fixture.logs.filter(
        (log) => log.event === "runtime.pipeline.stage.started" && log.stage === "model.tool_input",
      );
      const finishes = fixture.logs.filter(
        (log) =>
          log.event === "runtime.pipeline.stage.finished" && log.stage === "model.tool_input",
      );
      expect(starts).toHaveLength(1);
      expect(finishes).toHaveLength(1);
      expect(finishes[0]).toMatchObject({
        spanId: starts[0]!.spanId,
        toolCallId: CALL_ID,
        requestId: "physical-one",
        outcome: inputLifecycle === "complete" ? "completed" : "error",
        durationMs: expect.any(Number),
      });
      if (inputLifecycle !== "error") {
        expect(fixture.logs).toContainEqual(
          expect.objectContaining({
            event: "runtime.pipeline.stage.finished",
            stage: "model.tool_call_drain",
            requestId: "physical-one",
            toolCallId: CALL_ID,
          }),
        );
        expect(fixture.logs).toContainEqual(
          expect.objectContaining({
            event: "tool.streaming.admission",
            toolCallId: "post-stream",
            reason: "not_read_only",
          }),
        );
      }
    },
  );

  it("keeps physical producer attempts distinct within one logical call for streamed and poststream tools", async () => {
    const fixture = createFixture({ earlyWriteFailure: false, physicalAttempts: true });
    await fixture.runtime.executeTurn("read files");
    expect(fixture.producerTraces).toHaveLength(2);
    const [early, late] = fixture.producerTraces;
    expect(early).toMatchObject({
      stepId: expect.any(String),
      logicalCallId: expect.any(String),
      requestId: "physical-one",
      batchId: expect.any(String),
    });
    expect(late).toMatchObject({
      stepId: early!.stepId,
      logicalCallId: early!.logicalCallId,
      requestId: "physical-two",
      batchId: early!.batchId,
    });
    expect(fixture.invocations[0]?.modelCall?.logicalCallId).toBe(early!.logicalCallId);
    expect(fixture.invocations[0]?.traceContext?.stepId).toBe(early!.stepId);
    expect(fixture.invocations[1]?.modelCall?.logicalCallId).not.toBe(early!.logicalCallId);
  });

  it.each([
    { outcome: "success", status: "completed", isError: false, content: READ_OUTPUT, calls: 1 },
    { outcome: "tool-error", status: "error", isError: true, content: READ_ERROR, calls: 1 },
    {
      outcome: "pending-error",
      status: "pending",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 0,
    },
    {
      outcome: "running-error",
      status: "pending",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 0,
    },
    {
      outcome: "result-error",
      status: "running",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 1,
    },
  ] as const)(
    "hydrates one call from separate attempts when fallback ends in $outcome",
    async ({ outcome, status, isError, content, calls }) => {
      const fixture = createFixture({ outcome });
      const turn = fixture.runtime.executeTurn("read a file");
      if (outcome.endsWith("-error") && outcome !== "tool-error") {
        await expect(turn).rejects.toBeDefined();
      } else {
        expect((await turn).response).toBe("done");
        expectSingleRead(fixture.requests[1]!.messages, isError, content);
      }
      expect(fixture.handler).toHaveBeenCalledTimes(calls);
      expect(fixture.parts()).toHaveLength(outcome === "pending-error" ? 1 : 2);
      expect(fixture.parts()[0]).toMatchObject({
        id: fixture.writes[0]!.id,
        blockIndex: 0,
        state: { status: "pending" },
      });
      expect(fixture.parts().at(-1)).toMatchObject({
        blockIndex: 0,
        state: { status },
      });
      expectSingleRead(await fixture.hydrate(), isError, content);
      expect(new Set(fixture.writes.map((part) => part.id)).size).toBe(2);
    },
  );

  it("stores the read-state snapshot index on a result settled from early execution", async () => {
    const fixture = createFixture({ earlyWriteFailure: false, recordReadSnapshot: true });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(fixture.parts()).toEqual([
      expect.objectContaining({
        id: fixture.writes[0]!.id,
        blockIndex: 0,
        state: expect.objectContaining({
          status: "completed",
          metadata: expect.objectContaining({
            readFileState: expect.objectContaining({ snapshotIndex: expect.any(Number) }),
          }),
        }),
      }),
    ]);
  });

  it("persists fallback when the first pending write failed", async () => {
    const fixture = createFixture({ earlyWriteFailure: "pending" });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(fixture.parts()).toHaveLength(1);
    expect(fixture.parts()[0]?.id).not.toBe(fixture.writes[0]?.id);
    expectSingleRead(await fixture.hydrate(), false, READ_OUTPUT);
  });

  it("preserves target part and wrapper model identity during failed stream recovery", async () => {
    const fixture = createFixture({ wrapped: true, streamFailure: true });
    await fixture.runtime.executeTurn("call the deferred tool");
    expect(fixture.handler).not.toHaveBeenCalled();
    const call = {
      id: CALL_ID,
      name: "DeferredToolCall",
      input: { name: "StreamRead", input: {} },
      blockIndex: 0,
    };
    for (const messages of [fixture.requests[1]!.messages, await fixture.hydrate()]) {
      expect(messages.flatMap((message) => message.toolCalls ?? [])).toEqual([call]);
      expect(messages.find((message) => message.role === "tool")).toMatchObject({
        toolName: "DeferredToolCall",
        toolCallId: CALL_ID,
        isError: true,
      });
    }
    expect(fixture.parts().at(-1)).toMatchObject({
      tool: "StreamRead",
      metadata: { modelCallWrapper: "DeferredToolCall" },
      state: { input: {}, status: "error" },
    });
  });

  it("selects the new synthetic result after stream failure", async () => {
    const fixture = createFixture({ streamFailure: true });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).not.toHaveBeenCalled();
    expect(fixture.parts()).toHaveLength(2);
    expect(fixture.parts().at(-1)?.id).not.toBe(fixture.writes[0]!.id);
    expect(fixture.parts().at(-1)).toMatchObject({
      state: { status: "error" },
    });
    expectSingleRead(fixture.requests[1]!.messages, true, "Side effects may be unknown");
    expectSingleRead(await fixture.hydrate(), true, "Side effects may be unknown");
  });

  it.each([
    { scheduling: undefined, earlierStatus: "running" },
    { scheduling: "batch", earlierStatus: "running" },
    { scheduling: "readyQueue", earlierStatus: "pending" },
  ] as const)(
    "selects synthetic recovery after late scheduling in $scheduling mode",
    async ({ scheduling, earlierStatus }) => {
      const fixture = createFixture({
        earlyWriteFailure: false,
        streamFailure: true,
        delayEarlySchedule: true,
        scheduling,
      });
      try {
        expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
        const recoveredPart = structuredClone(fixture.parts().at(-1));
        fixture.releaseSchedule.resolve();
        await fixture.lateExecutionSettled.promise;
        expect(fixture.parts().at(-1)).toEqual(recoveredPart);
        // 根因：实验的提前取消不能改变旧 batch 落盘边界；readyQueue 未派发项则必须保留 pending。
        expect(fixture.parts().map((part) => part.state.status)).toEqual([earlierStatus, "error"]);
        expect(fixture.handler).not.toHaveBeenCalled();
        expectSingleRead(await fixture.hydrate(), true, "Side effects may be unknown");
      } finally {
        fixture.releaseSchedule.resolve();
      }
    },
  );
});

describe("assistant block index allocation", () => {
  async function runStream(events: ModelEvent[]) {
    const store = {
      ...createRecordingMessageStore(),
      async getProjectPermission() {
        return null;
      },
    };
    const requests: ModelRequest[] = [];
    const eventStore = createTestSessionEventStore();
    const sessionId = createSessionId("block-index");
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", modelStreaming: "on", titleGeneration: { enabled: false } },
      {
        eventStore,
        sessionStore: store as unknown as SessionStorePort,
        toolRegistry: createToolRegistry(),
        modelFactory: createTestModelFactory({
          async *streamText(request) {
            requests.push(request);
            if (requests.length === 1) {
              yield* events;
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield { type: "finish", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    await runtime.executeTurn("run");
    const firstAssistantId = store.savedMessages.find(
      (message) => message.role === "assistant",
    )?.id;
    const firstAssistantParts = store.savedParts.filter(
      (part: MessagePart) => part.messageID === firstAssistantId,
    ) as MessagePart[];
    const blocks = firstAssistantParts
      .filter((part) => part.type === "reasoning" || part.type === "text" || part.type === "tool")
      .map((part) => [
        part.type === "tool" ? part.callID : (part as { text: string }).text,
        (part as { blockIndex?: number }).blockIndex,
      ]);
    const streamingKinds = (await eventStore.getEvents(sessionId))
      .filter((event) => event.type === SessionEventType.ModelStreaming)
      .map((event) => (event.payload as { kind: string }).kind);
    return { blocks, requests, streamingKinds };
  }

  const finishToolCalls: ModelEvent = { type: "finish", finishReason: "tool-calls", usage: {} };

  it("shares one sequence across reasoning, text, and tools in arrival order", async () => {
    const { blocks, requests } = await runStream([
      { type: "reasoning_start", id: "r0" },
      { type: "reasoning_delta", id: "r0", text: "first thought" },
      { type: "reasoning_end", id: "r0" },
      { type: "text_start", id: "t0" },
      { type: "text_delta", id: "t0", text: "first" },
      { type: "text_end", id: "t0" },
      { type: "reasoning_start", id: "r1" },
      { type: "reasoning_delta", id: "r1", text: "second thought" },
      { type: "reasoning_end", id: "r1" },
      { type: "text_start", id: "t1" },
      { type: "text_delta", id: "t1", text: "second" },
      { type: "text_end", id: "t1" },
      { type: "tool_input_start", id: "call", toolName: "Missing" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["first thought", 0],
        ["first", 1],
        ["second thought", 2],
        ["second", 3],
        ["call", 4],
      ]),
    );
    expect(requests[1]?.messages.find((message) => message.role === "assistant")?.content).toEqual([
      expect.objectContaining({ type: "reasoning", text: "first thought", blockIndex: 0 }),
      { type: "text", text: "first", blockIndex: 1 },
      expect.objectContaining({ type: "reasoning", text: "second thought", blockIndex: 2 }),
      { type: "text", text: "second", blockIndex: 3 },
    ]);
  });

  it("opens a new text block when an id is reused after a tool call", async () => {
    // openai-compatible 在工具调用之后不关闭文字块，后续文字复用 txt-0。
    const { blocks, streamingKinds } = await runStream([
      { type: "text_start", id: "txt-0" },
      { type: "text_delta", id: "txt-0", text: "before" },
      { type: "tool_input_start", id: "call", toolName: "Missing" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      { type: "text_delta", id: "txt-0", text: "after" },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["call", 1],
        ["after", 2],
      ]),
    );
    // 新块补发 text_start，live 界面和冷恢复一样分成两行。
    expect(streamingKinds.filter((kind) => kind === "text_start")).toHaveLength(2);
  });

  it("allocates at tool_call when there is no tool_input_start", async () => {
    const { blocks } = await runStream([
      { type: "text_delta", text: "before" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["call", 1],
      ]),
    );
  });

  it("does not reset the counter across provider tool rounds", async () => {
    const { blocks } = await runStream([
      { type: "text_delta", id: "t0", text: "before" },
      {
        type: "tool_call",
        toolCall: { id: "server", name: "analyze_image", input: {}, providerExecuted: true },
      },
      { type: "provider_tool_result", toolCallId: "server", output: "ok", isError: false },
      { type: "text_delta", id: "t0", text: "after" },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["server", 1],
        ["after", 2],
      ]),
    );
  });
});
