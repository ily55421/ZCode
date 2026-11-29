import {
  CoreErrorType,
  createCoreError,
  createRootTraceContext,
  traceContextToLogContext,
} from "@zcode/contracts";
import type { ToolSchedule } from "../scheduler.js";
import type { ExecutableToolCall, ToolBatchEvent, ToolExecutionResult } from "../types.js";
import { createErrorResult } from "./errors.js";
import { emitToolCallError } from "./events.js";
// import { emitSkippedToolError } from "./events.js";
import type { ToolBatchExecuteOptions, ToolExecuteOptions, ToolExecutorDeps } from "./types.js";

// const TOOL_SKIPPED_AFTER_BLOCKING_FAILURE =
//   "Tool skipped because a previous tool call in the scheduled sequence failed.";
const TOOL_CANCELLED_AFTER_TURN_STOP =
  "Tool cancelled because a previous tool result requested a turn stop.";

type ExecuteToolCall = (
  toolCall: ExecutableToolCall,
  options?: ToolExecuteOptions,
) => Promise<ToolExecutionResult>;

export async function executeToolBatch(
  deps: ToolExecutorDeps,
  executeOne: ExecuteToolCall,
  toolCalls: ExecutableToolCall[],
  options?: ToolBatchExecuteOptions,
): Promise<ToolExecutionResult[]> {
  const maxConcurrency = options?.maxConcurrency ?? deps.maxConcurrency;

  if (toolCalls.length <= maxConcurrency) {
    return Promise.all(toolCalls.map((tc) => executeOne(tc, options)));
  }

  const results: ToolExecutionResult[] = [];
  for (let i = 0; i < toolCalls.length; i += maxConcurrency) {
    const batch = toolCalls.slice(i, i + maxConcurrency);
    const batchResults = await Promise.all(
      batch.map((tc) =>
        executeOne(tc, {
          pluginDiscoveryUi: options?.pluginDiscoveryUi,
          automationTurn: options?.automationTurn,
          automationId: options?.automationId,
          offPeakTurn: options?.offPeakTurn,
          signal: options?.signal,
          traceContext: options?.traceContext,
          subagentModelOverride: options?.subagentModelOverride,
          model: options?.model,
          toolSearch: options?.toolSearch,
          responseId: options?.responseId,
        }),
      ),
    );
    results.push(...batchResults);
  }
  return results;
}

