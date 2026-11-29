import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  createToolCallId,
  createTraceId,
  createTurnId,
} from "@zcode/contracts";
import type { AppUsageDetailsQueryInput } from "@zcode/contracts";
import {
  queryAppUsage,
  queryAppUsageDetails,
} from "../src/storage/session-store/repositories/usage.js";
import { createSqliteSessionStore } from "../src/storage/index.js";
import { createNodeLoggerFactory, flushLocalLogs } from "../src/logging/index.js";
import { createRootTraceContext, runWithContextAsync } from "@zcode/contracts";

const DAY = 24 * 60 * 60 * 1000;

describe("upsertToolUsage", () => {
  it("persists a safe actual SQLite write phase and preserves reopen/idempotency", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-sqlite-observation-"));
    const logDir = join(root, "logs");
    const dbPath = join(root, "private-database.sqlite");
    const logger = createNodeLoggerFactory({ logDir }).createLogger("test.sqlite");
    const trace = createRootTraceContext();
    const store = await createSqliteSessionStore({ dbPath, logger });
    try {
      const record = {
        id: "observed-write",
        sessionID: createSessionId("observed-write"),
        toolCallID: createToolCallId("observed-tool"),
        toolName: "Read",
        status: "completed" as const,
        startedAt: 1,
        traceID: trace.traceId,
      };
      // usage 保留真实外键约束；观测 fixture 也必须先创建所属 session。
      await store.createSession({
        id: record.sessionID,
        projectID: createProjectId("observed-project"),
        slug: "observed",
        directory: root,
        title: "private-title",
        version: "1",
      });
      await runWithContextAsync(trace, async () => {
        await store.upsertToolUsage(record);
        await store.upsertToolUsage(record);
      });
      await store.close();
      const db = new DatabaseSync(dbPath);
      try {
        expect(
          db.prepare("select count(*) as count from tool_usage where id = ?").get(record.id),
        ).toEqual({ count: 1 });
      } finally {
        db.close();
      }
      await expect(store.upsertToolUsage(record)).rejects.toBeDefined();
      await flushLocalLogs();
      const logs = (
        await Promise.all(
          (await readdir(logDir)).map((name) => readFile(join(logDir, name), "utf8")),
        )
      ).join("");
      const phases = logs
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === "io.sqlite.write");
      expect(phases.filter((entry) => entry.status === "completed")).toHaveLength(2);
      expect(phases.filter((entry) => entry.status === "failed")).toHaveLength(1);
      expect(phases[0]).toMatchObject({
        traceId: trace.traceId,
        toolCallId: record.toolCallID,
        context: { operation: "tool_usage", recordCount: 1 },
      });
      for (const phase of phases) {
        expect(phase.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(phase.context.endedAt)).toBeGreaterThanOrEqual(
          Date.parse(phase.context.startedAt),
        );
      }
      expect(logs).not.toContain("private-database");
    } finally {
      try {
        store.close();
      } catch {
        /* 已关闭的成功路径无需再次关闭 */
      }
      await flushLocalLogs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("observes committed and rolled back message transactions without content", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-message-observation-"));
    const logDir = join(root, "logs");
    const dbPath = join(root, "private-message.sqlite");
    const store = await createSqliteSessionStore({
      dbPath,
      logger: createNodeLoggerFactory({ logDir }).createLogger("test.sqlite"),
    });
    const sessionID = createSessionId("message-owner");
    const messageID = createMessageId("message-observed");
    const trace = createRootTraceContext({ attributes: { private: "private-attribute" } });
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("message-project"),
        slug: "observed",
        directory: root,
        title: "private-title",
        version: "1",
      });
      const info = {
        id: messageID,
        sessionID,
        role: "user" as const,
        time: { created: 1 },
        agent: "build",
      };
      const part = {
        id: createPartId("part-observed"),
        sessionID,
        messageID,
        type: "text" as const,
        text: "private-message-body",
      };
      await runWithContextAsync(trace, async () => {
        await store.saveMessage(info);
        await store.savePart(part);
        await store.commitMessageBundle!({ sessionID, messages: [{ info, parts: [part] }] });
        // BigInt 在事务内序列化失败，前面写入的 message 也必须随原事务回滚。
        await expect(
          store.commitMessageBundle!({
            sessionID,
            messages: [
              {
                info: { ...info, id: createMessageId("rolled-back") },
                parts: [
                  {
                    ...part,
                    id: createPartId("invalid-part"),
                    messageID: createMessageId("rolled-back"),
                    metadata: { invalid: 1n },
                  },
                ],
              },
            ],
          }),
        ).rejects.toThrow(/BigInt/);
      });
      store.close();
      const db = new DatabaseSync(dbPath);
      try {
        expect(db.prepare("select count(*) as count from message").get()).toEqual({ count: 1 });
      } finally {
        db.close();
      }
      await flushLocalLogs();
      const logs = (
        await Promise.all(
          (await readdir(logDir)).map((name) => readFile(join(logDir, name), "utf8")),
        )
      ).join("");
      const phases = logs
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === "io.sqlite.write");
      expect(phases.map((entry) => [entry.context.operation, entry.status])).toEqual([
        ["message", "completed"],
        ["part", "completed"],
        ["message_bundle", "completed"],
        ["message_bundle", "failed"],
      ]);
      expect(phases.every((entry) => entry.traceId === trace.traceId)).toBe(true);
      expect(logs).not.toContain("private-");
    } finally {
      try {
        store.close();
      } catch {
        /* 成功路径已关闭 */
      }
      await flushLocalLogs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves SQLite writes and original failures when the logger throws", async () => {
    const fail = () => {
      throw new Error("logger failed");
    };
    const logger = { info: fail, debug: fail, warn: fail, error: fail, child: () => logger };
    const store = await createSqliteSessionStore({ dbPath: ":memory:", logger });
    const sessionID = createSessionId("logger-owner");
    await store.createSession({
      id: sessionID,
      projectID: createProjectId("logger-project"),
      slug: "observed",
      directory: tmpdir(),
      title: "observed",
      version: "1",
    });
    const record = {
      id: "logger-write",
      sessionID,
      toolCallID: createToolCallId("logger-tool"),
      toolName: "Read",
      status: "completed" as const,
      startedAt: 1,
    };
    try {
      await expect(store.upsertToolUsage(record)).resolves.toBeUndefined();
      await expect(
        store.upsertToolUsage({ ...record, sessionID: createSessionId("missing-owner") }),
      ).rejects.toMatchObject({ code: "ERR_SQLITE_ERROR" });
    } finally {
      store.close();
    }
  });

  it("keeps the earliest coherent observed-output pair, approval facts, and unique counts", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-tool-usage-merge-"));
    const dbPath = join(root, "session.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const db = new DatabaseSync(dbPath);
    const sessionID = createSessionId("usage-merge");
    const tool = (id: string, startedAt: number) => ({
      id,
      sessionID,
      toolCallID: createToolCallId(id),
      toolName: "Read",
      status: "running" as const,
      startedAt,
    });

    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("usage-merge"),
        slug: "usage-merge",
        directory: root,
        title: "usage-merge",
        version: "1",
      });

      await store.upsertToolUsage({ ...tool("progress-call", 2_000), approvalStatus: "requested" });
      await store.upsertToolUsage({ ...tool("progress-call", 2_000), approvalStatus: "allowed" });
      await store.upsertToolUsage({
        ...tool("progress-call", 2_000),
        firstOutputAt: 2_600,
        timeToFirstOutputMs: 9_999,
        outputBytes: 12,
      });
      await store.upsertToolUsage({
        ...tool("progress-call", 2_200),
        status: "completed",
        completedAt: 3_000,
        approvalStatus: "none",
      });
      const lateReplay = {
        ...tool("progress-call", 1_800),
        firstOutputAt: 2_400,
        timeToFirstOutputMs: 1,
      };
      await store.upsertToolUsage(lateReplay);
      await store.upsertToolUsage(lateReplay);

      for (const [id, approvalStatus] of [
        ["requested-call", "requested"],
        ["denied-call", "denied"],
      ] as const) {
        await store.upsertToolUsage({ ...tool(id, 4_000), approvalStatus });
        await store.upsertToolUsage({
          ...tool(id, 4_100),
          status: "completed",
          approvalStatus: "none",
        });
      }
      await store.upsertToolUsage({
        ...tool("no-output-call", 5_000),
        status: "completed",
        completedAt: 5_500,
        timeToFirstOutputMs: 500,
      });

      const progress = db
        .prepare(`select status, started_at as startedAt, first_output_at as firstOutputAt,
          time_to_first_output_ms as timeToFirstOutputMs, approval_status as approvalStatus,
          output_bytes as outputBytes from tool_usage where id = ?`)
        .get("progress-call") as
        | {
            approvalStatus: string | null;
            firstOutputAt: number | null;
            outputBytes: number;
            startedAt: number;
            status: string;
            timeToFirstOutputMs: number | null;
          }
        | undefined;
      expect(progress).toEqual({
        status: "completed",
        startedAt: 1_800,
        firstOutputAt: 2_400,
        timeToFirstOutputMs: 600,
        approvalStatus: "allowed",
        outputBytes: 12,
      });

      const approvals = db
        .prepare("select id, approval_status as approvalStatus from tool_usage order by id")
        .all() as Array<{ approvalStatus: string | null; id: string }>;
      expect(approvals).toEqual([
        { id: "denied-call", approvalStatus: "denied" },
        { id: "no-output-call", approvalStatus: null },
        { id: "progress-call", approvalStatus: "allowed" },
        { id: "requested-call", approvalStatus: "requested" },
      ]);
      const noOutput = db
        .prepare(`select first_output_at as firstOutputAt,
          time_to_first_output_ms as timeToFirstOutputMs from tool_usage where id = ?`)
        .get("no-output-call") as
        | { firstOutputAt: number | null; timeToFirstOutputMs: number | null }
        | undefined;
      expect(noOutput).toEqual({ firstOutputAt: null, timeToFirstOutputMs: null });

      expect(store.debugCounts(sessionID).toolUsage).toBe(4);
      const usage = await store.queryAppUsage({ since: 0, until: 10_000, timeZone: "UTC" });
      expect(usage.toolTotals).toEqual({ toolCallCount: 4, toolErrorCount: 0 });
    } finally {
      db.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("queryAppUsage", () => {
  it("aggregates tokens, tools, and per-day buckets within range", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-usage-query-"));
    const dbPath = join(tempRoot, "session.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const sessionID = createSessionId("uq");
    const turnID = createTurnId("uq-turn");
    const now = 1_900_000_000_000; // 固定基准，避免依赖 Date.now()
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("uq"),
        slug: "uq",
        directory: tempRoot,
        title: "uq",
        version: "0.1.0",
      });
      await store.recordModelUsage({
        id: "m1",
        logicalRequestId: "r1",
        sessionID,
        turnID,
        traceID: createTraceId(),
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now - 1 * DAY,
        timeToFirstTokenMs: 100,
        inputTokens: 95,
        outputTokens: 5,
        cacheReadInputTokens: 80,
        cacheCreationInputTokens: 5,
        computedTotalTokens: 100,
      });
      await store.recordModelUsage({
        id: "m2",
        logicalRequestId: "r2",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "error",
        startedAt: now - 2 * DAY,
        inputTokens: 4,
        outputTokens: 0,
        computedTotalTokens: 4,
      });
      await store.upsertTurnUsage({
        sessionID,
        turnID,
        status: "completed",
        startedAt: now - 1 * DAY,
        durationMs: 2000,
        computedTotalTokens: 100,
      });
      await store.upsertToolUsage({
        id: "t1",
        sessionID,
        turnID,
        toolCallID: createToolCallId("c1"),
        toolName: "Read",
        status: "completed",
        startedAt: now - 1 * DAY,
        durationMs: 50,
      });
      await store.upsertToolUsage({
        id: "t2",
        sessionID,
        turnID,
        toolCallID: createToolCallId("c2"),
        toolName: "Read",
        status: "error",
        startedAt: now - 1 * DAY,
        durationMs: 150,
      });

      const result = await store.queryAppUsage({
        since: now - 30 * DAY,
        until: now,
        timeZone: "UTC",
      });

      expect(result.totals.totalTokens).toBe(104);
      expect(result.totals.inputTokens).toBe(99);
      expect(result.totals.cacheReadTokens).toBe(80);
      expect(result.totals.modelRequestCount).toBe(2);
      expect(result.totals.modelErrorCount).toBe(1);
      expect(result.turnTotals.totalSessions).toBe(1);
      expect(result.turnTotals.totalTurns).toBe(1);
      expect(result.turnTotals.longestSessionMs).toBe(2000);
      expect(result.toolTotals.toolCallCount).toBe(2);
      expect(result.toolTotals.toolErrorCount).toBe(1);

      const readTool = result.tools.find((t) => t.toolName === "Read");
      expect(readTool).toMatchObject({ toolName: "Read", callCount: 2, errorCount: 1 });
      expect(readTool?.avgDurationMs).toBe(100);

      const modelA = result.models.find((m) => m.modelId === "model-a");
      expect(modelA).toMatchObject({ modelId: "model-a", totalTokens: 104, requestCount: 2 });

      // 两条 model_usage 落在两个不同的本地日
      expect(result.days.length).toBe(2);
      const dayWithTurn = result.days.find((d) => d.turnCount === 1);
      expect(dayWithTurn?.totalTokens).toBe(100);
      expect(dayWithTurn?.toolCallCount).toBe(2);

      expect(result.dayModels.some((d) => d.modelId === "model-a" && d.totalTokens === 100)).toBe(
        true,
      );
    } finally {
      store.close();
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("retains usage older than a year across updates and reopening with query-only time filters", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-usage-all-query-"));
    const dbPath = join(tempRoot, "session.sqlite");
    let store = await createSqliteSessionStore({ dbPath });
    const sessionID = createSessionId("uq-all");
    const oldTurnID = createTurnId("uq-all-old");
    const newTurnID = createTurnId("uq-all-new");
    const now = Date.now();
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("uq-all"),
        slug: "uq-all",
        directory: tempRoot,
        title: "uq-all",
        version: "0.1.0",
      });
      await store.recordModelUsage({
        id: "all-old-model",
        logicalRequestId: "all-old-request",
        sessionID,
        turnID: oldTurnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-old",
        status: "completed",
        startedAt: now - 400 * DAY,
        inputTokens: 100,
        outputTokens: 20,
        computedTotalTokens: 120,
      });
      await store.recordModelUsage({
        id: "all-new-model",
        logicalRequestId: "all-new-request",
        sessionID,
        turnID: newTurnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-new",
        status: "completed",
        startedAt: now - 1 * DAY,
        inputTokens: 30,
        outputTokens: 10,
        computedTotalTokens: 40,
      });
      await store.upsertTurnUsage({
        sessionID,
        turnID: oldTurnID,
        status: "completed",
        startedAt: now - 400 * DAY,
        durationMs: 3000,
        computedTotalTokens: 120,
      });
      await store.upsertTurnUsage({
        sessionID,
        turnID: newTurnID,
        status: "completed",
        startedAt: now - 1 * DAY,
        durationMs: 4000,
        computedTotalTokens: 40,
      });

      for (const [id, turnID, startedAt] of [
        ["all-old-tool", oldTurnID, now - 400 * DAY],
        ["all-new-tool", newTurnID, now - DAY],
      ] as const) {
        await store.upsertToolUsage({
          id,
          sessionID,
          turnID,
          toolCallID: createToolCallId(id),
          toolName: "Read",
          status: "completed",
          startedAt,
        });
      }
      // 旧实现会在用量写入时删除历史；真实关闭再打开也必须保留三类事实。
      store.close();
      store = await createSqliteSessionStore({ dbPath });
      expect(store.debugCounts(sessionID)).toMatchObject({
        modelUsage: 2,
        turnUsage: 2,
        toolUsage: 2,
      });
      await store.recordModelUsage({
        id: "all-old-model",
        logicalRequestId: "all-old-request",
        sessionID,
        turnID: oldTurnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-old",
        status: "completed",
        startedAt: now - 400 * DAY,
        inputTokens: 110,
        outputTokens: 20,
      });
      await store.upsertTurnUsage({
        sessionID,
        turnID: oldTurnID,
        status: "completed",
        startedAt: now - 400 * DAY,
        durationMs: 3000,
        computedTotalTokens: 130,
      });
      await store.upsertToolUsage({
        id: "all-old-tool",
        sessionID,
        turnID: oldTurnID,
        toolCallID: createToolCallId("all-old-tool"),
        toolName: "Read",
        status: "completed",
        startedAt: now - 400 * DAY,
        outputBytes: 12,
      });

      const result = await store.queryAppUsage({
        since: 0,
        until: now,
        timeZone: "UTC",
      });

      expect(result.totals.totalTokens).toBe(170);
      expect(result.turnTotals.totalTurns).toBe(2);
      expect(result.turnTotals.longestSessionMs).toBe(7000);
      expect(result.toolTotals.toolCallCount).toBe(2);
      expect(store.debugCounts(sessionID)).toMatchObject({
        modelUsage: 2,
        turnUsage: 2,
        toolUsage: 2,
      });
      const recent = await store.queryAppUsage({
        since: now - 30 * DAY,
        until: now,
        timeZone: "UTC",
      });
      expect(recent.totals.totalTokens).toBe(40);
      expect(recent.turnTotals.totalTurns).toBe(1);
      expect(recent.toolTotals.toolCallCount).toBe(1);
      expect((await store.queryTaskUsage({ sessionID })).modelRequestCount).toBe(2);
      expect(result.models.map((model) => model.modelId)).toEqual(["model-old", "model-new"]);
    } finally {
      store.close();
      await rm(tempRoot, { force: true, recursive: true });
    }
  });
});

