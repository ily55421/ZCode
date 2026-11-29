import {
  CoreErrorType,
  SessionEventType,
  type SessionEvent,
  type TurnId,
  traceContextToLogContext,
  type Logger,
  type LogContext,
  type TraceContext,
  type ToolExecutionSpanWriter,
  type ToolFailureStage,
} from "@zcode/contracts";
import type { ExecutableToolCall, ToolExecutionResult } from "../types.js";
import type { ToolExecuteOptions, ToolExecutorDeps } from "./types.js";

export type ToolObservationStage =
  | "admission"
  | "lookup"
  | "retain_execution"
  | "live_resolution"
  | "validation"
  | "tool_validation"
  | "input_resolution"
  | "pre_hook"
  | "hook_input_validation"
  | "permission"
  | "started_publish"
  | "handler"
  | "output_validation"
  | "serialize"
  | "post_hook"
  | "failure_hook"
  | "context_formatting"
  | "result_projection"
  | "terminal_publish"
  | "background_registration"
  | "cancelled_before_handler"
  | "permission_rules"
  | "permission_evaluation"
  | "approval_preparation"
  | "permission_request"
  | "permission_recheck"
  | "permission_resolved_publish"
  | "permission_updates"
  | "permission_adjustments"
  | "permission_request_publish"
  | "permission_broker"
  | "permission_hook"
  | "handler_preparation"
  | "unhandled";

type ToolObservationStatus = "completed" | "failed" | "cancelled" | "denied";

export function elapsedToolMs(startedAt: number): number {
  return Math.max(0, performance.now() - startedAt);
}

/** 诊断字段只在调用点白名单组装；logger 异常不能改变执行、权限或调度结果。 */
export function logToolObservation(logger: Logger | undefined, context: LogContext): void {
  try {
    logger?.info("Tool execution observation", { ...context, pipelineSchemaVersion: 1 });
  } catch {
    // 日志设施负责丢失诊断；这里不得递归记录日志或改变业务控制流。
  }
}

export class ToolExecutionObservation {
  readonly startedAt = performance.now();
  private readonly startedWall = new Date().toISOString();
  private sequence = 0;
  private failureStage?: ToolObservationStage;
  private terminal = false;
  private status?: ToolObservationStatus;

  constructor(
    private readonly logger: Logger | undefined,
    private readonly trace: TraceContext,
    private readonly toolCallId: string,
  ) {}

  get failedStage(): ToolObservationStage | undefined {
    return this.failureStage;
  }

  get telemetryFailureStage(): ToolFailureStage {
    switch (this.failureStage) {
      case "lookup":
      case "validation":
      case "permission":
      case "pre_hook":
      case "handler":
      case "post_hook":
      case "serialize":
        return this.failureStage;
      case "output_validation":
      case "tool_validation":
      case "hook_input_validation":
      case "input_resolution":
        return "validation";
      default:
        return "unhandled";
    }
  }

  reject(stage: ToolObservationStage, status: ToolObservationStatus = "failed"): void {
    // 首次失败是根因阶段；失败 Hook/错误事件再失败也保留原始归因。
    this.failureStage ??= stage;
    this.status ??= status;
  }

  async run<T>(stage: ToolObservationStage, operation: () => Promise<T> | T): Promise<T> {
    const end = this.begin(stage);
    try {
      const value = await operation();
      end("completed");
      return value;
    } catch (error) {
      this.reject(stage);
      end("failed");
      throw error;
    }
  }

  /** 并发应答方只旁观原 Promise，不增加 await 或改变竞速赢家；取消时闭合败者。 */
  watch<T>(
    stage: ToolObservationStage,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const endStage = this.begin(stage);
    let ended = false;
    const end = (status: ToolObservationStatus) => {
      if (ended) return;
      ended = true;
      signal?.removeEventListener("abort", onAbort);
      endStage(status);
    };
    const onAbort = () => end("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      const promise = operation();
      void promise.then(
        () => end("completed"),
        () => end(signal?.aborted ? "cancelled" : "failed"),
      );
      return promise;
    } catch (error) {
      end("failed");
      throw error;
    }
  }

