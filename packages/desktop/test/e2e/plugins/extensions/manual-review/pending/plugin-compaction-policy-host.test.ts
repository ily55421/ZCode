// Standalone Host/plugin fixture E2E (no renderer or App business unit test runner).
// Run from repo root: pnpm exec tsx --test packages/desktop/test/e2e/plugins/extensions/manual-review/pending/plugin-compaction-policy-host.test.ts
// Uses real registry/context wrappers and binary RPC over MessageChannel; only CLI transport is a fixture.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { createWindowHostExtensions } from "@zcode/services/node";
import { createZCodeAgentConnectionScope, type IZCodeAgentService } from "@zcode/services";
import { buildRemoteWorkspaceIdentity } from "@zcode/shared";
import type { MessagePortLike, MessagePortPayload } from "@zcode/rpc";
import { CapabilityClient } from "#src/extension-host/capabilityClient.js";
import { ExtensionRegistry } from "#src/extension-host/registry.js";
import { ViewHost } from "#src/extension-host/viewHost.js";
import { connectWindowHost } from "#src/extension-host/windowConnection.js";

const pluginId = "e2e-compaction@inline";
const policy = { client: "zcode", protocol: "responses", providerId: "provider", modelId: "main", compactProviderId: "provider", compactModelId: "compact", threshold: 80, limit: 100 } as const;
function wrapPort(port: MessagePort): MessagePortLike {
  return {
    addEventListener: (_type, listener) => port.on("message", (data: MessagePortPayload) => listener({ data })),
    removeEventListener: () => {},
    postMessage: (message) => port.postMessage(message), start: () => port.start(), close: () => port.close(),
  };
}

