import type { ToolExecutionResult, TraceContext } from "../deps.js";
import type { UsageStorePort } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export async function recordToolUsageFromResult(
  runtime: AgentRuntimeInternal,
  result: ToolExecutionResult,
  traceContext: TraceContext,
): Promise<"completed" | "error" | "skipped"> {
  const usageStore = usageStoreFor(runtime);
  if (!usageStore) return "skipped";

  const metadata = runtime.registry.get(result.toolName)?.metadata;
  const outputBytes = outputSizeBytes(result);
  const errorType = result.error?.type;

  try {
    await usageStore.upsertToolUsage({
      id: toolUsageId(runtime.sessionId, result.toolCallId),
      sessionID: runtime.sessionId,
      turnID: traceContext.turnId,
      traceID: traceContext.traceId,
      toolCallID: result.toolCallId,
      toolName: result.toolName,
      sideEffectScope: metadata?.sideEffectScope,
      readOnly: metadata?.readOnly,
      destructive: metadata?.destructive,
      // 审批和首输出只由实际生命周期事件提供；完成时间不代表首次输出，
      // 结果路径写 none 还会覆盖先前 requested/allowed/denied 的审批事实。
      status: result.success ? "completed" : errorType?.includes("cancel") ? "cancelled" : "error",
      startedAt: result.startedAt.getTime(),
      completedAt: result.completedAt.getTime(),
      durationMs: result.durationMs,
      exitCode:
        result.performance?.detail?.kind === "command"
          ? result.performance.detail.command.exitCode
          : undefined,
      outputBytes,
      truncated: result.serialization?.truncated,
      retryCount: 0,
      retryable: false,
      cancelledByUser: errorType?.includes("cancel") ?? false,
      errorType,
      errorMessage: result.error?.message,
    });
    return "completed";
  } catch (error) {
    // 结果路径的 SQLite Usage 写入没有旁路保护，磁盘/锁异常会阻断后续
    // Tool Result 持久化与模型续跑；观测失败绝不能改变 Agent 业务语义。
    try {
      runtime.logger?.warn("Usage tool fact write failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "usage.tool.write.failed",
        module: "core.runtime",
        status: "failed",
        toolCallId: result.toolCallId,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId,
      });
    } catch {
      // 原因：错误诊断也不能阻断后续结果持久化。
    }
    return "error";
  }
}

function usageStoreFor(runtime: AgentRuntimeInternal): UsageStorePort | undefined {
  const candidate = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return candidate?.recordModelUsage && candidate.upsertTurnUsage && candidate.upsertToolUsage
    ? (candidate as UsageStorePort)
    : undefined;
}

function toolUsageId(sessionId: string, toolCallId: string): string {
  return `usage_tool_${sessionId}_${toolCallId}`;
}

function outputSizeBytes(result: ToolExecutionResult): number | undefined {
  if (result.serialization) return result.serialization.returnedBytes;
  if (typeof result.output === "string") {
    return new TextEncoder().encode(result.output).length;
  }
  return undefined;
}
