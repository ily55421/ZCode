import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type MessagePart,
  type ModelInputMessage,
  type SessionStorePort,
  type ToolArtifactStorePort,
  type Logger,
  type LogContext,
  getCurrentModelInvocationContext,
} from "@zcode/contracts";
import { createToolRegistry } from "../src/tool/registry.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

const CALL_IDS = ["settlement-first", "settlement-second", "settlement-third"];
const OUTPUTS = ["first output", "second output", "third output"];
const IMAGE_DATA = "data:image/png;base64,c2V0dGxlbWVudA==";
const IMAGE_CONTENT = [{ type: "image" as const, mediaType: "image/png", dataUrl: IMAGE_DATA }];
const INTERRUPTED_RESULT = "[Tool execution was interrupted before resume]";
type Failure = "part" | "media" | "usage";

function createFixture(
  options: {
    failure?: Failure;
    image?: boolean;
    blockSiblings?: boolean;
    blockSettlement?: boolean;
    blockFirstHandler?: boolean;
    scheduling?: "batch" | "readyQueue";
  } = {},
) {
  const sessionId = createSessionId("tool-result-settlement");
  const failure = new Error(`injected ${options.failure} persistence failure`);
  const store = {
    ...createRecordingMessageStore(),
    async getProjectPermission() {
      return null;
    },
  };
  const logs: LogContext[] = [];
  const logger: Logger = {
    debug: (_message, context) => {
      if (context) logs.push(context);
    },
    info: (_message, context) => {
      if (context) logs.push(context);
    },
    warn: (_message, context) => {
      if (context) logs.push(context);
    },
    error: () => undefined,
    child: () => logger,
  };
  const settlementStarted = Promise.withResolvers<void>();
  const releaseSettlement = Promise.withResolvers<void>();
  const invocationContexts: ReturnType<typeof getCurrentModelInvocationContext>[] = [];
  const eventStore = createTestSessionEventStore();
  const firstCompleted = Promise.withResolvers<void>();
  const secondCompleted = Promise.withResolvers<void>();
  const releaseFirstHandler = Promise.withResolvers<void>();
  const siblingsStarted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const requests: Array<readonly ModelInputMessage[]> = [];
  const registry = createToolRegistry();
  const artifacts = new Map<string, string>();
  let injectFailure = Boolean(options.failure);
  const savePart = store.savePart.bind(store);
  store.savePart = async (part: MessagePart) => {
    if (
      options.blockSettlement &&
      part.type === "tool" &&
      part.callID === CALL_IDS[0] &&
      part.state.status === "completed"
    ) {
      settlementStarted.resolve();
      await releaseSettlement.promise;
    }
    if (
      injectFailure &&
      options.failure === "part" &&
      part.type === "tool" &&
      part.callID === CALL_IDS[1] &&
      part.state.status === "completed"
    )
      throw failure;
    await savePart(part);
  };
  const append = eventStore.append.bind(eventStore);
  vi.spyOn(eventStore, "append").mockImplementation(async (event) => {
    if (
      injectFailure &&
      options.failure === "usage" &&
      event.type === SessionEventType.ModelComplete &&
      (event.payload as { stopReason?: string }).stopReason === "tool_internal"
    )
      throw failure;
    const stored = await append(event);
    if (
      event.type === SessionEventType.ToolCallResult &&
      (event.payload as { toolCallId?: string }).toolCallId === CALL_IDS[0]
    )
      firstCompleted.resolve();
    if (
      event.type === SessionEventType.ToolCallResult &&
      (event.payload as { toolCallId?: string }).toolCallId === CALL_IDS[1]
    )
      secondCompleted.resolve();
    return stored;
  });
  const writeArtifact = vi.fn<ToolArtifactStorePort["writeToolResultArtifact"]>(
    async (request, writeOptions) => {
      if (writeOptions?.signal?.aborted) throw writeOptions.signal.reason;
      if (injectFailure && options.failure === "media") throw failure;
      const uri = `zcode-artifact://settlement/${artifacts.size}`;
      artifacts.set(uri, request.content);
      return {
        id: uri,
        uri,
        path: uri,
        bytes: request.content.length,
        contentType: request.contentType ?? "text/plain",
        createdAt: new Date(),
      };
    },
  );
  const artifactStore: ToolArtifactStorePort = {
    writeToolResultArtifact: writeArtifact,
    async readToolResultArtifact({ uri }) {
      const content = artifacts.get(uri);
      if (!content) throw new Error(`Missing artifact ${uri}`);
      return { uri, content, bytes: content.length, contentType: "text/plain" };
    },
  };
  const handlers = CALL_IDS.map((id, index) => {
    const handler = vi.fn(async (_input, context) => {
      if (options.blockFirstHandler && index === 0) await releaseFirstHandler.promise;
      if (options.blockSiblings && index > 0) {
        siblingsStarted[index - 1]!.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (context.abortSignal.aborted) reject(context.abortSignal.reason);
          else
            context.abortSignal.addEventListener(
              "abort",
              () => reject(context.abortSignal.reason),
              { once: true },
            );
        });
      }
      return options.failure === "usage" && index === 0
        ? { text: OUTPUTS[index], modelUsage: { inputTokens: 1, outputTokens: 1 } }
        : OUTPUTS[index];
    });
    registry.register({
      inputSchema: {},
      metadata: {
        name: `Read${index}`,
        concurrentSafe: true,
        destructive: false,
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler,
      ...(options.image && index === 0 ? { formatModelContent: () => IMAGE_CONTENT } : {}),
    });
    return handler;
  });
  const modelFactory = createTestModelFactory({
    async generateText(request) {
      invocationContexts.push(getCurrentModelInvocationContext());
      requests.push(structuredClone(request.messages));
      if (requests.length === 1)
        return {
          text: "",
          finishReason: "tool-calls",
          usage: {},
          toolCalls: CALL_IDS.map((id, index) => ({ id, name: `Read${index}`, input: {} })),
        };
      return { text: "done", finishReason: "stop", usage: {} };
    },
  });
  const buildRuntime = (events = eventStore) =>
    createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        modelStreaming: "off",
        titleGeneration: { enabled: false },
        ...(options.blockFirstHandler
          ? { toolConcurrency: { maxConcurrency: 2, scheduling: options.scheduling } }
          : {}),
      },
      {
        logger,
        eventStore: events,
        sessionStore: store as unknown as SessionStorePort,
        artifactStore,
        toolRegistry: registry,
        modelFactory,
      },
    );
  return {
    runtime: buildRuntime(),
    logs,
    invocationContexts,
    settlementStarted,
    releaseSettlement,
    secondCompleted,
    releaseFirstHandler,
    requests,
    handlers,
    failure,
    store,
    writeArtifact,
    readyToStop: () =>
      Promise.all([firstCompleted.promise, ...siblingsStarted.map((item) => item.promise)]),
    recoverStorage: () => {
      injectFailure = false;
    },
    async durableCallIds() {
      const events = await eventStore.getEvents(sessionId);
      return {
        anchors: events
          .filter((event) => event.type === SessionEventType.StreamRecoveryAnchorCreated)
          .map((event) => (event.payload as { toolCallId: string }).toolCallId),
        committed: events
          .filter(
            (event) =>
              event.type === SessionEventType.StreamingToolLedgerUpdated &&
              (event.payload as { status: string }).status === "tool_result_committed",
          )
          .map((event) => (event.payload as { toolCallId: string }).toolCallId),
      };
    },
    async coldResume() {
      const resumed = buildRuntime(createTestSessionEventStore());
      await resumed.resumeFromStore();
      await resumed.executeTurn("continue after restart");
      return requests.at(-1)!;
    },
  };
}

