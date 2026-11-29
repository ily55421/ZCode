import { createChildTraceContext, type LogContext } from "@zcode/contracts";
import {
  CoreErrorType,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  isCoreError,
  traceContextToLogContext,
} from "../deps.js";
import type {
  MessageId,
  Model,
  ModelUsage,
  SessionEvent,
  SessionEventSink,
  ToolCallId,
  TraceContext,
  TurnId,
  UsageStorePort,
} from "@zcode/contracts";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isModelContextExceededError } from "../helpers/index.js";

// executor 终态经过 appendEvent，但不都进入模型循环局部 events 数组。
// 这里只保留已接受事件的去重投影，在回合结算时释放，避免漏记或重复计数。
const acceptedTurnToolEvents = new WeakMap<
  AgentRuntimeInternal,
  Map<string, { scheduled: Set<string>; errors: Set<string> }>
>();

type ModelUsageQuerySource =
  | "main_turn"
  | "compact"
  | "session_title"
  | "goal_completion_verification"
  | string;

interface RecordModelUsageInput {
  assistantMessageId?: MessageId;
  attemptIndex?: number;
  error?: unknown;
  events: readonly SessionEvent[];
  model: Model;
  networkEventStartIndex: number;
  parentUserMessageId?: MessageId;
  querySource: ModelUsageQuerySource;
  result?: RuntimeModelTextResult;
  startedAt: number;
  status: "completed" | "error" | "cancelled";
  toolCallCount?: number;
  traceContext: TraceContext;
}

interface RecordTurnUsageInput {
  completedAt: number;
  error?: unknown;
  events: readonly SessionEvent[];
  startedAt: number;
  status: "completed" | "error" | "cancelled";
  traceContext: TraceContext;
  turnId: TurnId;
  userMessageId?: MessageId;
}