describe("App Usage precision and drilldown", () => {
  it("separates providers, retries and model-only sessions and buckets historical DST correctly", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-usage-dst-"));
    const store = await createSqliteSessionStore({ dbPath: join(root, "db.sqlite") });
    const until = Date.parse("2026-11-03T12:00:00Z");
    try {
      for (const [index, startedAt] of [
        "2026-03-08T04:30:00Z",
        "2026-03-09T04:30:00Z",
        "2026-11-01T03:30:00Z",
        "2026-11-02T04:30:00Z",
      ].entries()) {
        const sessionID = createSessionId(`dst-${index}`);
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("dst"),
          slug: `dst-${index}`,
          directory: root,
          title: "DST",
          version: "1",
        });
        await store.recordModelUsage({
          id: `dst-${index}`,
          logicalRequestId: "same-logical-request",
          attemptIndex: index,
          sessionID,
          querySource: "session_title",
          providerId: index % 2 ? "other" : "primary",
          modelId: "same",
          status: "completed",
          startedAt: Date.parse(startedAt),
          inputTokens: 8,
          outputTokens: 2,
        });
      }
      const startedAt = Date.parse("2026-03-08T04:30:00Z");
      for (const suffix of ["tool", "turn"]) {
        const sessionID = createSessionId(`only-${suffix}`);
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("dst"),
          slug: suffix,
          directory: root,
          title: suffix,
          version: "1",
        });
      }
      await store.upsertToolUsage({
        id: "only-tool",
        sessionID: createSessionId("only-tool"),
        toolCallID: createToolCallId("only-tool"),
        toolName: "Read",
        status: "completed",
        startedAt,
      });
      await store.upsertTurnUsage({
        sessionID: createSessionId("only-turn"),
        turnID: createTurnId("only-turn"),
        status: "completed",
        startedAt,
      });
      const result = await store.queryAppUsage({ since: 0, until, timeZone: "America/New_York" });
      expect(result.totals.totalTokens).toBe(40);
      expect(result.totals.modelRequestCount).toBe(4);
      expect(result.turnTotals.totalSessions).toBe(6);
      expect(result.turnTotals.totalTurns).toBe(1);
      expect(
        result.models.map((model) => [model.providerId, model.modelId, model.totalTokens]),
      ).toEqual([
        ["other", "same", 20],
        ["primary", "same", 20],
      ]);
      expect(
        result.days.map((day) => new Date(day.dayIndex * DAY).toISOString().slice(0, 10)),
      ).toEqual(["2026-03-07", "2026-03-09", "2026-10-31", "2026-11-01"]);
      const exclusive = await store.queryAppUsage({
        since: Date.parse("2026-03-09T04:30:00Z"),
        until: Date.parse("2026-11-01T03:30:00Z"),
        timeZone: "UTC",
      });
      expect(exclusive.totals.modelRequestCount).toBe(1);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps null identities and project/workspace/unassigned buckets distinct", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-usage-null-"));
    const dbPath = join(root, "db.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const db = new DatabaseSync(dbPath);
    try {
      for (let index = 0; index < 4; index++) {
        const sessionID = createSessionId(`unknown-${index}`);
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("placeholder"),
          slug: `u-${index}`,
          directory: "/private/same",
          title: "Unknown",
          version: "1",
        });
        db.prepare("update session set project_id = ?, workspace_id = ? where id = ?").run(
          index === 0 ? "same-id" : "",
          index === 1 ? "same-id" : index === 2 ? "other-id" : null,
          sessionID,
        );
        // 历史 NOT NULL 身份列用空串表示缺失，wire 统一为 null。
        await store.recordModelUsage({
          id: `unknown-${index}`,
          logicalRequestId: `unknown-${index}`,
          sessionID,
          querySource: "main_turn",
          providerId: "",
          modelId: "",
          status: "completed",
          startedAt: 1,
          inputTokens: 10,
        });
      }
      const result = await store.queryAppUsage({ since: 0, until: DAY, timeZone: "UTC" });
      expect(result.models).toEqual([
        {
          providerId: null,
          modelId: null,
          totalTokens: 40,
          inputTokens: 40,
          outputTokens: 0,
          requestCount: 4,
        },
      ]);
      expect(result.dayModels[0]).toMatchObject({
        providerId: null,
        modelId: null,
        totalTokens: 40,
      });
      const details = await store.queryAppUsageDetails({
        range: "all",
        since: 0,
        until: DAY,
        providerId: null,
        modelId: null,
      });
      expect(details.items).toHaveLength(4);
      expect(new Set(details.items.map((item) => item.key)).size).toBe(4);
      expect(details.items.reduce((sum, item) => sum + item.totalTokens, 0)).toBe(
        result.totals.totalTokens,
      );
      expect(
        (
          await store.queryAppUsageDetails({
            range: "all",
            since: 0,
            until: DAY,
            providerId: null,
            modelId: "unknown",
          })
        ).items,
      ).toEqual([]);
    } finally {
      db.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("paginates scoped projects and sessions, searches literally, anonymizes soft deletions and reconciles", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-usage-details-"));
    const dbPath = join(root, "db.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const db = new DatabaseSync(dbPath);
    const at = Date.parse("2026-07-10T12:00:00Z");
    const request: AppUsageDetailsQueryInput = {
      range: "7d",
      timeZone: "UTC",
      since: at - DAY,
      until: at + DAY,
      providerId: "p",
      modelId: "same",
      limit: 2,
    };
    try {
      for (let index = 0; index < 28; index++) {
        const sessionID = createSessionId(`detail-${index}`);
        await store.createSession({
          id: sessionID,
          projectID: createProjectId(index < 25 ? "main" : `other-${index}`),
          slug: `detail-${index}`,
          directory: `C:\\private-${index}\\same-basename`,
          title: `Session ${index} 100%`,
          version: "1",
        });
        await store.recordModelUsage({
          id: `detail-${index}`,
          logicalRequestId: `detail-request-${index}`,
          sessionID,
          querySource: "main_turn",
          providerId: "p",
          modelId: "same",
          status: "completed",
          startedAt: at,
          inputTokens: 8,
          outputTokens: 2,
        });
        if (index === 24 || index === 27)
          db.prepare("update session set time_deleted = ? where id = ?").run(at, sessionID);
      }
      const projects = [];
      let cursor: string | undefined;
      do {
        const page = await store.queryAppUsageDetails({
          ...request,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.level).toBe("project");
        expect(page.items.length).toBeLessThanOrEqual(2);
        projects.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(projects).toHaveLength(4);
      expect(new Set(projects.map((item) => item.key)).size).toBe(4);
      expect(projects.reduce((sum, item) => sum + item.totalTokens, 0)).toBe(280);
      expect(projects.reduce((sum, item) => sum + item.requestCount, 0)).toBe(28);
      expect(projects.filter((item) => item.deleted).map((item) => item.label)).toEqual([null]);
      expect(projects.every((item) => item.label === null || item.label === "same-basename")).toBe(
        true,
      );
      const mainProject = projects.find((item) => item.sessionCount === 25)!;
      const projectKey = mainProject.key;
      const sessions = [];
      cursor = undefined;
      do {
        const page = await store.queryAppUsageDetails({
          ...request,
          projectKey,
          limit: 7,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.level).toBe("session");
        sessions.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(sessions).toHaveLength(25);
      expect(new Set(sessions.map((item) => item.key)).size).toBe(25);
      expect(sessions.reduce((sum, item) => sum + item.totalTokens, 0)).toBe(
        mainProject.totalTokens,
      );
      expect(sessions.find((item) => item.deleted)?.label).toBeNull();
      const search = await store.queryAppUsageDetails({
        ...request,
        projectKey,
        search: "100%",
        limit: 100,
      });
      expect(search.items).toHaveLength(24);
      expect(
        (await store.queryAppUsageDetails({ ...request, projectKey, search: "Session 24" })).items,
      ).toEqual([]);
      expect(
        (await store.queryAppUsageDetails({ ...request, projectKey, search: "' OR 1=1 --" })).items,
      ).toEqual([]);
      expect((await store.queryAppUsageDetails({ ...request, until: at })).items).toEqual([]);
      expect((await store.queryAppUsageDetails({ ...request, providerId: "other" })).items).toEqual(
        [],
      );
      const first = await store.queryAppUsageDetails(request);
      expect(first.nextCursor).not.toBeNull();
      for (const changed of [
        { modelId: "else" },
        { providerId: null },
        { search: "same" },
        { projectKey },
        { range: "all" as const },
        { since: 0 },
        { timeZone: "Asia/Shanghai" },
      ]) {
        await expect(
          store.queryAppUsageDetails({ ...request, ...changed, cursor: first.nextCursor! }),
        ).rejects.toThrow("invalid_app_usage_cursor");
      }
      await expect(store.queryAppUsageDetails({ ...request, cursor: "bad" })).rejects.toThrow(
        "invalid_app_usage_cursor",
      );
      await expect(store.queryAppUsageDetails({ ...request, limit: 101 })).rejects.toThrow();
      await expect(
        store.queryAppUsageDetails({ ...request, search: "x".repeat(201) }),
      ).rejects.toThrow();
      const expectedNext = await store.queryAppUsageDetails({
        ...request,
        cursor: first.nextCursor!,
      });
      // 新事实在首屏上界之后，后续页仍沿用首屏窗口。
      const sessionID = createSessionId("detail-25");
      await store.recordModelUsage({
        id: "late",
        logicalRequestId: "late",
        sessionID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "same",
        status: "completed",
        startedAt: request.until + 1,
        inputTokens: 999,
      });
      const next = await store.queryAppUsageDetails({
        ...request,
        until: request.until + DAY,
        cursor: first.nextCursor!,
      });
      expect(next).toEqual(expectedNext);
      db.prepare("delete from session where id = ?").run(createSessionId("detail-27"));
      const afterDelete = await store.queryAppUsageDetails({ ...request, limit: 100 });
      expect(afterDelete.items.reduce((sum, item) => sum + item.totalTokens, 0)).toBe(270);
    } finally {
      db.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses indexed time windows at scale and summaryOnly skips unused model/tool/period queries", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-usage-scale-"));
    const dbPath = join(root, "db.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const db = new DatabaseSync(dbPath);
    try {
      const sessionID = createSessionId("scale");
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("scale"),
        slug: "scale",
        directory: root,
        title: "scale",
        version: "1",
      });
      db.prepare(`with recursive n(i) as (values(1) union all select i + 1 from n where i < 20000)
        insert into model_usage(id, logical_request_id, session_id, query_source, provider_id, model_id, status, started_at, input_tokens, computed_total_tokens)
        select 'scale-' || i, 'scale-' || i, ?, 'main_turn', 'p', 'm', 'completed', i * ?, 1, 1 from n`).run(
        sessionID,
        DAY,
      );
      const prepare = vi.spyOn(db, "prepare");
      const request = {
        since: 0,
        until: 20001 * DAY,
        timeZone: "UTC",
        trendGranularity: "month" as const,
      };
      const full = await queryAppUsage(db, request);
      expect(full.dayModels.length).toBeLessThan(700);
      prepare.mockClear();
      const summary = await queryAppUsage(db, { ...request, summaryOnly: true });
      expect(summary.totals).toEqual(full.totals);
      expect(summary.favoriteModel).toEqual(full.favoriteModel);
      expect(summary.models).toEqual([]);
      expect(summary.tools).toEqual([]);
      expect(summary.dayModels).toEqual([]);
      const sql = prepare.mock.calls.map(([query]) => query);
      expect(sql.some((query) => query.includes("group by tool_name"))).toBe(false);
      expect(sql.some((query) => query.includes("select app_usage_period"))).toBe(false);
      expect(sql.filter((query) => query.includes("group by providerId, modelId"))).toHaveLength(1);
      expect(sql.find((query) => query.includes("group by providerId, modelId"))).toContain(
        "limit 1",
      );
      prepare.mockClear();
      await queryAppUsageDetails(db, {
        range: "all",
        since: 0,
        until: 20001 * DAY,
        providerId: "p",
        modelId: "m",
        limit: 20,
      });
      const detailsSql = prepare.mock.calls[0][0];
      expect(detailsSql).toContain("limit ?");
      const plan = db
        .prepare(`explain query plan ${detailsSql}`)
        .all(0, 20001 * DAY, "p", "m", "", "", "", 21);
      expect(
        plan.some(
          (row) =>
            String(row.detail).includes("model_usage_started_model_idx") &&
            String(row.detail).includes("SEARCH"),
        ),
      ).toBe(true);
      prepare.mockRestore();
    } finally {
      db.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("queryTaskUsage", () => {
  it("aggregates model usage by session id", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-task-usage-query-"));
    const dbPath = join(tempRoot, "session.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const sessionID = createSessionId("task-usage");
    const otherSessionID = createSessionId("task-usage-other");
    const turnID = createTurnId("task-usage-turn");
    const now = Date.now();
    try {
      for (const id of [sessionID, otherSessionID]) {
        await store.createSession({
          id,
          projectID: createProjectId(`project-${id}`),
          slug: String(id),
          directory: tempRoot,
          title: String(id),
          version: "0.1.0",
        });
      }
      await store.recordModelUsage({
        id: "task-model-1",
        logicalRequestId: "task-request-1",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now,
        inputTokens: 35,
        outputTokens: 10,
        reasoningTokens: 5,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
        computedTotalTokens: 45,
      });
      await store.recordModelUsage({
        id: "task-model-2",
        logicalRequestId: "task-request-2",
        sessionID,
        turnID,
        querySource: "subagent",
        providerId: "p",
        modelId: "model-b",
        status: "error",
        startedAt: now + 1,
        inputTokens: 8,
        outputTokens: 0,
        computedTotalTokens: 8,
      });
      await store.recordModelUsage({
        id: "other-task-model",
        logicalRequestId: "other-task-request",
        sessionID: otherSessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now + 2,
        inputTokens: 100,
        outputTokens: 100,
        computedTotalTokens: 200,
      });

      const result = await store.queryTaskUsage({ sessionID });

      expect(result).toMatchObject({
        sessionID,
        totalTokens: 53,
        inputTokens: 43,
        outputTokens: 10,
        reasoningTokens: 5,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelRequestCount: 2,
        modelErrorCount: 1,
        inputBaselineBySource: {
          main_turn: 35,
          subagent: 8,
        },
      });
    } finally {
      store.close();
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("counts repeated context sources by incremental input and survives compaction resets", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-task-usage-incremental-"));
    const dbPath = join(tempRoot, "session.sqlite");
    const store = await createSqliteSessionStore({ dbPath });
    const sessionID = createSessionId("task-usage-incremental");
    const turnID = createTurnId("task-usage-incremental-turn");
    const now = Date.now();
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("project-incremental"),
        slug: String(sessionID),
        directory: tempRoot,
        title: String(sessionID),
        version: "0.1.0",
      });

      await store.recordModelUsage({
        id: "main-1",
        logicalRequestId: "main-1",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now,
        inputTokens: 100,
        outputTokens: 10,
        computedTotalTokens: 110,
      });
      await store.recordModelUsage({
        id: "main-2",
        logicalRequestId: "main-2",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now + 1,
        inputTokens: 130,
        outputTokens: 20,
        computedTotalTokens: 150,
      });
      await store.recordModelUsage({
        id: "compact-1",
        logicalRequestId: "compact-1",
        sessionID,
        turnID,
        querySource: "compact",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now + 2,
        inputTokens: 200,
        outputTokens: 30,
        computedTotalTokens: 230,
      });
      await store.recordModelUsage({
        id: "main-after-compact",
        logicalRequestId: "main-after-compact",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now + 3,
        inputTokens: 80,
        outputTokens: 5,
        computedTotalTokens: 85,
      });
      await store.recordModelUsage({
        id: "main-after-compact-2",
        logicalRequestId: "main-after-compact-2",
        sessionID,
        turnID,
        querySource: "main_turn",
        providerId: "p",
        modelId: "model-a",
        status: "completed",
        startedAt: now + 4,
        inputTokens: 95,
        outputTokens: 7,
        computedTotalTokens: 102,
      });

      const result = await store.queryTaskUsage({ sessionID });

      expect(result).toMatchObject({
        sessionID,
        // main: 100+10, then (130-100)+20; compact counts full 200+30;
        // after compaction input drops to 80 so only output 5 counts, then (95-80)+7.
        totalTokens: 417,
        inputTokens: 345,
        outputTokens: 72,
        modelRequestCount: 5,
        inputBaselineBySource: {
          main_turn: 95,
        },
      });
    } finally {
      store.close();
      await rm(tempRoot, { force: true, recursive: true });
    }
  });
});
