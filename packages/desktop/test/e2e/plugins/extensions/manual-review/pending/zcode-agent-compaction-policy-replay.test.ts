// Standalone Agent restart replay fixture (no renderer or App business unit test runner).
// Run from repo root: pnpm exec vitest run --config packages/desktop/test/e2e/plugins/extensions/manual-review/pending/zcode-agent-compaction-policy-replay.vitest.config.ts
import { afterEach, describe, expect, it, vi } from "vitest";
import { zcodeProtocolMethods } from "@zcode/shared";
import { V4_METHODS, type RequestCompactionPolicy } from "@zcode/shared/zcode-protocol-v4";
import { createZCodeAgentService } from "../../../../../../../services/src/zcode-agent/zcodeAgentService.js";
import type { ZCodeProtocolClient } from "../../../../../../../services/src/zcode-agent/zcodeProtocolClient.js";

const processManager = vi.hoisted(() => ({
  getClient: vi.fn(),
  getExistingClient: vi.fn(),
  isSharedRuntime: vi.fn(() => false),
  markReady: vi.fn(),
  onRuntimeLifecycle: vi.fn(() => ({ dispose: vi.fn() })),
  onRuntimeRestarted: vi.fn(() => ({ dispose: vi.fn() })),
  onStorageStartupChanged: vi.fn(() => ({ dispose: vi.fn() })),
  listManagedProcesses: vi.fn(() => []),
  getRuntimeWorkspaces: vi.fn(() => []),
  disposeWorkspace: vi.fn(async () => undefined),
  disposeAll: vi.fn(),
  disposeAllAndWait: vi.fn(async () => undefined),
}));

vi.mock("../../../../../../../services/src/zcode-agent/zcodeAgentProcessManager.js", () => ({
  ZCodeAgentProcessManager: function MockZCodeAgentProcessManager() {
    return processManager;
  },
}));

const workspace = { workspacePath: "D:/workspace/replay-a" };
const otherWorkspace = { workspacePath: "D:/workspace/replay-b" };
const policy: RequestCompactionPolicy = {
  client: "zcode",
  protocol: "responses",
  providerId: "provider-a",
  modelId: "model-a",
  compactProviderId: "provider-compact",
  compactModelId: "model-compact",
  threshold: 20,
  limit: 100,
};
const registration = {
  workspacePath: workspace.workspacePath,
  ownerId: "plugin-a",
  ownerEpoch: "epoch-1",
  revision: 1,
  policy,
};

interface RecordedRequest {
  method: string;
  params: unknown;
}

function fakeClient() {
  const requests: RecordedRequest[] = [];
  let onCompactionPolicySet: (params: unknown) => Promise<{ applied: boolean }> = async () => ({
    applied: true,
  });
  const disposable = () => ({ dispose: vi.fn() });
  const client = {
    isDisposed: false,
    pluginStartupDegraded: false,
    pendingOperationRequestCount: 0,
    storageStartup: { isWaiting: false, snapshot: null },
    onNotification: vi.fn(disposable),
    onRequest: vi.fn(disposable),
    onRequestTimeout: vi.fn(disposable),
    onPendingRequestsDrained: vi.fn(disposable),
    onClose: vi.fn(disposable),
    respond: vi.fn(async () => undefined),
    respondError: vi.fn(async () => undefined),
    request: vi.fn(async (method: string, params: unknown) => {
      requests.push({ method, params });
      if (method === zcodeProtocolMethods.runtimeCapabilities) {
        return { requestCompactionPolicy: true, worktreeCwd: true };
      }
      if (method === V4_METHODS.compactionPolicySet) {
        return onCompactionPolicySet(params);
      }
      throw new Error(`Unexpected protocol method: ${method}`);
    }),
  };
  return {
    client: client as unknown as ZCodeProtocolClient,
    raw: client,
    requests,
    policyRequests: () => requests.filter((request) => request.method === V4_METHODS.compactionPolicySet),
    setCompactionResult(next: (params: unknown) => Promise<{ applied: boolean }>) {
      onCompactionPolicySet = next;
    },
  };
}

const services: Array<ReturnType<typeof createZCodeAgentService>> = [];

function readWorktreeSupport(
  service: ReturnType<typeof createZCodeAgentService>,
  target: typeof workspace,
) {
  if (!service.supportsWorktreeCwd) throw new Error("worktree support probe is unavailable");
  return service.supportsWorktreeCwd(target);
}