const TOOL_INTERRUPT_MARKER = "[Request interrupted by user for tool use]";
// 用户停止时被取消的工具统一给模型这段文字。
const USER_STOPPED_TOOL_RESULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

function userTextsAfterResults(messages: readonly ModelInputMessage[]): string[] {
  const lastResult = messages.findLastIndex((message) => message.role === "tool");
  return messages
    .slice(lastResult + 1)
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    )
    .filter((text) => !text.startsWith("<system-reminder>"));
}

function pairedResults(messages: readonly ModelInputMessage[]) {
  const calls = messages.flatMap((message) =>
    message.role === "assistant" ? (message.toolCalls ?? []) : [],
  );
  const results = messages.filter((message) => message.role === "tool");
  expect(calls.map((call) => call.id)).toEqual(CALL_IDS);
  expect(results.map((result) => result.toolCallId)).toEqual(CALL_IDS);
  return results;
}

describe("runtime tool result settlement", () => {
  it("closes persistence stages and the continuation tail with real correlated endpoints", async () => {
    const fixture = createFixture();
    await fixture.runtime.executeTurn("run tools");
    const completed = fixture.logs.filter((log) => log.event === "runtime.pipeline.stage.finished");
    for (const stage of [
      "settlement.part",
      "settlement.checkpoint",
      "settlement.anchor",
      "settlement.ledger",
      "settlement.attachments",
      "continuation.tail",
    ]) {
      const records = completed.filter((log) => log.stage === stage);
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) {
        expect(record).toMatchObject({
          outcome: "completed",
          traceId: expect.any(String),
          spanId: expect.any(String),
          parentSpanId: expect.any(String),
          batchId: expect.any(String),
          startedAt: expect.any(String),
          endedAt: expect.any(String),
          durationMs: expect.any(Number),
        });
      }
    }
    expect(pairedResults(fixture.requests[1]!).map((result) => result.content)).toEqual(OUTPUTS);
  });

  it("reports isolated usage write failures and skips unavailable stores truthfully", async () => {
    const skipped = createFixture();
    await skipped.runtime.executeTurn("run tools");
    expect(
      skipped.logs.filter(
        (log) =>
          log.stage === "settlement.usage" && log.event === "runtime.pipeline.stage.finished",
      ),
    ).toEqual(
      CALL_IDS.map((toolCallId) => expect.objectContaining({ toolCallId, outcome: "skipped" })),
    );

    const failed = createFixture();
    Object.assign(failed.store, {
      recordModelUsage: async () => undefined,
      upsertTurnUsage: async () => undefined,
      upsertToolUsage: async () => {
        throw new Error("injected usage storage failure");
      },
    });
    await failed.runtime.executeTurn("run tools");
    expect(
      failed.logs.filter(
        (log) =>
          log.stage === "settlement.usage" && log.event === "runtime.pipeline.stage.finished",
      ),
    ).toEqual(
      CALL_IDS.map((toolCallId) => expect.objectContaining({ toolCallId, outcome: "error" })),
    );
    expect(pairedResults(failed.requests[1]!).map((result) => result.content)).toEqual(OUTPUTS);
  });

  it("records a failed persistence stage without inventing later commits", async () => {
    const fixture = createFixture({ failure: "part" });
    await expect(fixture.runtime.executeTurn("run tools")).rejects.toBeDefined();
    const stages = fixture.logs.filter((log) => log.event === "runtime.pipeline.stage.finished");
    expect(stages).toContainEqual(
      expect.objectContaining({
        stage: "settlement.part",
        outcome: "error",
        toolCallId: CALL_IDS[1],
      }),
    );
    expect(
      stages.filter((log) => log.stage === "settlement.anchor").map((log) => log.toolCallId),
    ).toEqual([CALL_IDS[0]]);
    expect(stages.some((log) => log.stage === "continuation.tail")).toBe(false);
  });
  it.each([undefined, "batch", "readyQueue"] as const)(
    "keeps result pairing and only replenishes runtime slots for %s scheduling",
    async (scheduling) => {
      const fixture = createFixture({ blockFirstHandler: true, scheduling });
      const turn = fixture.runtime.executeTurn("run tools");
      try {
        await fixture.secondCompleted.promise;
        if (scheduling === "readyQueue") {
          await vi.waitFor(() => expect(fixture.handlers[2]).toHaveBeenCalledOnce());
        } else {
          expect(fixture.handlers[2]).not.toHaveBeenCalled();
        }
      } finally {
        fixture.releaseFirstHandler.resolve();
        await turn;
      }
      expect(pairedResults(fixture.requests[1]!).map((result) => result.content)).toEqual(OUTPUTS);
      expect(await fixture.durableCallIds()).toEqual({ anchors: CALL_IDS, committed: CALL_IDS });
    },
  );

  it("measures the complete blocked settlement once and keeps request preparation separate", async () => {
    let now = 10;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const fixture = createFixture({ blockSettlement: true });
      const turn = fixture.runtime.executeTurn("run tools");
      await fixture.settlementStarted.promise;
      expect(fixture.logs.filter((log) => log.event === "tool.results.settlement")).toHaveLength(0);
      expect(fixture.requests).toHaveLength(1);
      now = 90;
      fixture.releaseSettlement.resolve();
      await turn;
      const summaries = fixture.logs.filter((log) => log.event === "tool.results.settlement");
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        outcome: "completed",
        toolResultsSettlementMs: 80,
        batchId: expect.any(String),
        stepId: expect.any(String),
        logicalCallId: expect.any(String),
      });
      const preparations = fixture.logs.filter((log) => log.event === "model.request.preparation");
      expect(preparations).toHaveLength(2);
      expect(preparations[1]).toMatchObject({
        outcome: "completed",
        nextRequestPreparationMs: 0,
        previousBatchId: summaries[0]!.batchId,
      });
      expect(fixture.invocationContexts[0]?.modelCall?.logicalCallId).toBe(
        summaries[0]!.logicalCallId,
      );
      expect(fixture.invocationContexts[1]?.modelCall?.logicalCallId).not.toBe(
        summaries[0]!.logicalCallId,
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["error", "cancelled"] as const)(
    "times blocked preparation ending in %s without invoking the provider",
    async (outcome) => {
      const fixture = createFixture();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const controller = new AbortController();
      const internal = fixture.runtime as unknown as AgentRuntimeInternal;
      vi.spyOn(internal, "initializeMcp").mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        throw new Error("preparation failed");
      });
      const turn = fixture.runtime.executeTurn("run tools", undefined, {
        abortSignal: controller.signal,
      });
      const rejected = expect(turn).rejects.toBeDefined();
      await started.promise;
      expect(fixture.logs.filter((log) => log.event === "model.request.preparation")).toHaveLength(
        0,
      );
      if (outcome === "cancelled") controller.abort();
      release.resolve();
      await rejected;
      expect(fixture.requests).toHaveLength(0);
      expect(fixture.logs.filter((log) => log.event === "model.request.preparation")).toEqual([
        expect.objectContaining({ outcome, nextRequestPreparationMs: expect.any(Number) }),
      ]);
    },
  );

  it("reports cancellation only after blocked settlement closes", async () => {
    const fixture = createFixture({ blockSettlement: true });
    const controller = new AbortController();
    const turn = fixture.runtime.executeTurn("run tools", undefined, {
      abortSignal: controller.signal,
    });
    const rejected = expect(turn).rejects.toBeDefined();
    await fixture.settlementStarted.promise;
    controller.abort();
    fixture.releaseSettlement.resolve();
    await rejected;
    expect(fixture.logs.filter((log) => log.event === "tool.results.settlement")).toEqual([
      expect.objectContaining({
        outcome: "cancelled",
        toolResultsSettlementMs: expect.any(Number),
      }),
    ]);
    expect(fixture.requests).toHaveLength(1);
  });

  it.each<Failure>(["part", "media", "usage"])(
    "reports %s settlement failure once",
    async (failure) => {
      const fixture = createFixture({ failure, image: failure === "media" });
      await expect(fixture.runtime.executeTurn("run tools")).rejects.toBeDefined();
      const summaries = fixture.logs.filter((log) => log.event === "tool.results.settlement");
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        outcome: "error",
        toolResultsSettlementMs: expect.any(Number),
      });
      expect(fixture.requests).toHaveLength(1);
    },
  );

  it.each<Failure>(["part", "media", "usage"])(
    "retains the whole batch after %s persistence fails",
    async (failure) => {
      const fixture = createFixture({ failure, image: failure === "media" });
      await expect(fixture.runtime.executeTurn("run tools")).rejects.toMatchObject({
        cause: fixture.failure,
      });
      expect(fixture.requests).toHaveLength(1);
      const durableIds = failure === "part" ? [CALL_IDS[0]] : [];
      expect(await fixture.durableCallIds()).toEqual({
        anchors: durableIds,
        committed: durableIds,
      });
      fixture.recoverStorage();
      await expect(fixture.runtime.executeTurn("continue after recovery")).resolves.toMatchObject({
        response: "done",
      });
      const results = pairedResults(fixture.requests[1]!);
      expect(results.every((result) => !result.isError)).toBe(true);
      if (failure === "media") expect(results[0]!.content).toEqual(IMAGE_CONTENT);
      else expect(JSON.stringify(results[0]!.content)).toContain(OUTPUTS[0]);
      expect(results.slice(1).map((result) => result.content)).toEqual(OUTPUTS.slice(1));
      for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
      expect(await fixture.durableCallIds()).toEqual({
        anchors: durableIds,
        committed: durableIds,
      });
      if (failure === "part") {
        const cold = pairedResults(await fixture.coldResume());
        expect(cold[0]!.content).toBe(OUTPUTS[0]);
        expect(cold.slice(1).map((result) => [result.isError, result.content])).toEqual([
          [true, INTERRUPTED_RESULT],
          [true, INTERRUPTED_RESULT],
        ]);
        for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("preserves successful image and cancelled siblings across Stop and cold resume", async () => {
    const fixture = createFixture({ image: true, blockSiblings: true });
    const controller = new AbortController();
    const turn = fixture.runtime.executeTurn("read image and siblings", undefined, {
      abortSignal: controller.signal,
    });
    const rejection = expect(turn).rejects.toMatchObject({ type: "turn_cancelled" });
    try {
      await fixture.readyToStop();
      controller.abort(new Error("user stop"));
      await rejection;
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.writeArtifact).toHaveBeenCalledTimes(1);
      expect(await fixture.durableCallIds()).toEqual({ anchors: CALL_IDS, committed: CALL_IDS });
      await fixture.runtime.executeTurn("continue after stop");
      const live = pairedResults(fixture.requests[1]!);
      expect(live[0]).toMatchObject({ content: IMAGE_CONTENT, isError: false });
      expect(live.slice(1).map((result) => [result.isError, result.content])).toEqual([
        [true, USER_STOPPED_TOOL_RESULT],
        [true, USER_STOPPED_TOOL_RESULT],
      ]);
      // 只换模型文字；工具卡片仍显示各工具自己的取消原因。
      const cancelledErrors = (await fixture.store.messages())
        .flatMap((message) => message.parts)
        .flatMap((part) =>
          part.type === "tool" && part.callID !== CALL_IDS[0] && part.state.status === "error"
            ? [part.state.error]
            : [],
        );
      expect(cancelledErrors).toHaveLength(2);
      expect(cancelledErrors).not.toContain(USER_STOPPED_TOOL_RESULT);
      // 工具执行中停止：tool result 之后是工具阶段的中断标记，紧接下一条输入。
      // 默认测试模型不合并相邻 user 内容，标记不补换行。
      expect(userTextsAfterResults(fixture.requests[1]!)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
      const coldRequest = await fixture.coldResume();
      const cold = pairedResults(coldRequest);
      expect(cold[0]).toMatchObject({ content: IMAGE_CONTENT, isError: false });
      expect(cold.slice(1).map((result) => [result.isError, result.content])).toEqual([
        [true, USER_STOPPED_TOOL_RESULT],
        [true, USER_STOPPED_TOOL_RESULT],
      ]);
      expect(userTextsAfterResults(coldRequest).slice(0, 2)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
      for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort(new Error("test cleanup"));
      await turn.catch(() => undefined);
    }
  });

  it("returns a guide queued during a stopped tool batch to the queue", async () => {
    const fixture = createFixture({ blockSiblings: true });
    const controller = new AbortController();
    const turn = fixture.runtime.executeTurn("run tools", undefined, {
      abortSignal: controller.signal,
    });
    const rejection = expect(turn).rejects.toMatchObject({ type: "turn_cancelled" });
    try {
      await fixture.readyToStop();
      const guide = await fixture.runtime.steerTurn({
        delivery: "guide",
        input: "guide while tools run",
        intent: {
          sourceCommandId: "command-guide-tool-stop",
          queueItemId: "queue-guide-tool-stop",
          clientId: "desktop",
          kind: "sendText",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: "guide",
          admittedDelivery: "guide",
        },
      });
      expect(guide.kind).toBe("queued");
      controller.abort(new Error("user stop"));
      await rejection;
      // 停止后不再消费挂起的 guide：它退回队列，不进入已停止的轮次。
      const projection = await fixture.runtime.getProjection();
      expect(projection.pendingSteerInputs.map((input) => input.intent)).toEqual([
        expect.objectContaining({
          queueItemId: "queue-guide-tool-stop",
          admittedDelivery: "queue",
          fallbackReasonCode: "guide.turnInterrupted",
        }),
      ]);
      await fixture.runtime.executeTurn("continue after stop");
      expect(userTextsAfterResults(fixture.requests[1]!)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
    } finally {
      controller.abort(new Error("test cleanup"));
      await turn.catch(() => undefined);
    }
  });
});
