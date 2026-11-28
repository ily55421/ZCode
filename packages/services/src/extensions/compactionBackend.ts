import { randomUUID } from "node:crypto";
import { remoteWorkspaceTrustIdentity } from "@zcode/shared";
import {
  ExtensionError,
  workspaceScopeKey,
  type ExtensionCapabilityInput,
  type WorkspaceRef,
} from "@zcode/shared/extension-host";
import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import type { CapabilityCallContext } from "#src/extensions/capabilityTypes.js";
import type { WorkbenchState } from "#src/extensions/workbenchState.js";
import type { AuditLog } from "#src/extensions/auditLog.js";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";

type PolicyInput = ExtensionCapabilityInput<"context.setCompactionPolicy">;
interface Owner {
  call: CapabilityCallContext;
  workspace: WorkspaceRef;
  activation: string;
  epoch: string | null;
  revision: number;
  payload: string;
  valid: boolean;
}

/** Only owns authorization/lifecycle fences. Counts and execution belong to CLI. */
export function createCompactionBackend(deps: {
  agent: Pick<IZCodeAgentService, "setCompactionPolicy" | "getCompactionStatus">;
  workbench: WorkbenchState;
  /** Null means inactive, detached, or no longer granted sessions.write. */
  activation(call: CapabilityCallContext): string | null;
  audit: AuditLog;
  logger: Pick<ServiceLogger, "warn">;
}) {
  const owners = new Map<string, Owner>();
  const chains = new Map<string, Promise<void>>();
  const keyFor = (call: CapabilityCallContext, workspace: WorkspaceRef) =>
    JSON.stringify([call.pluginId, workspaceScopeKey(workspace)]);
  const enqueue = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (chains.get(key) ?? Promise.resolve()).then(task);
    const tail = run.then(() => undefined, () => undefined);
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  };
  const current = (owner: Owner) =>
    owner.valid && deps.activation(owner.call) === owner.activation;
  const assertCurrent = (owner: Owner) => {
    if (!current(owner)) throw new ExtensionError("cancelled", "compaction policy owner expired");
  };
  const retire = (key: string, owner: Owner): Promise<void> => {
    // 中文：先同步废弃 owner，再排队清理；已发出的旧写入必须先完成，迟到结果不能复活权限。
    owner.valid = false;
    if (owners.get(key) === owner) owners.delete(key);
    return enqueue(key, async () => {
      if (!owner.epoch) return;
      await deps.agent.setCompactionPolicy({
        ...owner.workspace,
        ownerId: owner.call.pluginId,
        ownerEpoch: owner.epoch,
        revision: Math.min(Number.MAX_SAFE_INTEGER, owner.revision + 1),
        policy: null,
      });
      owner.epoch = null;
    });
  };
  const clear = (predicate: (owner: Owner) => boolean) => {
    const pending = [...owners].filter(([, owner]) => predicate(owner)).map(([key, owner]) =>
      retire(key, owner).catch(() => {
        deps.logger.warn(undefined, `compaction policy cleanup unavailable plugin=${owner.call.pluginId}`);
      }),
    );
    return Promise.all(pending).then(() => undefined);
  };

  const set = async (input: PolicyInput, call: CapabilityCallContext) => {
      const activation = deps.activation(call);
      if (!activation) throw new ExtensionError("cancelled", "compaction policy owner expired");
      const workspace = deps.workbench.workspaces().find((candidate) =>
        workspaceScopeKey(candidate) === workspaceScopeKey(input.workspace) &&
        candidate.workspacePath === input.workspace.workspacePath,
      );
      if (!workspace || (workspace.workspaceIdentity && remoteWorkspaceTrustIdentity(workspace.workspaceIdentity, workspace.workspacePath) !== null)) {
        throw new ExtensionError("forbidden", "compaction policies require a reported local workspace");
      }
      const key = keyFor(call, workspace);
      let owner = owners.get(key);
      if (owner && !current(owner)) {
        void retire(key, owner).catch(() => {
          deps.logger.warn(undefined, "compaction policy previous owner cleanup unavailable");
        });
        owner = undefined;
      }
      if (!owner) {
        owner = { call, workspace, activation, epoch: null, revision: -1, payload: "", valid: true };
        owners.set(key, owner);
      }
      const target = owner;
      return enqueue(key, async () => {
        assertCurrent(target);
        const payload = JSON.stringify(input.policy);
        if (input.revision < target.revision ||
          (input.revision === target.revision && payload !== target.payload)) return { applied: false };
        // Re-send identical revisions: runtime replacement loses its memory, and plugin events reapply settings.
        if (!target.epoch) target.epoch = randomUUID();
        target.revision = input.revision;
        target.payload = payload;
        let result: { applied: boolean };
        try {
          result = await deps.agent.setCompactionPolicy({
            ...workspace,
            ownerId: call.pluginId,
            ownerEpoch: target.epoch,
            revision: input.revision,
            policy: input.policy,
          });
        } catch {
          assertCurrent(target);
          throw new ExtensionError("unavailable", "request compaction policy is unavailable");
        }
        assertCurrent(target);
        if (input.policy === null && result.applied) target.epoch = null;
        return result;
      });
  };
  return {
    async set(input: PolicyInput, call: CapabilityCallContext) {
      const entry = { gen: call.gen, pluginId: call.pluginId, capability: "context.setCompactionPolicy", grant: "sessions.write" as const };
      try {
        const result = await set(input, call);
        await deps.audit.append({ ...entry, outcome: "ok" });
        return result;
      } catch (error) {
        await deps.audit.append({ ...entry, outcome: "error", errorCode: error instanceof ExtensionError ? error.code : "internal" });
        throw error;
      }
    },
    async get(sessionId: string) {
      const session = deps.workbench.find(sessionId);
      if (!session || (session.workspace.workspaceIdentity && remoteWorkspaceTrustIdentity(session.workspace.workspaceIdentity, session.workspace.workspacePath) !== null)) return null;
      return deps.agent.getCompactionStatus({ ...session.workspace, sessionId });
    },
    /** Reconcile declaration, activation, generation, and grant facts without polling. */
    reconcile() { return clear((owner) => !current(owner)); },
    async clearPlugin(pluginId: string) {
      await clear((owner) => owner.call.pluginId === pluginId);
      await Promise.all([...chains].filter(([key]) => JSON.parse(key)[0] === pluginId).map(([, chain]) => chain));
    },
    async detach() {
      await clear(() => true);
      await Promise.all(chains.values());
    },
  };
}
