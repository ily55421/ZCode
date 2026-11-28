import { randomUUID } from "node:crypto";
import type { ContributionSnapshot, ExtensionDeclarations } from "@zcode/shared/extension-host";
import type { CapabilityCallContext } from "#src/extensions/capabilityTypes.js";

interface CompactionBackend {
  reconcile(): Promise<void>;
  clearPlugin(pluginId: string): Promise<void>;
  detach(): Promise<void>;
}

/**
 * Host activation/declaration fence for compaction owners. The backend still owns revision/epoch writes;
 * this adapter only recognizes activation boundaries and user disable/re-enable, never request counts.
 */
export function createCompactionLifecycle(deps: {
  backend(): CompactionBackend;
  /** Current connection/declaration/grant identity; null means the caller is not admissible. */
  current(call: CapabilityCallContext): string | null;
}) {
  const suspended = new Set<string>();
  const activations = new Map<string, string>();
  return {
    activation(call: CapabilityCallContext): string | null {
      const current = deps.current(call);
      if (!current || suspended.has(call.pluginId)) return null;
      return JSON.stringify([current, activations.get(call.pluginId)]);
    },
    contribution(next: ContributionSnapshot, previous: ContributionSnapshot | null) {
      if (next.kind !== "snapshot") return;
      for (const plugin of next.extensions) {
        const before = previous?.extensions.find((entry) => entry.pluginId === plugin.pluginId)?.state;
        if (plugin.state === "activating" && before !== "activating") {
          activations.set(plugin.pluginId, randomUUID());
        }
      }
      void deps.backend().reconcile();
    },
    declarations(next: ExtensionDeclarations) {
      for (const pluginId of suspended) {
        if (!next.plugins.some((plugin) => plugin.pluginId === pluginId)) suspended.delete(pluginId);
      }
    },
    disable(pluginId: string) {
      suspended.add(pluginId);
      void deps.backend().clearPlugin(pluginId);
    },
    detach() {
      activations.clear();
      void deps.backend().detach();
    },
  };
}

export type CompactionLifecycle = ReturnType<typeof createCompactionLifecycle>;
