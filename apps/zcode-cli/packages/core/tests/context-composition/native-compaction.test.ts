import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  getCurrentModelInvocationContext,
  modelMessageContentToText,
  SessionEventType,
  type Model,
  type ModelRequest,
} from "@zcode/contracts";
import type { RequestCompactionPolicy } from "@zcode/shared/zcode-protocol-v4";
import type { AgentRuntimeInternal } from "../../src/runtime/internal.js";
import { createTurnCancelledError } from "../../src/runtime/helpers/turn-errors.js";
import { restoreRequestCompactionHistory } from "../../src/runtime/context-composition/state.js";
import { createTestAgentRuntime } from "../test-agent-runtime.js";
import { createTestSessionEventStore } from "../test-event-store.js";
import { createTestModelFactory } from "../test-runtime-model.js";
import { createRecordingMessageStore } from "../runtime-output-token-continuation-test-helpers.js";

const MAIN_PROVIDER = "provider-a";
const MAIN_MODEL = "main-a";
const COMPACT_PROVIDER = "provider-b";
const COMPACT_MODEL = "summary-b";
const SUMMARY_MARKER = "create a detailed summary";

const policy: RequestCompactionPolicy = {
  client: "zcode",
  protocol: "responses",
  providerId: MAIN_PROVIDER,
  modelId: MAIN_MODEL,
  compactProviderId: COMPACT_PROVIDER,
  compactModelId: COMPACT_MODEL,
  threshold: 2,
  limit: 100,
};

interface RequestObservation {
  providerId: string;
  modelId: string;
  compact: boolean;
  maxOutputTokens?: number;
}

function fixture(
  options: {
    protocol?: "openai-responses" | "openai-chat-completions" | "anthropic-messages";
    compactProtocol?: "openai-responses" | "openai-chat-completions" | "anthropic-messages";
    failCompact?: boolean;
    extraMainAttempts?: number;
    toolContinuation?: boolean;
  } = {},
) {
  const sessionId = createSessionId("native-compaction");
  const eventStore = createTestSessionEventStore();
  const baseStore = createRecordingMessageStore();
  let revert: unknown;
  const store = {
    ...baseStore,
    async setRevert(input: { sessionID: string; revert: unknown }) {
      revert = input.revert;
    },
    async getSession(sessionID: string) {
      const session = await baseStore.getSession(sessionID);
      return session ? { ...session, revert } : session;
    },
  };
  const requests: RequestObservation[] = [];
  const mainRequests: ModelRequest[] = [];
  let mainStatusRequests = 0;
  const baseFactory = createTestModelFactory({
    maxOutputTokens: (input) => (input.selection.modelId === COMPACT_MODEL ? 1_234 : 32_000),
    async generateText(request, observation) {
      const compact = requestText(request).includes(SUMMARY_MARKER);
      requests.push({
        providerId: observation.model.providerId,
        modelId: observation.model.modelId,
        compact,
        maxOutputTokens: request.options?.maxOutputTokens,
      });
      if (compact && options.failCompact) throw new Error("summary provider failed");
      if (!compact) mainRequests.push(request);
      if (
        !compact &&
        options.toolContinuation &&
        requests.filter((item) => !item.compact).length === 1
      ) {
        return {
          finishReason: "stop",
          text: "",
          toolCalls: [{ id: "todo-continuation", name: "TodoWrite", input: { todos: [] } }],
          usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
        };
      }
      return {
        finishReason: "stop",
        text: compact ? "<summary>durable compact summary</summary>" : "main response",
        usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
      };
    },
  });

  const wrapModel = (model: Model): Model => {
    const publishStarted = async (): Promise<void> => {
      const context = getCurrentModelInvocationContext();
      const trace = context?.traceContext;
      const isMain = model.modelId === MAIN_MODEL;
      const extraAttempts =
        isMain && mainStatusRequests++ === 0 ? (options.extraMainAttempts ?? 0) : 0;
      for (let attempt = 1; attempt <= 1 + extraAttempts; attempt += 1) {
        await context?.statusSink?.publish({
          type: "model_request_started",
          timestamp: new Date().toISOString(),
          traceId: trace!.traceId,
          sessionId: trace?.sessionId,
          turnId: trace?.turnId,
          requestId: crypto.randomUUID(),
          providerId: model.providerId,
          modelId: model.modelId,
          transport: "http",
          attempt,
          maxAttempts: 1 + extraAttempts,
          querySource:
            typeof trace?.attributes?.querySource === "string"
              ? trace.attributes.querySource
              : undefined,
        });
      }
    };
    return Object.freeze({
      ...model,
      requestCapabilities: {
        protocol:
          model.modelId === COMPACT_MODEL
            ? (options.compactProtocol ?? options.protocol ?? "openai-responses")
            : (options.protocol ?? "openai-responses"),
      },
      async generateText(request) {
        await publishStarted();
        return model.generateText(request);
      },
      async *streamText(request) {
        await publishStarted();
        yield* model.streamText(request);
      },
      bind(nextOptions) {
        return wrapModel(model.bind(nextOptions));
      },
    });
  };

  const runtime = createTestAgentRuntime(
    sessionId,
    {
      modelSelection: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL },
      compact: { enabled: false },
      titleGeneration: { enabled: false },
    },
    {
      eventStore,
      sessionStore: store as never,
      modelFactory: (input) => wrapModel(baseFactory(input)),
    },
  );
  return {
    runtime,
    internal: runtime as unknown as AgentRuntimeInternal,
    requests,
    mainRequests,
    eventStore,
    store,
  };
}

