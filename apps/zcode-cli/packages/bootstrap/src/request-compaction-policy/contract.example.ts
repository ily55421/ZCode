import type { RequestCompactionPolicyController, RequestCompactionRuntime } from "./contract.js";

export function registerExampleRuntime(
  controller: RequestCompactionPolicyController,
  runtime: RequestCompactionRuntime,
) {
  controller.registerRuntime({ workspaceKey: "example-workspace", runtime });
  return () => controller.unregisterRuntime({ workspaceKey: "example-workspace", runtime });
}