export async function recordModelUsageFact(
  runtime: AgentRuntimeInternal,
  input: RecordModelUsageInput,
): Promise<void> {
  const usageStore = usageStoreFor(runtime);
  if (!usageStore) return;

  const completedAt = Date.now();
  const networkEvents = modelNetworkEvents(input.events.slice(input.networkEventStartIndex));
  const retryCount = networkEvents.filter((event) => event.type === "model_retry_scheduled").length;
  const failedNetworkEvent = networkEvents.findLast(
    (event) => event.type === "model_request_failed",
  );
  const usage = input.result?.usage ?? failedNetworkEvent?.usage;
  const firstTokenAt = firstModelTokenAt(input.events, input.networkEventStartIndex);
  const durationMs = completedAt - input.startedAt;
  const errorInfo = errorInfoFor(input.error, failedNetworkEvent);
  const contextExceeded =
    isModelContextExceededError(input.error) || failedNetworkEvent?.reason === "context_exceeded";

  try {
    await usageStore.recordModelUsage({
      id: modelUsageId(input),
      logicalRequestId:
        input.assistantMessageId ??
        input.traceContext.spanId ??
        `${input.querySource}:${input.startedAt}`,
      attemptIndex: input.attemptIndex,
      sessionID: runtime.sessionId,
      turnID: input.traceContext.turnId,
      traceID: input.traceContext.traceId,
      spanID: input.traceContext.spanId,
      assistantMessageID: input.assistantMessageId,
      parentUserMessageID: input.parentUserMessageId,
      querySource: input.querySource,
      providerId: input.model.providerId,
      modelId: input.model.modelId,
      reasoningLevel: input.model.options.reasoningLevel,
      agent: runtime.config.agentName ?? "zcode-agent",
      mode: runtime.config.mode ?? "build",
      taskType: runtime.config.taskType ?? "interactive",
      status: input.status,
      startedAt: input.startedAt,
      firstTokenAt,
      completedAt,
      durationMs,
      timeToFirstTokenMs: firstTokenAt === undefined ? undefined : firstTokenAt - input.startedAt,
      finishReason: input.result?.finishReason,
      toolCallCount: input.toolCallCount ?? 0,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      reasoningTokens: usage?.reasoningTokens,
      cacheCreationInputTokens: usage?.cacheWriteTokens,
      cacheReadInputTokens: usage?.cacheReadTokens,
      providerTotalTokens: usage?.totalTokens,
      retryCount,
      retryable: errorInfo.retryable ?? retryCount > 0,
      cancelledByUser: input.status === "cancelled",
      contextExceeded,
      errorType: errorInfo.type,
      errorCode: errorInfo.code,
      errorMessage: errorInfo.message,
      rawUsage: usage,
      providerMetadata: input.result?.providerMetadata,
    });
  } catch (error) {
    runtime.logger?.warn("Usage model fact write failed", {
      ...traceContextToLogContext(input.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "usage.model.write.failed",
      module: "core.runtime",
      status: "failed",
    });
  }
}

export async function recordTurnUsageFact(
  runtime: AgentRuntimeInternal,
  input: RecordTurnUsageInput,
): Promise<void> {
  const usageStore = usageStoreFor(runtime);
  if (!usageStore) return;

  const usage = createModelUsageSummaryFromEvents(input.events);
  const modelRequests = input.events.filter(
    (event) => event.type === SessionEventType.ModelRequest,
  );
  const firstModelStartAt = modelRequests[0]?.timestamp.getTime();
  const firstTokenAt = firstModelTokenAt(input.events, 0);
  const acceptedByTurn = acceptedTurnToolEvents.get(runtime);
  const accepted = acceptedByTurn?.get(input.turnId);
  acceptedByTurn?.delete(input.turnId);
  if (acceptedByTurn?.size === 0) acceptedTurnToolEvents.delete(runtime);
  const toolScheduledIds = new Set<string>(accepted?.scheduled);
  const toolErrorIds = new Set<string>(accepted?.errors);
  for (const event of input.events) {
    if (event.type === SessionEventType.ToolCallScheduled) {
      const payload = event.payload as { toolCallId?: string };
      if (payload.toolCallId) toolScheduledIds.add(payload.toolCallId);
    }
    if (event.type === SessionEventType.ToolCallError) {
      const payload = event.payload as { toolCallId?: string };
      if (payload.toolCallId) toolErrorIds.add(payload.toolCallId);
    }
  }

  const errorInfo = errorInfoFor(input.error, undefined);
  const contextExceeded = isModelContextExceededError(input.error);

  try {
    await usageStore.upsertTurnUsage({
      sessionID: runtime.sessionId,
      turnID: input.turnId,
      traceID: input.traceContext.traceId,
      userMessageID: input.userMessageId,
      status: input.status,
      startedAt: input.startedAt,
      firstModelStartAt,
      firstTokenAt,
      completedAt: input.completedAt,
      durationMs: input.completedAt - input.startedAt,
      timeToFirstTokenMs: firstTokenAt === undefined ? undefined : firstTokenAt - input.startedAt,
      modelRequestCount: modelRequests.length,
      modelRetryCount: modelNetworkEvents(input.events).filter(
        (event) => event.type === "model_retry_scheduled",
      ).length,
      toolCallCount: toolScheduledIds.size,
      toolErrorCount: toolErrorIds.size,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      reasoningTokens: usage?.reasoningTokens,
      cacheCreationInputTokens: usage?.cacheWriteTokens,
      cacheReadInputTokens: usage?.cacheReadTokens,
      computedTotalTokens: usage?.totalTokens,
      retryable: errorInfo.retryable,
      cancelledByUser: input.status === "cancelled",
      contextExceeded,
      errorType: errorInfo.type,
      errorCode: errorInfo.code,
    });
  } catch (error) {
    runtime.logger?.warn("Usage turn fact write failed", {
      ...traceContextToLogContext(input.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "usage.turn.write.failed",
      module: "core.runtime",
      status: "failed",
    });
  }
}

export async function recordToolUsageFromEvent(
  runtime: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  const usageStore = usageStoreFor(runtime);
  if (!usageStore) return;

  const payload = event.payload as Record<string, unknown>;
  const toolCallId = stringValue(payload.toolCallId);
  if (!toolCallId) return;

  const turnId = event.turnId ?? traceContext.turnId;
  if (
    turnId &&
    (event.type === SessionEventType.ToolCallScheduled ||
      event.type === SessionEventType.ToolCallError)
  ) {
    let byTurn = acceptedTurnToolEvents.get(runtime);
    if (!byTurn) {
      byTurn = new Map();
      acceptedTurnToolEvents.set(runtime, byTurn);
    }
    let accepted = byTurn.get(turnId);
    if (!accepted) {
      accepted = { scheduled: new Set(), errors: new Set() };
      byTurn.set(turnId, accepted);
    }
    if (event.type === SessionEventType.ToolCallScheduled) accepted.scheduled.add(toolCallId);
    else accepted.errors.add(toolCallId);
  }

  const toolName = stringValue(payload.toolName) ?? "unknown";
  const metadata = runtime.registry.get(toolName)?.metadata;
  const startedAt = event.timestamp.getTime();
  const base = {
    id: toolUsageId(runtime.sessionId, toolCallId),
    sessionID: runtime.sessionId,
    turnID: event.turnId ?? traceContext.turnId,
    traceID: event.traceId ?? traceContext.traceId,
    toolCallID: toolCallId as ToolCallId,
    toolName,
    sideEffectScope: metadata?.sideEffectScope,
    readOnly: metadata?.readOnly,
    destructive: metadata?.destructive,
    startedAt,
  };

  try {
    if (event.type === SessionEventType.ToolCallScheduled) {
      await usageStore.upsertToolUsage({
        ...base,
        // scheduled 尚不能证明是否需要审批；未知保留为空，由权限事件写入事实。
        status: "running",
      });
      return;
    }
    if (event.type === SessionEventType.PermissionRequested) {
      await usageStore.upsertToolUsage({
        ...base,
        status: "running",
        approvalStatus: "requested",
      });
      return;
    }
    if (event.type === SessionEventType.PermissionResolved) {
      const decision = stringValue(payload.decision);
      await usageStore.upsertToolUsage({
        ...base,
        status: "running",
        approvalStatus: decision === "deny" ? "denied" : "allowed",
      });
      return;
    }
    if (event.type === SessionEventType.PermissionDenied) {
      await usageStore.upsertToolUsage({
        ...base,
        status: "error",
        approvalStatus: "denied",
      });
      return;
    }
    if (event.type === SessionEventType.ToolCallStarted) {
      const payloadStartedAt =
        payload.startedAt instanceof Date ? payload.startedAt.getTime() : startedAt;
      await usageStore.upsertToolUsage({
        ...base,
        startedAt: payloadStartedAt,
        status: "running",
      });
      return;
    }
    if (event.type === SessionEventType.ToolCallProgress) {
      const outputBytes = numberValue(payload.outputBytes);
      const stdoutBytes = numberValue(payload.stdoutBytes);
      const stderrBytes = numberValue(payload.stderrBytes);
      await usageStore.upsertToolUsage({
        ...base,
        status: "running",
        firstOutputAt:
          outputBytes > 0 || stdoutBytes > 0 || stderrBytes > 0
            ? event.timestamp.getTime()
            : undefined,
        outputBytes,
        stdoutBytes,
        stderrBytes,
      });
      return;
    }
    if (event.type === SessionEventType.ToolCallResult) {
      const result = payload.result as Record<string, unknown> | undefined;
      const performance = result?.perf as Record<string, unknown> | undefined;
      const detail = performance?.detail as Record<string, unknown> | undefined;
      const command =
        detail?.kind === "command"
          ? (detail.command as Record<string, unknown> | undefined)
          : undefined;
      await usageStore.upsertToolUsage({
        ...base,
        status: "completed",
        completedAt: event.timestamp.getTime(),
        durationMs: numberValue(payload.duration),
        exitCode: numberValue(command?.exitCode),
        outputBytes: numberValue(result?.returnedBytes ?? result?.originalBytes),
        truncated: result?.truncated === true,
      });
      return;
    }
    if (event.type === SessionEventType.ToolCallError) {
      const error = payload.error as Record<string, unknown> | undefined;
      const errorType = stringValue(error?.type) ?? CoreErrorType.ToolExecutionFailed;
      await usageStore.upsertToolUsage({
        ...base,
        status: errorType.includes("cancel") ? "cancelled" : "error",
        completedAt: event.timestamp.getTime(),
        cancelledByUser: errorType.includes("cancel"),
        errorType,
        errorCode: stringValue(error?.code),
        errorMessage: stringValue(error?.message),
      });
    }
  } catch (error) {
    runtime.logger?.warn("Usage tool fact write failed", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "usage.tool.write.failed",
      module: "core.runtime",
      status: "failed",
      toolCallId,
    });
  }
}

function usageStoreFor(runtime: AgentRuntimeInternal): UsageStorePort | undefined {
  const candidate = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return candidate?.recordModelUsage && candidate.upsertTurnUsage && candidate.upsertToolUsage
    ? (candidate as UsageStorePort)
    : undefined;
}

function modelUsageId(input: RecordModelUsageInput): string {
  const logicalId =
    input.assistantMessageId ??
    input.traceContext.spanId ??
    `${input.querySource}_${input.startedAt}`;
  return `usage_model_${input.querySource}_${logicalId}_${input.attemptIndex ?? 0}`;
}

function toolUsageId(sessionId: string, toolCallId: string): string {
  return `usage_tool_${sessionId}_${toolCallId}`;
}

function modelNetworkEvents(events: readonly SessionEvent[]) {
  return events
    .filter((event) => event.type === SessionEventType.ModelNetworkStatus)
    .map((event) => event.payload)
    .filter(
      (
        payload,
      ): payload is {
        type: string;
        reason?: string;
        retryable?: boolean;
        message?: string;
        usage?: ModelUsage;
      } => Boolean(payload && typeof payload === "object" && "type" in payload),
    );
}

function firstModelTokenAt(
  events: readonly SessionEvent[],
  startIndex: number,
): number | undefined {
  for (const event of events.slice(startIndex)) {
    if (event.type !== SessionEventType.ModelStreaming) continue;
    const payload = event.payload as { delta?: string; kind?: string };
    if (
      (payload.kind === "text_delta" || payload.kind === "reasoning_delta") &&
      payload.delta &&
      payload.delta.length > 0
    ) {
      return event.timestamp.getTime();
    }
  }
  return undefined;
}

function errorInfoFor(
  error: unknown,
  failedNetworkEvent: { reason?: string; retryable?: boolean; message?: string } | undefined,
): { code?: string; message?: string; retryable?: boolean; type?: string } {
  if (isCoreError(error)) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      type: error.type,
    };
  }
  if (error instanceof Error) {
    return {
      message: error.message,
      retryable: failedNetworkEvent?.retryable,
      type: failedNetworkEvent?.reason ?? error.name,
    };
  }
  if (failedNetworkEvent) {
    return {
      message: failedNetworkEvent.message,
      retryable: failedNetworkEvent.retryable,
      type: failedNetworkEvent.reason,
    };
  }
  return {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export const SUMMARY_SESSION_EVENT_TYPES = new Set<SessionEventType>([
  SessionEventType.ModelStreaming,
  SessionEventType.ModelNetworkStatus,
  SessionEventType.StreamingToolLedgerUpdated,
  SessionEventType.ToolCallProgress,
]);

export type RuntimePipelineStage =
  | "model.tool_input"
  | "model.tool_call_drain"
  | "streaming.drain"
  | "streaming.abandon"
  | "settlement.usage"
  | "settlement.media"
  | "settlement.part"
  | "settlement.checkpoint"
  | "settlement.anchor"
  | "settlement.ledger"
  | "settlement.follow_up"
  | "settlement.attachments"
  | "continuation.tail"
  | "continuation.warnings"
  | "continuation.step_finish"
  | "continuation.guide_drain"
  | "preparation.mcp"
  | "preparation.attachments"
  | "preparation.microcompact"
  | "preparation.autocompact"
  | "preparation.compaction_guard"
  | "preparation.announcements"
  | "preparation.prompt_snapshot";

export function logPipelineDiagnostic(
  runtime: AgentRuntimeInternal,
  message: string,
  context: LogContext,
  level: "info" | "warn" | "debug" = "info",
): void {
  try {
    runtime.logger?.[level](message, context);
  } catch {
    // 原因：诊断写入失败不能改变事件发布和恢复语义。
  }
}

export function beginRuntimeStage(
  runtime: AgentRuntimeInternal,
  trace: TraceContext,
  stage: RuntimePipelineStage,
  facts: LogContext = {},
): (outcome?: "completed" | "error" | "cancelled" | "skipped", finalFacts?: LogContext) => void {
  const context = createChildTraceContext(trace);
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let finished = false;
  const write = (event: string, fields: LogContext) => {
    try {
      runtime.logger?.info("Runtime pipeline stage", {
        ...traceContextToLogContext(context),
        ...facts,
        ...fields,
        event,
        module: "core.runtime",
        pipelineSchemaVersion: 1,
        stage,
        startedAt,
      });
    } catch {
      // 原因：自定义 logger 也可能抛错，诊断不能改变执行与恢复的顺序。
    }
  };
  write("runtime.pipeline.stage.started", { status: "started" });
  return (outcome = "completed", finalFacts = {}) => {
    if (finished) return;
    finished = true;
    write("runtime.pipeline.stage.finished", {
      ...finalFacts,
      endedAt: new Date().toISOString(),
      durationMs: Math.max(0, performance.now() - started),
      outcome,
      status: outcome === "error" ? "failed" : outcome === "skipped" ? "completed" : outcome,
    });
  };
}

export async function observeRuntimeStage<T>(
  runtime: AgentRuntimeInternal,
  trace: TraceContext,
  stage: RuntimePipelineStage,
  action: () => T | Promise<T>,
  facts: LogContext = {},
  signal?: AbortSignal,
): Promise<T> {
  const finish = beginRuntimeStage(runtime, trace, stage, facts);
  try {
    const result = await action();
    finish(signal?.aborted ? "cancelled" : "completed");
    return result;
  } catch (error) {
    finish(signal?.aborted ? "cancelled" : "error");
    throw error;
  }
}

interface SinkPipelineTotal {
  traceContext: TraceContext;
  sinkIndex: number;
  count: number;
  failed: number;
  durationMs: number;
  maxDurationMs: number;
  firstSessionEventSequenceNumber: number;
  lastSessionEventSequenceNumber: number;
}

const sinkPipelineTotals = new WeakMap<AgentRuntimeInternal, Map<string, SinkPipelineTotal>>();
const sinkPipelineIds = new WeakMap<
  AgentRuntimeInternal,
  { nextId: number; ids: WeakMap<SessionEventSink, number> }
>();

export async function notifyEventSinks(
  this: AgentRuntimeInternal,
  event: SessionEvent,
  traceContext: TraceContext,
): Promise<void> {
  let totals = sinkPipelineTotals.get(this);
  if (!totals) {
    totals = new Map();
    sinkPipelineTotals.set(this, totals);
  }
  let identities = sinkPipelineIds.get(this);
  if (!identities) {
    identities = { nextId: 0, ids: new WeakMap() };
    sinkPipelineIds.set(this, identities);
  }
  for (const sink of this.eventSinks) {
    const started = performance.now();
    // 原因：订阅移除会改变 Set 的遍历位置，稳定弱引用编号避免把不同 sink 的统计合并。
    let index = identities.ids.get(sink);
    if (index === undefined) {
      index = identities.nextId++;
      identities.ids.set(sink, index);
    }
    const key = [
      event.sessionId,
      traceContext.turnId,
      traceContext.logicalCallId,
      traceContext.requestId,
      traceContext.spanId,
      index,
    ].join(":");
    let failed = false;
    try {
      await sink.onSessionEvent(event);
    } catch (error) {
      failed = true;
      logPipelineDiagnostic(
        this,
        "Session event sink failed",
        {
          ...traceContextToLogContext(traceContext),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "session_event_sink.failed",
          module: "core.runtime",
          sessionEventType: event.type,
          status: "failed",
        },
        "warn",
      );
    } finally {
      const duration = Math.max(0, performance.now() - started);
      // 原因：await 期间另一事件可能刷新汇总，完成后再合并可避免更新已摘除的统计对象。
      const total = totals.get(key) ?? {
        traceContext: { ...traceContext },
        sinkIndex: index,
        count: 0,
        failed: 0,
        durationMs: 0,
        maxDurationMs: 0,
        firstSessionEventSequenceNumber: event.sequenceNumber,
        lastSessionEventSequenceNumber: event.sequenceNumber,
      };
      total.count++;
      total.failed += Number(failed);
      total.firstSessionEventSequenceNumber = Math.min(
        total.firstSessionEventSequenceNumber,
        event.sequenceNumber,
      );
      total.lastSessionEventSequenceNumber = Math.max(
        total.lastSessionEventSequenceNumber,
        event.sequenceNumber,
      );
      total.durationMs += duration;
      total.maxDurationMs = Math.max(total.maxDurationMs, duration);
      totals.set(key, total);
    }
  }
  if (
    !SUMMARY_SESSION_EVENT_TYPES.has(event.type) ||
    totals.size >= 100 ||
    [...totals.values()].some((total) => total.count >= 100)
  ) {
    flushSinkPipelineTotals(this, "event_boundary");
  }
}

export function flushSinkPipelineTotals(
  runtime: AgentRuntimeInternal,
  reason: "event_boundary" | "runtime_close",
): void {
  const totals = sinkPipelineTotals.get(runtime);
  if (!totals) return;
  for (const total of totals.values()) {
    const { traceContext: producerTrace, ...summary } = total;
    logPipelineDiagnostic(runtime, "Session event sink summary", {
      ...traceContextToLogContext(producerTrace),
      event: "runtime.event.sink.summary",
      module: "core.runtime",
      pipelineSchemaVersion: 1,
      ...summary,
      flushReason: reason,
      status: total.failed > 0 ? "failed" : "completed",
    });
  }
  totals.clear();
}