export async function* executeToolSchedule(
  deps: ToolExecutorDeps,
  executeBatch: (
    toolCalls: ExecutableToolCall[],
    options?: ToolBatchExecuteOptions,
  ) => Promise<ToolExecutionResult[]>,
  toolCalls: ExecutableToolCall[],
  schedule: ToolSchedule,
  options?: ToolBatchExecuteOptions,
): AsyncGenerator<ToolBatchEvent, ToolExecutionResult[], void> {
  const toolMap = new Map(toolCalls.map((tc) => [tc.id, tc]));
  const allResults: ToolExecutionResult[] = [];
  const maxConcurrency = options?.maxConcurrency ?? deps.maxConcurrency;
  // 根因：配置沿用正数校验可出现小数；readyQueue 槽位必须为整数，旧 batch 语义保持原样。
  const readyQueueConcurrency = Math.max(1, Math.floor(maxConcurrency));
  const descriptors = new Map(
    (options?.scheduling === "readyQueue" ? (schedule.safeRunDescriptors ?? []) : []).map(
      (descriptor) => [descriptor.startGroupIndex, descriptor],
    ),
  );
  const activePromises = new Set<Promise<unknown>>();
  let stopped = false;
  const eventTraceContext =
    options?.traceContext ??
    deps.traceContext ??
    createRootTraceContext({ sessionId: deps.sessionId, turnId: deps.turnId });
  const turnId = eventTraceContext.turnId ?? deps.turnId;
  const makeBatchOptions = (): ToolBatchExecuteOptions => ({
    pluginDiscoveryUi: options?.pluginDiscoveryUi,
    automationTurn: options?.automationTurn,
    automationId: options?.automationId,
    // 根因：旧 schedule 转发列表漏掉 offPeakTurn，导致子调用按普通轮次执行并丢失限制上下文。
    offPeakTurn: options?.offPeakTurn,
    signal: options?.signal,
    traceContext: options?.traceContext,
    subagentModelOverride: options?.subagentModelOverride,
    model: options?.model,
    toolSearch: options?.toolSearch,
    responseId: options?.responseId,
    maxConcurrency,
  });
  const cancelCalls = async (calls: ExecutableToolCall[]): Promise<ToolExecutionResult[]> => {
    const cancelled: ToolExecutionResult[] = [];
    for (const toolCall of calls) {
      const result = createErrorResult(
        toolCall,
        createCoreError(CoreErrorType.ToolCancelled, TOOL_CANCELLED_AFTER_TURN_STOP, {
          context: { toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: true,
        }),
      );
      cancelled.push(result);
      try {
        await emitToolCallError(
          deps,
          result.toolCallId,
          toolCall.traceContext ?? eventTraceContext,
          turnId,
          result.error,
        );
      } catch {
        // 终态事件发布失败不能遗留未结算的队列项。
      }
      deps.logger?.warn("Tool call cancelled after turn stop", {
        ...traceContextToLogContext(toolCall.traceContext ?? eventTraceContext),
        event: "tool.call.cancelled_after_turn_stop",
        module: "core.tool.executor",
        status: "cancelled",
        toolCallId: result.toolCallId,
        toolName: result.toolName,
      });
    }
    return cancelled;
  };

  try {
    for (let groupIndex = 0; groupIndex < schedule.parallelGroups.length; groupIndex++) {
      const group = schedule.parallelGroups[groupIndex];
      const descriptor = descriptors.get(groupIndex);
      const groupTools = group
        .map((id) => toolMap.get(id))
        .filter((tc): tc is ExecutableToolCall => tc !== undefined);
      if (groupTools.length === 0) continue;

      // 根因：提前取消若作用于默认 batch，会跳过旧 batch_start 并改变断流恢复的 part 状态。
      // 仅实验模式关闭尚未派发的 admission；batch 仍交给既有单调用取消路径结算。
      if (stopped || (options?.scheduling === "readyQueue" && options?.signal?.aborted)) {
        stopped = true;
        allResults.push(
          ...(await cancelCalls(
            schedule.parallelGroups
              .slice(groupIndex)
              .flat()
              .map((id) => toolMap.get(id))
              .filter((toolCall): toolCall is ExecutableToolCall => toolCall !== undefined),
          )),
        );
        break;
      }

      const descriptorCalls = descriptor?.toolCallIds.map((id) => toolMap.get(id));
      const descriptorGroups = descriptor
        ? schedule.parallelGroups.slice(descriptor.startGroupIndex, descriptor.endGroupIndex + 1)
        : [];
      const registrySafe =
        descriptor !== undefined &&
        descriptorCalls?.every((toolCall): toolCall is ExecutableToolCall => {
          if (!toolCall) return false;
          const entry = deps.registry.get(toolCall.name);
          const metadata = entry?.metadata;
          return (
            metadata?.readOnly === true &&
            metadata.concurrentSafe === true &&
            metadata.destructive === false &&
            metadata.sideEffectScope === "none" &&
            metadata.needsApproval === false &&
            // 根因：权限服务优先读取 permission；只检查 metadata 会把需审批或有副作用的冲突声明误放进安全区段。
            (entry?.permission?.needsApproval ?? metadata.needsApproval) === false &&
            (entry?.permission?.sideEffectScope ?? metadata.sideEffectScope) === "none" &&
            metadata.stopTurnOnSuccess !== true
          );
        }) === true &&
        descriptorGroups.flat().join("\u0000") === descriptor!.toolCallIds.join("\u0000") &&
        !deps.hookRunner;

      if (registrySafe) {
        const pending = [...descriptor!.toolCallIds];
        const resultsById = new Map<string, ToolExecutionResult>();
        const running = new Map<string, Promise<{ id: string; result: ToolExecutionResult }>>();
        let cursor = 0;
        let stopAdmission = false;
        let turnStopSeen = false;
        const nextGroupIndex = new Map<string, number>();
        descriptorGroups.forEach((ids, offset) => {
          for (const id of ids) nextGroupIndex.set(id, descriptor!.startGroupIndex + offset);
        });

        while (cursor < pending.length || running.size > 0) {
          // 只有 yield 过当前 ID 并恢复迭代后才进入 executeBatch，避免等待槽位提前变成 running。
          while (
            !stopAdmission &&
            !options?.signal?.aborted &&
            cursor < pending.length &&
            running.size < readyQueueConcurrency
          ) {
            const id = pending[cursor++]!;
            const toolCall = toolMap.get(id);
            if (!toolCall) continue;
            yield {
              type: "batch_start",
              parallelGroupIndex: nextGroupIndex.get(id)!,
              toolCallIds: [id],
            };
            if (options?.signal?.aborted || turnStopSeen) {
              // 根因：consumer 可在 batch_start 的 yield 期间 abort；恢复后必须先复核，不能启动已取消 handler。
              cursor--;
              stopAdmission = true;
              break;
            }
            const execution = executeBatch([toolCall], makeBatchOptions()).then((results) => {
              const result = results.find((item) => item.toolCallId === id) ?? results[0];
              if (!result) throw new Error(`Tool execution returned no result for ${id}`);
              if (result.turnControl?.stopTurnAfterResult === true) turnStopSeen = true;
              return { id, result };
            });
            const settled = execution.catch(async (error: unknown) => {
              const result = createErrorResult(
                toolCall,
                error instanceof Error ? error : new Error(String(error)),
              );
              try {
                await emitToolCallError(
                  deps,
                  id,
                  toolCall.traceContext ?? eventTraceContext,
                  turnId,
                  result.error,
                );
              } catch {
                // 事件回调失败后仍以本地错误结果完成该调用。
              }
              return { id, result };
            });
            running.set(id, settled);
            activePromises.add(settled);
            void settled.finally(() => activePromises.delete(settled));
          }

          if (options?.signal?.aborted) stopAdmission = true;
          if (running.size > 0) {
            const completed = await Promise.race(running.values());
            running.delete(completed.id);
            resultsById.set(completed.id, completed.result);
            if (completed.result.turnControl?.stopTurnAfterResult === true) stopAdmission = true;
          }
          if (stopAdmission && running.size === 0) break;
        }

        const undispatched = pending.slice(cursor).map((id) => toolMap.get(id));
        if (options?.signal?.aborted || stopAdmission) {
          stopped =
            options?.signal?.aborted === true ||
            Array.from(resultsById.values()).some(
              (result) => result.turnControl?.stopTurnAfterResult === true,
            );
          for (const result of await cancelCalls(
            undispatched.filter(
              (toolCall): toolCall is ExecutableToolCall => toolCall !== undefined,
            ),
          )) {
            resultsById.set(result.toolCallId, result);
          }
        }
        for (const id of descriptor!.toolCallIds) {
          const result = resultsById.get(id);
          if (result) allResults.push(result);
        }
        for (let offset = 0; offset < descriptorGroups.length; offset++) {
          const originalGroupIndex = descriptor!.startGroupIndex + offset;
          const ids = descriptorGroups[offset]!;
          const results = ids
            .map((id) => resultsById.get(id))
            .filter((result): result is ToolExecutionResult => result !== undefined);
          yield { type: "batch_complete", parallelGroupIndex: originalGroupIndex, results };
        }
        groupIndex = descriptor!.endGroupIndex;
        if (stopped) {
          allResults.push(
            ...(await cancelCalls(
              schedule.parallelGroups
                .slice(groupIndex + 1)
                .flat()
                .map((id) => toolMap.get(id))
                .filter((toolCall): toolCall is ExecutableToolCall => toolCall !== undefined),
            )),
          );
          break;
        }
        continue;
      }

      yield { type: "batch_start", parallelGroupIndex: groupIndex, toolCallIds: group };
      const groupResults = await executeBatch(groupTools, makeBatchOptions());
      allResults.push(...groupResults);
      yield { type: "batch_complete", parallelGroupIndex: groupIndex, results: groupResults };

      if (groupResults.some((result) => result.turnControl?.stopTurnAfterResult === true)) {
        stopped = true;
        allResults.push(
          ...(await cancelCalls(
            schedule.parallelGroups
              .slice(groupIndex + 1)
              .flat()
              .map((id) => toolMap.get(id))
              .filter((toolCall): toolCall is ExecutableToolCall => toolCall !== undefined),
          )),
        );
        break;
      }
    }
  } finally {
    await Promise.allSettled(Array.from(activePromises));
  }

  return allResults;
}