function createService() {
  const service = createZCodeAgentService({
    modelSelectionReadinessSource: {
      getView: async () =>
        ({
          revision: "ready-1",
          providers: [{ providerId: "provider-a", models: [{ modelId: "model-a" }] }],
        }) as never,
    },
  });
  services.push(service);
  return service;
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.disposeAllAndWait()));
  vi.clearAllMocks();
  processManager.isSharedRuntime.mockReturnValue(false);
});

describe("ZCode agent compaction policy restart replay", () => {
  it("replays the last applied full registration before model readiness and isolates workspaces", async () => {
    const oldClient = fakeClient();
    processManager.getClient.mockReturnValue(oldClient.client);
    const service = createService();

    expect(await service.setCompactionPolicy(registration)).toEqual({ applied: true });
    oldClient.setCompactionResult(async () => ({ applied: false }));
    expect(
      await service.setCompactionPolicy({
        ...registration,
        revision: 2,
        policy: { ...policy, threshold: 30 },
      }),
    ).toEqual({ applied: false });

    const newClient = fakeClient();
    const replayResult = Promise.withResolvers<{ applied: boolean }>();
    const replayStarted = Promise.withResolvers<void>();
    newClient.setCompactionResult(() => {
      replayStarted.resolve();
      return replayResult.promise;
    });
    oldClient.raw.isDisposed = true;
    processManager.getClient.mockReturnValue(newClient.client);

    const ready = readWorktreeSupport(service, workspace);
    await replayStarted.promise;
    expect(processManager.markReady).not.toHaveBeenCalled();
    expect(newClient.policyRequests()).toHaveLength(1);
    expect(newClient.policyRequests()[0]).toMatchObject({
      method: V4_METHODS.compactionPolicySet,
      params: {
        ownerId: registration.ownerId,
        ownerEpoch: registration.ownerEpoch,
        revision: 1,
        policy,
        workspace: {
          workspacePath: workspace.workspacePath,
          workspaceKey: workspace.workspacePath,
        },
      },
    });
    expect(oldClient.policyRequests()).toHaveLength(2);

    replayResult.resolve({ applied: true });
    await expect(ready).resolves.toBe(true);
    expect(processManager.markReady).toHaveBeenCalledTimes(1);

    await expect(readWorktreeSupport(service, otherWorkspace)).resolves.toBe(true);
    expect(newClient.policyRequests()).toHaveLength(1);
    expect(newClient.requests.at(-1)).toMatchObject({
      method: zcodeProtocolMethods.runtimeCapabilities,
    });
  });

  it("fails closed when replay RPC fails and retries the cached registration on the next client", async () => {
    const oldClient = fakeClient();
    processManager.getClient.mockReturnValue(oldClient.client);
    const service = createService();
    await service.setCompactionPolicy(registration);

    const failedClient = fakeClient();
    failedClient.setCompactionResult(async () => {
      throw new Error("replay IPC failed");
    });
    oldClient.raw.isDisposed = true;
    processManager.getClient.mockReturnValue(failedClient.client);

    await expect(readWorktreeSupport(service, workspace)).rejects.toThrow("replay IPC failed");
    expect(processManager.markReady).not.toHaveBeenCalled();

    const retryClient = fakeClient();
    processManager.getClient.mockReturnValue(retryClient.client);
    await expect(readWorktreeSupport(service, workspace)).resolves.toBe(true);
    expect(retryClient.policyRequests()).toHaveLength(1);
    expect(retryClient.policyRequests()[0]?.params).toMatchObject({
      ownerId: registration.ownerId,
      ownerEpoch: registration.ownerEpoch,
      revision: registration.revision,
      policy,
    });
  });

  it("does not cache applied:false and removes the cache only for an applied null", async () => {
    const oldClient = fakeClient();
    processManager.getClient.mockReturnValue(oldClient.client);
    const service = createService();
    await service.setCompactionPolicy(registration);

    oldClient.setCompactionResult(async () => ({ applied: false }));
    await expect(
      service.setCompactionPolicy({ ...registration, revision: 2, policy: null }),
    ).resolves.toEqual({ applied: false });

    const replayClient = fakeClient();
    oldClient.raw.isDisposed = true;
    processManager.getClient.mockReturnValue(replayClient.client);
    await readWorktreeSupport(service, workspace);
    expect(replayClient.policyRequests()).toHaveLength(1);

    await expect(
      service.setCompactionPolicy({ ...registration, revision: 3, policy: null }),
    ).resolves.toEqual({ applied: true });

    const afterRetirementClient = fakeClient();
    replayClient.raw.isDisposed = true;
    processManager.getClient.mockReturnValue(afterRetirementClient.client);
    await readWorktreeSupport(service, workspace);
    expect(afterRetirementClient.policyRequests()).toHaveLength(0);
  });
});