  runSync<T>(stage: ToolObservationStage, operation: () => T): T {
    const end = this.begin(stage);
    try {
      const value = operation();
      end("completed");
      return value;
    } catch (error) {
      this.reject(stage);
      end("failed");
      throw error;
    }
  }

  finish(result?: ToolExecutionResult, aborted = false): void {
    if (this.terminal) return;
    this.terminal = true;
    const status = result?.success
      ? "completed"
      : aborted || result?.error?.type === CoreErrorType.ToolCancelled
        ? "cancelled"
        : result?.error?.type === CoreErrorType.PermissionDenied
          ? "denied"
          : (this.status ?? "failed");
    logToolObservation(this.logger, {
      ...traceContextToLogContext(this.trace),
      event: "tool.execution.terminal",
      module: "core.tool.executor",
      toolCallId: this.toolCallId,
      status: status === "denied" ? "failed" : status,
      outcome: status,
      ...(status === "completed" ? {} : { failureStage: this.failureStage ?? "unhandled" }),
      startedAt: this.startedWall,
      endedAt: new Date().toISOString(),
      durationMs: elapsedToolMs(this.startedAt),
    });
  }

  private begin(stage: ToolObservationStage): (status: ToolObservationStatus) => void {
    const startedAt = performance.now();
    const startedWall = new Date().toISOString();
    const context = {
      ...traceContextToLogContext(this.trace),
      event: "tool.execution.stage",
      module: "core.tool.executor",
      toolCallId: this.toolCallId,
      stage,
      stageSequence: ++this.sequence,
      startedAt: startedWall,
    };
    logToolObservation(this.logger, { ...context, status: "started" });
    let ended = false;
    return (status) => {
      if (ended) return;
      ended = true;
      logToolObservation(this.logger, {
        ...context,
        status: status === "denied" ? "failed" : status,
        endedAt: new Date().toISOString(),
        durationMs: elapsedToolMs(startedAt),
      });
    };
  }
}

export async function publishBackgroundTaskEvent(
  deps: ToolExecutorDeps,
  type: SessionEvent["type"],
  payload: Record<string, unknown>,
  traceContext: TraceContext,
  turnId: TurnId | undefined,
): Promise<void> {
  const startedAt = performance.now();
  const startedWall = new Date().toISOString();
  let status: "completed" | "failed" = "failed";
  try {
    await deps.emitEvent({
      id: crypto.randomUUID() as SessionEvent["id"],
      sessionId: deps.sessionId,
      turnId,
      type,
      timestamp: new Date(),
      traceId: traceContext.traceId,
      sequenceNumber: 0,
      payload,
    });
    status = "completed";
  } finally {
    // 高频 Updated 继续走原聚合出口，头尾发布记录只含关联与实际等待。
    if (type !== SessionEventType.BackgroundTaskUpdated)
      logToolObservation(deps.logger, {
        ...traceContextToLogContext(traceContext),
        event: "background_task.publish",
        module: "core.tool.executor",
        sessionEventType: type,
        status,
        toolCallId: typeof payload.toolCallId === "string" ? payload.toolCallId : undefined,
        taskId: typeof payload.taskId === "string" ? payload.taskId : undefined,
        startedAt: startedWall,
        endedAt: new Date().toISOString(),
        durationMs: elapsedToolMs(startedAt),
      });
  }
}

export async function runToolCallWithTelemetry(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  options: ToolExecuteOptions | undefined,
  execute: (telemetry: ToolExecutionSpanWriter | undefined) => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const scope = deps.agentTelemetry?.startTool({
    registeredToolName: toolCall.name,
    toolCallId: toolCall.id,
  });
  if (!scope) return execute(undefined);
  return scope.run(async () => {
    try {
      return await execute(scope);
    } catch (error) {
      // 业务执行器会在所有正常返回分支按事实收口；这里只负责连 ToolCallStarted/Error
      // 事件发布都直接抛出的非结构化异常，避免 Span 最终只能标记为 missing_terminal。
      if (options?.signal?.aborted) {
        scope.finishCancelled("abort_signal");
      } else {
        scope.finishFailed("unhandled", "unknown", error);
      }
      throw error;
    }
  });
}
