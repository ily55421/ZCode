import type { RequestCompactionPolicy } from "@zcode/shared/zcode-protocol-v4";
import type {
  RegisteredRequestCompactionRuntime,
  RequestCompactionPolicyController,
} from "./contract.js";

interface OwnerRegistration {
  ownerId: string;
  ownerEpoch: string;
  revision: number;
  policy: RequestCompactionPolicy | null;
}

interface WorkspaceState {
  owner?: OwnerRegistration;
  runtimes: Map<string, RegisteredRequestCompactionRuntime>;
}

function samePolicy(
  left: RequestCompactionPolicy | null,
  right: RequestCompactionPolicy | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Owner and revision fences are admission state, not a second request counter. Null writes retire
 * the current epoch. Retired epochs cannot become active again even if an earlier RPC completes late.
 */
export function createRequestCompactionPolicyController(): RequestCompactionPolicyController {
  const workspaces = new Map<string, WorkspaceState>();
  const retiredEpochs = new Map<string, Set<string>>();
  const retireEpoch = (ownerKey: string, ownerEpoch: string) => {
    const epochs = retiredEpochs.get(ownerKey) ?? new Set<string>();
    epochs.add(ownerEpoch);
    retiredEpochs.set(ownerKey, epochs);
  };
  const stateFor = (key: string): WorkspaceState => {
    const state = workspaces.get(key);
    if (state) return state;
    const created: WorkspaceState = { runtimes: new Map() };
    workspaces.set(key, created);
    return created;
  };

  return {
    set(workspace, registration) {
      const key = workspace.workspaceKey;
      const ownerKey = `${key}\u0000${registration.ownerId}`;
      const state = stateFor(key);
      const current = state.owner;
      const retired = retiredEpochs.get(ownerKey);
      if (retired?.has(registration.ownerEpoch)) {
        // 重复 null 只用于幂等确认；同 epoch 的任何新修订都不能改变退休事实。
        if (
          current?.ownerId === registration.ownerId &&
          current.ownerEpoch === registration.ownerEpoch &&
          current.policy === null &&
          registration.policy === null &&
          current.revision === registration.revision
        ) {
          return { applied: true };
        }
        return { applied: false };
      }
      if (current?.ownerId === registration.ownerId) {
        if (current.policy === null && current.ownerEpoch !== registration.ownerEpoch) {
          if (registration.revision < current.revision) return { applied: false };
        } else {
          if (
            current.ownerEpoch !== registration.ownerEpoch ||
            registration.revision < current.revision
          ) {
            return { applied: false };
          }
          if (current.revision === registration.revision) {
            return { applied: !samePolicy(current.policy, registration.policy) ? false : true };
          }
        }
      } else if (current && current.ownerId !== registration.ownerId) {
        // 只有 workspace 当前 owner 可以撤销策略；其他插件不能替它清理或覆盖。
        if (current.policy !== null) return { applied: false };
        retireEpoch(`${key}\u0000${current.ownerId}`, current.ownerEpoch);
      }
      state.owner = { ...registration };
      for (const entry of state.runtimes.values())
        entry.runtime.setRequestCompactionPolicy(registration.policy);
      if (registration.policy === null) retireEpoch(ownerKey, registration.ownerEpoch);
      return { applied: true };
    },
    status(workspace, sessionId) {
      const runtime = workspaces.get(workspace.workspaceKey)?.runtimes.get(sessionId)?.runtime;
      return runtime ? runtime.getRequestCompactionStatus() : null;
    },
    registerRuntime(entry) {
      const state = stateFor(entry.workspaceKey);
      state.runtimes.set(entry.runtime.getRequestCompactionStatus().sessionId, entry);
      entry.runtime.setRequestCompactionPolicy(state.owner?.policy ?? null);
    },
    unregisterRuntime(entry) {
      const state = workspaces.get(entry.workspaceKey);
      if (state?.runtimes.get(entry.runtime.getRequestCompactionStatus().sessionId) === entry) {
        state.runtimes.delete(entry.runtime.getRequestCompactionStatus().sessionId);
      }
    },
  };
}
