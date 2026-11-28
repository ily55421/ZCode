import { describe, expect, it } from "vitest";
import { zcodeRuntimeCapabilitiesSchema } from "@zcode/shared";
import type { CompactionStatus, RequestCompactionPolicy } from "@zcode/shared/zcode-protocol-v4";
import {
  CompactionStatusSchema,
  requestCompactionPolicyAdapterId,
  RequestCompactionPolicySchema,
  SetCompactionPolicyParamsSchema,
  SetCompactionPolicyResultSchema,
  V4_METHODS,
} from "@zcode/shared/zcode-protocol-v4";
import {
  createRequestCompactionPolicyController,
  getConversationCompactionStatus,
  setConversationCompactionPolicy,
  type RequestCompactionRuntime,
} from "../src/request-compaction-policy/index.js";

const workspace = { workspaceKey: "workspace-a", workspacePath: "/workspace/a" };
const otherWorkspace = { workspaceKey: "workspace-b", workspacePath: "/workspace/b" };
const policy: RequestCompactionPolicy = {
  client: "zcode",
  protocol: "responses",
  providerId: "main",
  modelId: "gpt/primary",
  compactProviderId: "summary",
  compactModelId: "compact-model",
  threshold: 90,
  limit: 100,
};

function runtime(sessionId: string) {
  let current: RequestCompactionPolicy | null = null;
  const calls: Array<RequestCompactionPolicy | null> = [];
  const value: RequestCompactionRuntime = {
    setRequestCompactionPolicy(next) {
      current = next;
      calls.push(next);
    },
    getRequestCompactionStatus(): CompactionStatus {
      return {
        sessionId,
        phase: current ? "ready" : "disabled",
        count: 3,
        ...(current
          ? {
              threshold: current.threshold,
              limit: current.limit,
              protocol: requestCompactionPolicyAdapterId(current.protocol),
              target: { providerId: current.providerId, modelId: current.modelId },
              compactTarget: {
                providerId: current.compactProviderId,
                modelId: current.compactModelId,
              },
            }
          : {}),
        revision: calls.length,
      };
    },
  };
  return { value, calls, current: () => current };
}

describe("request compaction wire schemas", () => {
  it.each([
    { protocol: "responses", adapter: "openai-responses" },
    { protocol: "chat-completions", adapter: "openai-chat-completions" },
  ] as const)("accepts $protocol and maps it to $adapter", ({ protocol, adapter }) => {
    const parsed = RequestCompactionPolicySchema.parse({ ...policy, protocol });
    expect(requestCompactionPolicyAdapterId(parsed.protocol)).toBe(adapter);
    expect(
      SetCompactionPolicyParamsSchema.parse({
        workspace,
        ownerId: "owner",
        ownerEpoch: "epoch-1",
        revision: 0,
        policy: parsed,
      }),
    ).toEqual({
      workspace,
      ownerId: "owner",
      ownerEpoch: "epoch-1",
      revision: 0,
      policy: parsed,
    });
    expect(SetCompactionPolicyResultSchema.parse({ applied: true })).toEqual({ applied: true });
  });

  it("rejects adapter ids in policies, unknown fields, and invalid thresholds", () => {
    expect(() =>
      RequestCompactionPolicySchema.parse({ ...policy, protocol: "openai-responses" }),
    ).toThrow();
    expect(() => RequestCompactionPolicySchema.parse({ ...policy, extra: true })).toThrow();
    expect(() => RequestCompactionPolicySchema.parse({ ...policy, threshold: 100 })).toThrow();
    expect(() => RequestCompactionPolicySchema.parse({ ...policy, limit: 101 })).toThrow();
  });

  it("preserves actual protocol and both model targets in status", () => {
    const status: CompactionStatus = {
      sessionId: "session-a",
      phase: "unmatched",
      count: 3,
      threshold: policy.threshold,
      limit: policy.limit,
      reason: "effective provider protocol does not match policy",
      revision: 4,
      protocol: "openai-chat-completions",
      target: { providerId: policy.providerId, modelId: policy.modelId },
      compactTarget: {
        providerId: policy.compactProviderId,
        modelId: policy.compactModelId,
      },
    };
    expect(CompactionStatusSchema.parse(status)).toEqual(status);
    expect(() =>
      CompactionStatusSchema.parse({ ...status, protocol: "chat-completions" }),
    ).toThrow();
  });

  it("exports the methods and capability used by hosts", () => {
    expect(V4_METHODS.compactionPolicySet).toBe("v4/compactionPolicy/set");
    expect(V4_METHODS.conversationCompactionStatus).toBe("v4/conversation/compactionStatus");
    expect(zcodeRuntimeCapabilitiesSchema.parse({ requestCompactionPolicy: true })).toEqual({
      requestCompactionPolicy: true,
    });
  });
});

