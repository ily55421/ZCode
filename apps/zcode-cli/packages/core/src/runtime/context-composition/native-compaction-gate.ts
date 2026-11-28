import { requestCompactionPolicyAdapterId } from "@zcode/shared/zcode-protocol-v4";
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
} from "../deps.js";
import type { Model } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isTurnCancellationError, throwIfTurnAborted } from "../helpers/index.js";
import { rollOverTotalTokensBudget } from "../helpers/total-tokens-budget.js";
import { createRuntimeModel } from "../methods/runtime-model.js";
import { latestContextTokens } from "../methods/turn-model-step-usage.js";
import { getTurnTools } from "../methods/turn-tool-visibility.js";
import { recordCompactSuccess, type RegularTurnLoopState } from "../methods/turn-loop-state.js";
import {
  effectiveRequestCompactionProtocol,
  evaluateRequestCompactionPolicy,
  setRequestCompactionPhase,
} from "./state.js";

/**
 * 主请求准入点的 native compaction guard。compact 使用独立 Model 句柄，绝不改写
 * `state.model` 或 session selection；只有持久化 boundary 后的 compactActiveConversation
 * 成功返回才重置计数，skip/fail 直接 blocked，取消继续沿用用户取消语义。
 */
export async function runRequestCompactionGuard(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  phase: CompactPhase,
  rapidRefill: ReturnType<typeof import("../methods/turn-loop-state.js").evaluateRapidRefill>,
): Promise<boolean> {
  const decision = evaluateRequestCompactionPolicy(this, state.model);
  if (!decision?.reachedThreshold) return false;

  const { policy } = decision;
  const selection = this.getSessionModelSelection();
  if (!selection) {
    return blockRequestCompaction(this, "Select a main model before native compaction.");
  }

  setRequestCompactionPhase(this, "compacting");
  let compactModel: Model;
  try {
    compactModel = createRuntimeModel(this, {
      selection: {
        ...selection,
        providerId: policy.compactProviderId,
        modelId: policy.compactModelId,
      },
    });
  } catch (error) {
    return blockRequestCompaction(this, "The registered compact model is unavailable.", error);
  }

  const expectedProtocol = requestCompactionPolicyAdapterId(policy.protocol);
  const actualProtocol = effectiveRequestCompactionProtocol(compactModel);
  if (
    String(compactModel.providerId) !== policy.compactProviderId ||
    String(compactModel.modelId) !== policy.compactModelId ||
    actualProtocol !== expectedProtocol
  ) {
    return blockRequestCompaction(
      this,
      `The registered compact model did not resolve to the exact ${expectedProtocol} adapter target ` +
        `(got ${actualProtocol ?? "unknown"}).`,
    );
  }

  const activeEntries = state.turnRequestState.entries;
  try {
    const result = await this.compactActiveConversation(
      undefined,
      state.turnTraceContext,
      state.events,
      {
        abortSignal: state.turnAbortSignal,
        compactReason: CompactReason.RequestLimit,
        phase,
        trigger: CompactTrigger.RequestLimit,
        model: compactModel,
        activeEntries,
        getContinuationTools: () => getTurnTools(this, state),
      },
    );
    throwIfTurnAborted(state.turnAbortSignal);
    if (result.outcome === "skipped") {
      return blockRequestCompaction(
        this,
        "Native compaction was skipped; history is not compactable.",
      );
    }
    state.turnRequestState.entries = result.entries;
    this.totalTokensBudget = rollOverTotalTokensBudget(
      this.totalTokensBudget,
      latestContextTokens(activeEntries),
    );
    recordCompactSuccess(state, rapidRefill);
    setRequestCompactionPhase(this, "ready");
    this.logger?.info("Native request compaction completed", {
      ...traceContextToLogContext(state.turnTraceContext),
      event: "compact.request_limit.completed",
      module: "core.runtime",
      compactProviderId: policy.compactProviderId,
      compactModelId: policy.compactModelId,
    });
    return true;
  } catch (error) {
    if (isTurnCancellationError(error, state.turnAbortSignal)) {
      setRequestCompactionPhase(this, "ready");
      throw error;
    }
    return blockRequestCompaction(
      this,
      "Native compaction failed before the boundary persisted.",
      error,
    );
  }
}

function blockRequestCompaction(
  runtime: AgentRuntimeInternal,
  message: string,
  cause?: unknown,
): never {
  const reason = `Native compaction blocked: ${message} Check the compaction policy/model or start a new session.`;
  setRequestCompactionPhase(runtime, "blocked", reason);
  throw createCoreError(CoreErrorType.ModelContextExceeded, reason, {
    ...(cause instanceof Error ? { cause } : {}),
    context: { reason: "request_compaction_blocked" },
    recoverable: true,
    retryable: false,
  });
}