test("compaction policy crosses the extension gateway and retires lifecycle owners", { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-compaction-host-"));
  const pluginRoot = join(root, "plugin");
  const dataPath = join(root, "plugin-data");
  const workspace = { workspacePath: join(root, "workspace") };
  await mkdir(pluginRoot); await mkdir(dataPath); await mkdir(workspace.workspacePath);
  await cp(new URL("../../../../fixtures/fs/plugins/plugin-compaction-policy/extension.mjs", import.meta.url), join(pluginRoot, "extension.mjs"));
  await mkdir(join(pluginRoot, ".zcode-plugin"));
  await writeFile(join(pluginRoot, ".zcode-plugin", "plugin.json"), JSON.stringify({
    name: "e2e-compaction", version: "1.0.0",
    extension: { engines: { zcode: "^1.5.0" }, main: "./extension.mjs", activationEvents: ["onCommand:probe"], grants: ["sessions.write"], contributes: { commands: [{ id: "probe", title: "Probe" }] } },
  }));
  let enabled = true;
  const writes: Array<Parameters<IZCodeAgentService["setCompactionPolicy"]>[0]> = [];
  let pendingWrite: { started: Promise<void>; start(): void; release: Promise<void>; finish(): void } | undefined;
  const active = new Map<string, string>();
  const retired = new Set<string>();
  const agent = {
    async setCompactionPolicy(input: Parameters<IZCodeAgentService["setCompactionPolicy"]>[0]) {
      writes.push(input);
      if (input.policy && pendingWrite) {
        const pending = pendingWrite; pendingWrite = undefined;
        pending.start(); await pending.release;
      }
      if (input.policy === null) { retired.add(input.ownerEpoch); active.delete(input.ownerId); }
      else {
        assert(!retired.has(input.ownerEpoch), "a retired epoch must never be reused");
        active.set(input.ownerId, input.ownerEpoch);
      }
      return { applied: true };
    },
    async getCompactionStatus(input: { sessionId: string }) { return { sessionId: input.sessionId, phase: active.size ? "ready" : "disabled", count: 3, revision: 4 }; },
  } as unknown as IZCodeAgentService;
  const host = createWindowHostExtensions({
    agent, inventoryWorkspacePath: workspace.workspacePath, dataDir: join(root, "extensions"),
    pluginManagement: {
      async listPlugins() { return { plugins: enabled ? [{ id: pluginId, name: "e2e-compaction", version: "1.0.0", rootPath: pluginRoot, dataPath, enabled: true, enabledSource: "user" }] : [] } as never; },
      async configurePlugin() { throw new Error("not used"); },
    },
    projects: { async readProjects() { return []; }, async saveProject() { throw new Error("not used"); } } as never,
    userOptionsReader: undefined, appControl: undefined, postToMain() {},
  });
  const ports = new MessageChannel();
  const capabilities = new CapabilityClient();
  const registry = new ExtensionRegistry(1, capabilities, new ViewHost(), () => {});
  const extensionPort = {
    on(_type: string, listener: (event: { data: MessagePortPayload }) => void) { ports.port2.on("message", (data: MessagePortPayload) => listener({ data })); },
    off() {},
    once(_type: string, listener: () => void) { ports.port2.once("close", listener); },
    postMessage(data: MessagePortPayload) { ports.port2.postMessage(data); },
    start() { ports.port2.start(); },
    close() { ports.port2.close(); },
  };
  const extension = connectWindowHost({ port: extensionPort as never, gen: 1, registry, views: new ViewHost(), capabilities, onClosed() {} });
  host.receiveControl({ type: "extension-host/pair", gen: 1 }, { port: wrapPort(ports.port1), onClose: (listener) => ports.port1.on("close", listener) });
  const staticsReady = new Promise<void>((resolve) => {
    const subscription = host.service.onDynamicContributions()((message) => {
      if (message.kind === "static" && message.table.plugins.length) { resolve(); queueMicrotask(() => subscription.dispose()); }
    });
  });
  host.announceReady();
  const probe = async (method: string, input: unknown) => {
    await writeFile(join(dataPath, "request.json"), JSON.stringify({ method, input }));
    await host.service.executeCommand({ commandId: `${pluginId}/probe`, scope: { kind: "app" } });
    return JSON.parse(await readFile(join(dataPath, "result.json"), "utf8"));
  };
  try {
    await staticsReady;
    await host.service.reportWorkbench({ sessions: [{ sessionId: "session", workspace, isDraft: false, focused: true }] });
    // Command activation synchronizes declarations and gives a real ExtensionContext to the fixture plugin.
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy }), { error: "not-granted" });
    assert.equal(writes.length, 0);
    await host.grantsService.grant({ pluginId, grants: ["sessions.write"] });
    const remote = { ...workspace, workspaceIdentity: buildRemoteWorkspaceIdentity(workspace.workspacePath, { kind: "ssh", host: "fixture.invalid", username: "fixture" }) };
    await host.service.reportWorkbench({ sessions: [
      { sessionId: "session", workspace, isDraft: false, focused: true },
      { sessionId: "remote-session", workspace: remote, isDraft: false, focused: false },
    ] });
    assert.deepEqual(await probe("setCompactionPolicy", { workspace: remote, revision: 1, policy }), { error: "forbidden" });
    assert.deepEqual(await probe("getCompactionStatus", { sessionId: "remote-session" }), { value: null });
    const scoped = createZCodeAgentConnectionScope(agent, { connectionId: "fixture-ui", clientMode: "desktop-continuous" });
    await assert.rejects(scoped.service.setCompactionPolicy({ ...workspace, ownerId: "forged", ownerEpoch: "forged", revision: 1, policy }), /hostOnly/);
    await scoped.dispose();
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy, ownerId: "forged" }), { error: "invalid-input" });
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy: { ...policy, threshold: 100 } }), { error: "invalid-input" });
    assert.deepEqual(await probe("setCompactionPolicy", { workspace: { workspacePath: join(root, "unreported") }, revision: 1, policy }), { error: "forbidden" });
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy }), { value: { applied: true } });
    const epoch = writes.at(-1)!.ownerEpoch;
    assert.equal(writes.at(-1)!.ownerId, pluginId);
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy }), { value: { applied: true } });
    assert.deepEqual(await probe("setCompactionPolicy", { workspace, revision: 1, policy: { ...policy, threshold: 81 } }), { value: { applied: false } });
    assert.equal((await probe("getCompactionStatus", { sessionId: "session" })).value.phase, "ready");
    assert.deepEqual(await probe("getCompactionStatus", { sessionId: "unknown" }), { value: null });
    await probe("setCompactionPolicy", { workspace, revision: 2, policy: null });
    await probe("setCompactionPolicy", { workspace, revision: 3, policy });
    assert.notEqual(writes.at(-1)!.ownerEpoch, epoch, "settings disable/enable rotates the retired epoch");

    let start!: () => void; let finish!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const release = new Promise<void>((resolve) => { finish = resolve; });
    pendingWrite = { started, start, release, finish };
    const late = probe("setCompactionPolicy", { workspace, revision: 4, policy });
    await started;
    const revoking = host.grantsService.revoke({ pluginId });
    // Wait for the authoritative grants event before releasing the admitted runtime write.
    await new Promise<void>((resolve) => {
      const subscription = host.grantsService.onDynamicGrants()((snapshot) => {
        if (snapshot.plugins.find((plugin) => plugin.pluginId === pluginId)?.status === "needs-consent") { resolve(); queueMicrotask(() => subscription.dispose()); }
      });
    });
    finish();
    assert.deepEqual(await late, { error: "cancelled" });
    await revoking;
    assert.equal(active.size, 0, "revoke retires the epoch after the admitted write");
    assert.equal(writes.at(-1)!.policy, null);

    await host.grantsService.grant({ pluginId, grants: ["sessions.write"] });
    await probe("setCompactionPolicy", { workspace, revision: 5, policy });
    enabled = false;
    host.refreshInventory({ action: "disable", pluginId, scope: "user" } as never);
    // FIFO command acts as the RPC boundary after declaration removal/cleanup.
    await registry.setDeclarations({ plugins: [] });
    await host.grantsService.revoke({ pluginId });
    assert.equal(active.size, 0);
    assert.equal(writes.at(-1)!.policy, null);

    const enabledAgain = new Promise<void>((resolve) => {
      const subscription = host.service.onDynamicContributions()((message) => {
        if (message.kind === "static" && message.table.plugins.length) { resolve(); queueMicrotask(() => subscription.dispose()); }
      });
    });
    enabled = true;
    host.refreshInventory({ action: "enable", pluginId, scope: "user" } as never);
    await enabledAgain;
    await host.grantsService.grant({ pluginId, grants: ["sessions.write"] });
    await probe("setCompactionPolicy", { workspace, revision: 0, policy });
    assert.equal(active.size, 1, "user re-enable permits a new activation and revision zero");
    host.receiveControl({ type: "extension-host/status", status: { state: "stopped", gen: 1, reason: "fixture detach" } });
    await host.grantsService.revoke({ pluginId });
    assert.equal(active.size, 0, "host detach retires a live owner");
  } finally {
    host.dispose(); extension.dispose();
    await registry.deactivateAll(1000);
    ports.port1.close(); ports.port2.close();
    await rm(root, { recursive: true, force: true });
  }
});