describe("request compaction policy registry", () => {
  it("isolates logical workspaces sharing the CLI and applies policy to new runtimes", () => {
    const controller = createRequestCompactionPolicyController();
    const first = runtime("session-a");
    controller.registerRuntime({ workspaceKey: workspace.workspaceKey, runtime: first.value });
    controller.registerRuntime({
      workspaceKey: otherWorkspace.workspaceKey,
      runtime: runtime("session-b").value,
    });
    expect(
      controller.set(workspace, { ownerId: "owner", ownerEpoch: "epoch-1", revision: 0, policy }),
    ).toEqual({ applied: true });
    const resumed = runtime("session-a-resumed");
    const resumedEntry = { workspaceKey: workspace.workspaceKey, runtime: resumed.value };
    controller.registerRuntime(resumedEntry);
    expect(first.current()).toEqual(policy);
    expect(resumed.current()).toEqual(policy);
    expect(controller.status(otherWorkspace, "session-b")?.phase).toBe("disabled");
    expect(controller.status(otherWorkspace, "session-a")).toBeNull();
    controller.unregisterRuntime(resumedEntry);
    expect(controller.status(workspace, "session-a-resumed")).toBeNull();
    expect(first.current()).toEqual(policy);
  });

  it("makes duplicate revisions idempotent and rejects conflicting or stale writes", () => {
    const controller = createRequestCompactionPolicyController();
    const entry = { workspaceKey: workspace.workspaceKey, runtime: runtime("session-a").value };
    controller.registerRuntime(entry);
    const registration = { ownerId: "owner", ownerEpoch: "epoch-1", revision: 0, policy };
    expect(controller.set(workspace, registration)).toEqual({ applied: true });
    expect(controller.set(workspace, registration)).toEqual({ applied: true });
    expect(entry.runtime.getRequestCompactionStatus().revision).toBe(2);
    expect(
      controller.set(workspace, { ...registration, policy: { ...policy, threshold: 80 } }),
    ).toEqual({ applied: false });
    expect(
      controller.set(workspace, { ...registration, ownerEpoch: "stale", revision: 0 }),
    ).toEqual({ applied: false });
    expect(controller.set(workspace, { ...registration, revision: 2, policy: null })).toEqual({
      applied: true,
    });
    expect(entry.runtime.getRequestCompactionStatus().phase).toBe("disabled");
  });

  it("retires an epoch on null and never lets late writes or stale revisions resurrect it", () => {
    const controller = createRequestCompactionPolicyController();
    const entry = { workspaceKey: workspace.workspaceKey, runtime: runtime("session-a").value };
    controller.registerRuntime(entry);
    const registration = { ownerId: "owner", ownerEpoch: "epoch-1", revision: 0, policy };
    controller.set(workspace, registration);
    expect(controller.set(workspace, { ...registration, revision: 1, policy: null })).toEqual({
      applied: true,
    });
    expect(controller.set(workspace, registration)).toEqual({ applied: false });
    expect(controller.set(workspace, { ...registration, revision: 1 })).toEqual({ applied: false });
    expect(controller.set(workspace, { ...registration, revision: 1 })).toEqual({ applied: false });
    expect(
      controller.set(workspace, { ...registration, ownerEpoch: "epoch-2", revision: 1 }),
    ).toEqual({ applied: true });
    expect(entry.runtime.getRequestCompactionStatus().phase).toBe("ready");
    const next = runtime("session-a-next");
    controller.registerRuntime({ workspaceKey: workspace.workspaceKey, runtime: next.value });
    expect(next.current()).toEqual(policy);
  });

  it("rejects another owner until the current owner explicitly clears its policy", () => {
    const controller = createRequestCompactionPolicyController();
    const entry = { workspaceKey: workspace.workspaceKey, runtime: runtime("session-a").value };
    controller.registerRuntime(entry);
    controller.set(workspace, { ownerId: "first", ownerEpoch: "one", revision: 0, policy });
    expect(
      controller.set(workspace, {
        ownerId: "second",
        ownerEpoch: "two",
        revision: 0,
        policy: { ...policy, threshold: 80 },
      }),
    ).toEqual({ applied: false });
    expect(entry.runtime.getRequestCompactionStatus().threshold).toBe(90);
    expect(
      controller.set(workspace, { ownerId: "first", ownerEpoch: "one", revision: 1, policy: null }),
    ).toEqual({ applied: true });
    expect(
      controller.set(workspace, {
        ownerId: "second",
        ownerEpoch: "two",
        revision: 0,
        policy: { ...policy, threshold: 80 },
      }),
    ).toEqual({ applied: true });
    expect(entry.runtime.getRequestCompactionStatus().threshold).toBe(80);
    expect(
      controller.set(workspace, {
        ownerId: "second",
        ownerEpoch: "two",
        revision: 1,
        policy: null,
      }),
    ).toEqual({ applied: true });
    // 旧 owner 在另一 owner 也已退休后迟到的高修订写入仍然不能复活。
    expect(
      controller.set(workspace, { ownerId: "first", ownerEpoch: "one", revision: 2, policy }),
    ).toEqual({ applied: false });
    expect(
      controller.set(workspace, { ownerId: "first", ownerEpoch: "one", revision: 2, policy: null }),
    ).toEqual({ applied: false });
    expect(entry.runtime.getRequestCompactionStatus().phase).toBe("disabled");
  });
});

