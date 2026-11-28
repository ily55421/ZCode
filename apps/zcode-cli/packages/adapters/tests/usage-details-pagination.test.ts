import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProjectId, createSessionId } from "@zcode/contracts";
import type { AppUsageDetailsQueryInput } from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/index.js";

const DAY = 86_400_000;
const SESSION_COUNT = 4;
const INITIAL_TOKENS = 10;
const LATE_TOKENS = 1_000;

describe("App Usage stable detail pagination", () => {
  it.each(["project", "session"] as const)(
    "does not skip unread %s rows when an earlier request completes between pages",
    async (level) => {
      const root = await mkdtemp(join(tmpdir(), "zcode-usage-pagination-"));
      const store = await createSqliteSessionStore({ dbPath: join(root, "db.sqlite") });
      const sessions = new Map<string, ReturnType<typeof createSessionId>>();
      const request: AppUsageDetailsQueryInput = {
        range: "all",
        timeZone: "UTC",
        since: 0,
        until: DAY,
        providerId: "provider",
        modelId: "model",
        limit: 1,
      };
      try {
        for (let index = 0; index < SESSION_COUNT; index++) {
          const label = `pagination-${index}`;
          const sessionID = createSessionId(label);
          sessions.set(label, sessionID);
          await store.createSession({
            id: sessionID,
            projectID: createProjectId(level === "session" ? "shared" : label),
            slug: label,
            directory: join(root, label),
            title: label,
            version: "1",
          });
          await store.recordModelUsage({
            id: label,
            logicalRequestId: label,
            sessionID,
            querySource: "main_turn",
            providerId: "provider",
            modelId: "model",
            status: "completed",
            startedAt: 1,
            inputTokens: INITIAL_TOKENS,
          });
        }
        if (level === "session") {
          const projects = await store.queryAppUsageDetails(request);
          request.projectKey = projects.items[0].key;
        }
        const baseline = await store.queryAppUsageDetails({ ...request, limit: SESSION_COUNT });
        const first = await store.queryAppUsageDetails(request);
        expect(first.nextCursor).not.toBeNull();
        const unread = baseline.items[1];
        const sessionID = sessions.get(unread.label!)!;
        expect(sessionID).toBeDefined();
        // startedAt 仍在冻结窗口内；迟完成的调用会让未读项超过旧 Token 排序边界。
        await store.recordModelUsage({
          id: "late-completion",
          logicalRequestId: "late-completion",
          sessionID,
          querySource: "main_turn",
          providerId: "provider",
          modelId: "model",
          status: "completed",
          startedAt: request.until - 1,
          inputTokens: LATE_TOKENS,
        });
        const items = [...first.items];
        let cursor = first.nextCursor;
        while (cursor) {
          const page = await store.queryAppUsageDetails({ ...request, cursor });
          items.push(...page.items);
          cursor = page.nextCursor;
          expect(items.length).toBeLessThanOrEqual(SESSION_COUNT);
        }
        expect(items.map((item) => item.key)).toEqual(baseline.items.map((item) => item.key));
        expect(new Set(items.map((item) => item.key)).size).toBe(SESSION_COUNT);
        expect(items.find((item) => item.key === unread.key)?.totalTokens).toBe(
          INITIAL_TOKENS + LATE_TOKENS,
        );
      } finally {
        store.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
