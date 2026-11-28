import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import {
  getExtensionLogsInputSchema,
  type ExtensionLogEntry,
  type ExtensionLogsSnapshot,
  type ExtensionWindowToMainMessage,
  type MainToExtensionWindowMessage,
} from "@zcode/shared/extension-host";

/** Main owns the buffer; Window Host only forwards batches and pairs snapshot requests. */
export function createExtensionLogRelay(deps: {
  postToMain(message: ExtensionWindowToMainMessage): void;
  disposed(): boolean;
}) {
  const logs = new Emitter<ExtensionLogEntry[]>();
  const requests = new Map<
    string,
    { resolve(snapshot: ExtensionLogsSnapshot): void; reject(error: Error): void }
  >();
  return {
    get(input?: { sinceSeq?: number }): Promise<ExtensionLogsSnapshot> {
      const parsed = getExtensionLogsInputSchema.parse(input ?? {});
      if (deps.disposed()) return Promise.reject(new Error("extensions service disposed"));
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        try {
          deps.postToMain({ type: "extension-host/logs-request", requestId, ...parsed });
        } catch (error) {
          requests.delete(requestId);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    onDynamicLogs: () => logs.event,
    receive(
      message: MainToExtensionWindowMessage,
    ): message is Extract<
      MainToExtensionWindowMessage,
      { type: "extension-host/logs" | "extension-host/logs-snapshot" }
    > {
      if (message.type === "extension-host/logs") {
        logs.fire(message.entries);
        return true;
      }
      if (message.type === "extension-host/logs-snapshot") {
        const request = requests.get(message.requestId);
        if (!request) return true;
        requests.delete(message.requestId);
        request.resolve({ entries: message.entries, lastSeq: message.lastSeq });
        return true;
      }
      return false;
    },
    dispose() {
      for (const request of requests.values()) request.reject(new Error("extensions service disposed"));
      requests.clear();
      logs.dispose();
    },
  };
}