describe("request compaction protocol handlers", () => {
  it.each([
    { protocol: "responses", adapter: "openai-responses" },
    { protocol: "chat-completions", adapter: "openai-chat-completions" },
  ] as const)(
    "routes $protocol writes and existing-only status by the explicit logical workspace",
    ({ protocol, adapter }) => {
      const controller = createRequestCompactionPolicyController();
      const entry = { workspaceKey: workspace.workspaceKey, runtime: runtime("session-a").value };
      controller.registerRuntime(entry);
      const context = {
        requestCompactionPolicies: controller,
        sessions: new Map([["session-a", { workspace }]]),
        defaultWorkspace: otherWorkspace,
      };
      expect(
        setConversationCompactionPolicy(context, {
          workspace,
          ownerId: "owner",
          ownerEpoch: "epoch-1",
          revision: 0,
          policy: { ...policy, protocol },
        }),
      ).toEqual({ applied: true });
      expect(
        getConversationCompactionStatus(context, { workspace, sessionId: "session-a" }),
      ).toMatchObject({
        phase: "ready",
        protocol: adapter,
        target: { providerId: policy.providerId, modelId: policy.modelId },
        compactTarget: {
          providerId: policy.compactProviderId,
          modelId: policy.compactModelId,
        },
      });
      expect(
        getConversationCompactionStatus(
          { ...context, contextRevision: () => 42 },
          {
            workspace,
            sessionId: "session-a",
          },
        )?.revision,
      ).toBe(42);
      expect(getConversationCompactionStatus(context, { sessionId: "session-a" })).toBeNull();
      expect(
        getConversationCompactionStatus(context, {
          workspace: otherWorkspace,
          sessionId: "missing",
        }),
      ).toBeNull();
    },
  );

  it("rejects invalid policy payloads and missing controllers", () => {
    const context = {
      requestCompactionPolicies: createRequestCompactionPolicyController(),
      sessions: new Map(),
      defaultWorkspace: workspace,
    };
    expect(() =>
      setConversationCompactionPolicy(context, {
        ownerId: "owner",
        ownerEpoch: "epoch",
        revision: 0,
        policy: { ...policy, threshold: 100 },
      }),
    ).toThrow();
    expect(() =>
      setConversationCompactionPolicy(
        { ...context, requestCompactionPolicies: undefined },
        {
          ownerId: "owner",
          ownerEpoch: "epoch",
          revision: 0,
          policy,
        },
      ),
    ).toThrow("controller is unavailable");
  });
});
