import type { ZCodeWorkspaceRef } from "@zcode/shared";
import {
  ConversationCompactionStatusParamsSchema,
  ConversationCompactionStatusResultSchema,
  SetCompactionPolicyParamsSchema,
  SetCompactionPolicyResultSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { RequestCompactionPolicyController } from "./contract.js";

export interface CompactionPolicyHandlerContext {
  readonly requestCompactionPolicies?: RequestCompactionPolicyController;
  readonly sessions: Map<string, { workspace: ZCodeWorkspaceRef }>;
  readonly defaultWorkspace: ZCodeWorkspaceRef;
  readonly contextRevision?: (sessionId: string) => number;
  readonly log?: (event: {
    event: "zcode_protocol.compaction_policy.registered";
    applied: boolean;
    hasPolicy: boolean;
    ownerEpoch: string;
    revision: number;
    workspaceKey: string;
    workspacePath: string;
  }) => void;
}

export function setConversationCompactionPolicy(
  context: CompactionPolicyHandlerContext,
  rawParams: unknown,
) {
  const params = SetCompactionPolicyParamsSchema.parse(rawParams);
  const workspace = params.workspace ?? context.defaultWorkspace;
  if (!context.requestCompactionPolicies)
    throw new Error("Request compaction policy controller is unavailable");
  const result = SetCompactionPolicyResultSchema.parse(
    context.requestCompactionPolicies.set(workspace, {
      ownerId: params.ownerId,
      ownerEpoch: params.ownerEpoch,
      revision: params.revision,
      policy: params.policy,
    }),
  );
  context.log?.({
    event: "zcode_protocol.compaction_policy.registered",
    applied: result.applied,
    hasPolicy: params.policy !== null,
    ownerEpoch: params.ownerEpoch,
    revision: params.revision,
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
  });
  return result;
}

export function getConversationCompactionStatus(
  context: CompactionPolicyHandlerContext,
  rawParams: unknown,
) {
  const params = ConversationCompactionStatusParamsSchema.parse(rawParams);
  const workspace = params.workspace ?? context.defaultWorkspace;
  const record = context.sessions.get(params.sessionId);
  if (record && record.workspace.workspaceKey !== workspace.workspaceKey) {
    return ConversationCompactionStatusResultSchema.parse(null);
  }
  if (!context.requestCompactionPolicies)
    throw new Error("Request compaction policy controller is unavailable");
  // 先读修订号再读状态：测量期间的新变化会以更大修订号通知，消费方据此丢弃旧结果。
  const revision = context.contextRevision?.(params.sessionId) ?? 0;
  const status = context.requestCompactionPolicies.status(workspace, params.sessionId);
  return ConversationCompactionStatusResultSchema.parse(status ? { ...status, revision } : null);
}