function requestText(request: ModelRequest): string {
  return request.messages.map((message) => modelMessageContentToText(message.content)).join("\n");
}

describe("native request compaction guard", () => {
  it.each([
    { policyProtocol: "responses", adapterProtocol: "openai-responses" },
    { policyProtocol: "chat-completions", adapterProtocol: "openai-chat-completions" },
  ] as const)(
    "compacts twice at a low threshold with $policyProtocol and reports the actual adapter",
    async ({ policyProtocol, adapterProtocol }) => {
      const f = fixture({ protocol: adapterProtocol });
      f.runtime.setRequestCompactionPolicy({ ...policy, protocol: policyProtocol });
      const originalSelection = f.runtime.getSessionModelSelection();

      await f.runtime.executeTurn("first");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
        phase: "ready",
        count: 1,
        protocol: adapterProtocol,
        target: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL },
        compactTarget: { providerId: COMPACT_PROVIDER, modelId: COMPACT_MODEL },
      });
      await f.runtime.executeTurn("second");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
        phase: "ready",
        count: 2,
        protocol: adapterProtocol,
      });

      await f.runtime.executeTurn("third");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
        phase: "ready",
        count: 1,
        protocol: adapterProtocol,
      });
      await f.runtime.executeTurn("fourth");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "ready", count: 2 });

      await f.runtime.executeTurn("fifth");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "ready", count: 1 });
      expect(f.requests.filter((request) => request.compact)).toHaveLength(2);
      expect(
        f.requests
          .filter((request) => request.compact)
          .every(
            (request) =>
              request.providerId === COMPACT_PROVIDER && request.modelId === COMPACT_MODEL,
          ),
      ).toBe(true);
      expect(
        f.requests
          .filter((request) => !request.compact)
          .every(
            (request) => request.providerId === MAIN_PROVIDER && request.modelId === MAIN_MODEL,
          ),
      ).toBe(true);
      // 摘要预算来自 B 的 optionSpecs，不是主模型 A 的 32K。
      expect(
        f.requests.filter((request) => request.compact).map((request) => request.maxOutputTokens),
      ).toEqual([1_234, 1_234]);
      expect(f.runtime.getSessionModelSelection()).toEqual(originalSelection);
    },
  );

  it("counts observable retry attempts and tool continuations on the main chain", async () => {
    const retries = fixture({ extraMainAttempts: 1 });
    retries.runtime.setRequestCompactionPolicy(policy);
    await retries.runtime.executeTurn("first with retry");
    expect(retries.runtime.getRequestCompactionStatus()).toMatchObject({ count: 2 });
    await retries.runtime.executeTurn("second");
    expect(retries.requests.filter((request) => request.compact)).toHaveLength(1);
    expect(retries.runtime.getRequestCompactionStatus()).toMatchObject({ count: 1 });

    const continuation = fixture({ toolContinuation: true });
    continuation.runtime.setRequestCompactionPolicy(policy);
    await continuation.runtime.executeTurn("first with tool continuation");
    expect(continuation.requests.filter((request) => !request.compact)).toHaveLength(2);
    expect(continuation.runtime.getRequestCompactionStatus()).toMatchObject({ count: 2 });
    await continuation.runtime.executeTurn("second");
    expect(continuation.requests.filter((request) => request.compact)).toHaveLength(1);
  });

  it("keeps counters isolated across model switches and policy updates", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first on A");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 1 });

    f.runtime.setRequestCompactionPolicy({ ...policy, threshold: 3, compactModelId: "summary-c" });
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 1, threshold: 3 });
    f.runtime.setSessionModelSelection({ providerId: MAIN_PROVIDER, modelId: "other-main" });
    await f.runtime.executeTurn("other model");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
      phase: "unmatched",
      count: 1,
      reason: "effective model does not match policy: expected main-a, got other-main",
    });

    f.runtime.setSessionModelSelection({ providerId: MAIN_PROVIDER, modelId: MAIN_MODEL });
    await f.runtime.executeTurn("back on A");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 2 });
    expect(f.requests.some((request) => request.compact)).toBe(false);
    await f.runtime.executeTurn("threshold reached on A");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 3 });
    expect(f.requests.some((request) => request.compact)).toBe(false);
    await f.runtime.executeTurn("next request after threshold");
    expect(f.requests.filter((request) => request.compact)).toHaveLength(1);
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 1 });
  });

  it("restores per-target attempt counters from persisted events and compact boundary", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    await f.runtime.executeTurn("third");

    const resumed = createTestAgentRuntime(
      f.runtime.sessionId,
      {
        modelSelection: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL },
        compact: { enabled: false },
        titleGeneration: { enabled: false },
      },
      {
        eventStore: f.eventStore,
        sessionStore: f.store as never,
        modelFactory: createTestModelFactory({}),
      },
    );
    await resumed.resumeFromStore();
    resumed.setRequestCompactionPolicy(policy);
    expect(resumed.getRequestCompactionStatus()).toMatchObject({
      count: 1,
      threshold: 2,
      target: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL },
    });
    // CompactBoundary event 丢失时，active transcript 的已提交 summary 仍是权威 reset 边界。
    restoreRequestCompactionHistory(
      resumed as unknown as AgentRuntimeInternal,
      (await f.eventStore.getEvents(f.runtime.sessionId)).filter(
        (event) => event.type !== SessionEventType.CompactBoundary,
      ),
      await f.store.messages(),
    );
    expect(resumed.getRequestCompactionStatus()).toMatchObject({ count: 1 });
  });

  it("excludes discarded rewind branches when restoring attempt counters", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first active turn");
    await f.runtime.executeTurn("second discarded turn");
    const restored = createTestAgentRuntime(
      f.runtime.sessionId,
      { modelSelection: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL } },
      { eventStore: createTestSessionEventStore(), modelFactory: createTestModelFactory({}) },
    );
    restoreRequestCompactionHistory(
      restored as unknown as AgentRuntimeInternal,
      await f.eventStore.getEvents(f.runtime.sessionId),
      (await f.store.messages()).slice(0, 2),
    );
    restored.setRequestCompactionPolicy(policy);
    expect(restored.getRequestCompactionStatus()).toMatchObject({ count: 1 });
  });

  it("rebuilds the live counter immediately after a real conversation rewind", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first active turn");
    await f.runtime.executeTurn("second discarded turn");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 2 });
    const target = f.store.savedMessages.findLast((message) => message.role === "user");
    expect(target).toBeDefined();

    const result = await f.runtime.rewindConversationToMessage({
      events: [],
      targetMessageId: target!.id,
      traceContext: f.internal.rootTraceContext,
    });

    expect(result.strategy).toBe("active_chain");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ count: 1 });
  });

  it.each(["skipped", "failed"] as const)(
    "blocks instead of continuing when native compact is %s",
    async (outcome) => {
      const f = fixture({ failCompact: outcome === "failed" });
      f.runtime.setRequestCompactionPolicy(policy);
      await f.runtime.executeTurn("first");
      await f.runtime.executeTurn("second");
      const requestCount = f.requests.length;
      if (outcome === "skipped") {
        vi.spyOn(f.internal, "compactActiveConversation").mockResolvedValue({
          outcome: "skipped",
          displayText: "skipped",
          entries: [],
          tokenCount: 0,
        });
      }

      await expect(f.runtime.executeTurn("third")).rejects.toThrow("Native compaction blocked");
      expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "blocked", count: 2 });
      expect(f.requests.slice(requestCount).every((request) => request.compact)).toBe(true);
      expect(f.requests.slice(requestCount).length).toBeGreaterThanOrEqual(
        outcome === "failed" ? 1 : 0,
      );
    },
  );

  it("does not reset or continue when the compact summary commit fails", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    vi.spyOn(f.internal, "persistCompactSummary").mockRejectedValue(new Error("disk full"));
    await expect(f.runtime.executeTurn("third")).rejects.toThrow("Native compaction blocked");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "blocked", count: 2 });
    expect(f.requests.filter((request) => !request.compact)).toHaveLength(2);
  });

  it("installs committed entries and continues when post-commit boundary events fail", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    const append = f.internal.appendEvent.bind(f.internal);
    vi.spyOn(f.internal, "appendEvent").mockImplementation(async (event, traceContext) => {
      if (event.type === SessionEventType.CompactBoundary) throw new Error("event sink failed");
      return append(event, traceContext);
    });
    await f.runtime.executeTurn("third");
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "ready", count: 1 });
    expect(f.requests.filter((request) => request.compact)).toHaveLength(1);
    expect(requestText(f.mainRequests.at(-1)!)).toContain("durable compact summary");
  });

  it("does not reset the counter when native compact is cancelled", async () => {
    const f = fixture();
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    vi.spyOn(f.internal, "compactActiveConversation").mockRejectedValue(
      createTurnCancelledError("stop requested"),
    );
    await expect(f.runtime.executeTurn("third")).rejects.toMatchObject({
      type: "turn_cancelled",
    });
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({ phase: "ready", count: 2 });
  });

  it("reports the actual protocol and a specific reason when the main adapter mismatches", async () => {
    const f = fixture({ protocol: "openai-chat-completions" });
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    await f.runtime.executeTurn("third");
    expect(f.requests.some((request) => request.compact)).toBe(false);
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
      phase: "unmatched",
      count: 3,
      protocol: "openai-chat-completions",
      reason:
        "effective provider protocol does not match policy: expected openai-responses, " +
        "got openai-chat-completions",
      target: { providerId: MAIN_PROVIDER, modelId: MAIN_MODEL },
      compactTarget: { providerId: COMPACT_PROVIDER, modelId: COMPACT_MODEL },
    });
  });

  it("blocks when the compact model resolves to a different adapter than the policy", async () => {
    const f = fixture({ compactProtocol: "openai-chat-completions" });
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    const mainRequestCount = f.requests.filter((request) => !request.compact).length;

    await expect(f.runtime.executeTurn("third")).rejects.toThrow(
      "did not resolve to the exact openai-responses adapter target",
    );
    expect(f.requests.filter((request) => !request.compact)).toHaveLength(mainRequestCount);
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
      phase: "blocked",
      count: 2,
      protocol: "openai-responses",
      compactTarget: { providerId: COMPACT_PROVIDER, modelId: COMPACT_MODEL },
    });
    expect(f.runtime.getRequestCompactionStatus().reason).toContain("got openai-chat-completions");
  });

  it("does not compact when the effective provider protocol is unsupported", async () => {
    const f = fixture({ protocol: "anthropic-messages" });
    f.runtime.setRequestCompactionPolicy(policy);
    await f.runtime.executeTurn("first");
    await f.runtime.executeTurn("second");
    await f.runtime.executeTurn("third");
    expect(f.requests.some((request) => request.compact)).toBe(false);
    expect(f.runtime.getRequestCompactionStatus()).toMatchObject({
      phase: "unmatched",
      count: 3,
      reason:
        "effective provider protocol does not match policy: expected openai-responses, got unknown",
    });
    expect(f.runtime.getRequestCompactionStatus().protocol).toBeUndefined();
  });
});
