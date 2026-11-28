import type {
  CompactionStatus,
  RequestCompactionPolicy,
  SetCompactionPolicyResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeWorkspaceRef } from "@zcode/shared";

/** Runtime execution port. The CLI bootstrap owns admission; core owns counts and compaction. */
export interface RequestCompactionRuntime {
  setRequestCompactionPolicy(policy: RequestCompactionPolicy | null): void;
  getRequestCompactionStatus(): CompactionStatus;
}

export interface RegisteredRequestCompactionRuntime {
  readonly workspaceKey: string;
  readonly runtime: RequestCompactionRuntime;
}

export interface RequestCompactionPolicyController {
  /** Validate the owner/epoch/revision fence and apply a workspace policy to active runtimes. */
  set(
    workspace: ZCodeWorkspaceRef,
    registration: {
      ownerId: string;
      ownerEpoch: string;
      revision: number;
      policy: RequestCompactionPolicy | null;
    },
  ): SetCompactionPolicyResult;
  /** Existing-only status read; the runtime is the sole counter owner. */
  status(workspace: ZCodeWorkspaceRef, sessionId: string): CompactionStatus | null;
  /** Called at every materialization boundary so new and resumed sessions inherit the policy. */
  registerRuntime(runtime: RegisteredRequestCompactionRuntime): void;
  /** Forget a released runtime without modifying its persisted policy. */
  unregisterRuntime(runtime: RegisteredRequestCompactionRuntime): void;
}
