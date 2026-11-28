// Native request-count compaction 的 v4 线格式（扩展进程 API 1.5）。
// 规格：apps/zcode-cli/docs/design/v2/model/context-composition.md §3.6。
// 本文件只放 schema、类型与纯函数；策略准入 owner 在 bootstrap，计数与执行 owner 在 core。
import { z } from "zod";
import { zcodeWorkspaceRefSchema } from "../../zcode-protocol-legacy-types.js";

const identifierSchema = z.string().trim().min(1).max(256);
const ownerIdSchema = z.string().trim().min(1).max(200);
const sessionIdSchema = z.string().min(1).max(200);
const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** 策略使用稳定协议别名，避免把 adapter 实现名泄漏成配置格式。 */
export const REQUEST_COMPACTION_POLICY_PROTOCOLS = ["responses", "chat-completions"] as const;
export const requestCompactionPolicyProtocolSchema = z.enum(REQUEST_COMPACTION_POLICY_PROTOCOLS);
export type RequestCompactionPolicyProtocol = z.infer<typeof requestCompactionPolicyProtocolSchema>;

/** 状态只报告实际 adapter id；未知协议不伪装成受支持的两种协议。 */
export const COMPACTION_ADAPTER_PROTOCOLS = [
  "openai-responses",
  "openai-chat-completions",
] as const;
export const compactionAdapterProtocolSchema = z.enum(COMPACTION_ADAPTER_PROTOCOLS);
export type CompactionAdapterProtocol = z.infer<typeof compactionAdapterProtocolSchema>;

const ADAPTER_PROTOCOL_BY_POLICY = {
  responses: "openai-responses",
  "chat-completions": "openai-chat-completions",
} as const satisfies Record<RequestCompactionPolicyProtocol, CompactionAdapterProtocol>;

/** 策略别名到实际 adapter 的唯一映射，core 的主模型与 compact model 校验共用。 */
export function requestCompactionPolicyAdapterId(
  protocol: RequestCompactionPolicyProtocol,
): CompactionAdapterProtocol {
  return ADAPTER_PROTOCOL_BY_POLICY[protocol];
}

export const compactionModelTargetSchema = z
  .object({
    providerId: identifierSchema,
    modelId: identifierSchema,
  })
  .strict();
export type CompactionModelTarget = z.infer<typeof compactionModelTargetSchema>;

export const RequestCompactionPolicySchema = z
  .object({
    client: z.literal("zcode"),
    protocol: requestCompactionPolicyProtocolSchema,
    providerId: identifierSchema,
    modelId: identifierSchema,
    compactProviderId: identifierSchema,
    compactModelId: identifierSchema,
    threshold: z.number().int().positive(),
    limit: z.number().int().positive().max(100),
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.threshold >= policy.limit) {
      context.addIssue({
        code: "custom",
        path: ["threshold"],
        message: "threshold must be less than limit",
      });
    }
  });
export type RequestCompactionPolicy = z.infer<typeof RequestCompactionPolicySchema>;

export const OwnerCompactionPolicyRegistrationSchema = z
  .object({
    ownerId: ownerIdSchema,
    ownerEpoch: ownerIdSchema,
    revision: revisionSchema,
    policy: RequestCompactionPolicySchema.nullable(),
  })
  .strict();
export type OwnerCompactionPolicyRegistration = z.infer<
  typeof OwnerCompactionPolicyRegistrationSchema
>;

export const SetCompactionPolicyParamsSchema = OwnerCompactionPolicyRegistrationSchema.extend({
  workspace: zcodeWorkspaceRefSchema.optional(),
}).strict();
export type SetCompactionPolicyParams = z.infer<typeof SetCompactionPolicyParamsSchema>;

export const SetCompactionPolicyResultSchema = z.object({ applied: z.boolean() }).strict();
export type SetCompactionPolicyResult = z.infer<typeof SetCompactionPolicyResultSchema>;

export const CompactionStatusSchema = z
  .object({
    sessionId: sessionIdSchema,
    phase: z.enum(["disabled", "unmatched", "ready", "compacting", "blocked"]),
    count: revisionSchema,
    threshold: z.number().int().positive().optional(),
    limit: z.number().int().positive().max(100).optional(),
    reason: z.string().trim().min(1).max(1_000).optional(),
    revision: revisionSchema,
    protocol: compactionAdapterProtocolSchema.optional(),
    target: compactionModelTargetSchema.optional(),
    compactTarget: compactionModelTargetSchema.optional(),
  })
  .strict();
export type CompactionStatus = z.infer<typeof CompactionStatusSchema>;

export const ConversationCompactionStatusParamsSchema = z
  .object({
    workspace: zcodeWorkspaceRefSchema.optional(),
    sessionId: sessionIdSchema,
  })
  .strict();
export type ConversationCompactionStatusParams = z.infer<
  typeof ConversationCompactionStatusParamsSchema
>;

export const ConversationCompactionStatusResultSchema = CompactionStatusSchema.nullable();
export type ConversationCompactionStatusResult = z.infer<
  typeof ConversationCompactionStatusResultSchema
>;
