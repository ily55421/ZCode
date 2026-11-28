import { describe, expect, it } from "vitest";
import type { AppUsageQueryResult } from "@zcode/contracts";
import {
  buildAppUsageSnapshot,
  resolveTzOffsetMs,
  resolveAppUsageWindow,
} from "../src/zcode-protocol/usage-stats-builder.js";

const DAY = 86_400_000;

function emptyResult(): AppUsageQueryResult {
  return {
    totals: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      avgTimeToFirstTokenMs: null,
    },
    turnTotals: {
      totalSessions: 0,
      totalTurns: 0,
      avgTurnDurationMs: null,
      longestSessionMs: 0,
    },
    toolTotals: { toolCallCount: 0, toolErrorCount: 0 },
    models: [],
    tools: [],
    days: [],
    dayModels: [],
    favoriteModel: null,
  };
}

describe("buildAppUsageSnapshot", () => {
  it("computes summary, cache hit rate, error rates and pads heatmap days", () => {
    const until = 7 * DAY + DAY / 2;
    const since = DAY;
    const result = emptyResult();
    result.totals = {
      totalTokens: 1000,
      inputTokens: 800,
      outputTokens: 200,
      reasoningTokens: 0,
      cacheCreationTokens: 100,
      cacheReadTokens: 600,
      modelRequestCount: 10,
      modelErrorCount: 2,
      avgTimeToFirstTokenMs: 120,
    };
    result.turnTotals = {
      totalSessions: 3,
      totalTurns: 12,
      avgTurnDurationMs: 1500,
      longestSessionMs: 3500,
    };
    result.toolTotals = { toolCallCount: 20, toolErrorCount: 5 };
    result.models = [
      {
        providerId: "p",
        modelId: "a",
        totalTokens: 800,
        inputTokens: 640,
        outputTokens: 160,
        requestCount: 8,
      },
      {
        providerId: "p",
        modelId: "b",
        totalTokens: 200,
        inputTokens: 160,
        outputTokens: 40,
        requestCount: 2,
      },
    ];
    result.favoriteModel = result.models[0];
    result.tools = [
      { toolName: "Read", callCount: 12, errorCount: 2, avgDurationMs: 50 },
      { toolName: "Bash", callCount: 8, errorCount: 3, avgDurationMs: 300 },
    ];
    // 连续两天活跃，末尾对齐 until 当天
    result.days = [
      { dayIndex: 6, totalTokens: 400, turnCount: 5, toolCallCount: 8 },
      { dayIndex: 7, totalTokens: 600, turnCount: 7, toolCallCount: 12 },
    ];
    result.dayModels = [
      { dayIndex: 6, providerId: "p", modelId: "a", totalTokens: 300 },
      { dayIndex: 6, providerId: "p", modelId: "b", totalTokens: 100 },
      { dayIndex: 7, providerId: "p", modelId: "a", totalTokens: 500 },
      { dayIndex: 7, providerId: "p", modelId: "b", totalTokens: 100 },
    ];

    const snapshot = buildAppUsageSnapshot(result, {
      range: "7d",
      timeZone: "UTC",
      generatedAt: until,
      since,
      until,
    });

    expect(snapshot.source).toBe("agent-db");
    expect(snapshot.summary.totalTokens).toBe(1000);
    // cacheHitRate = cacheRead / inputTokens(total input) = 600/800
    expect(snapshot.summary.cacheHitRate).toBeCloseTo(0.75, 5);
    expect(snapshot.summary.modelErrorRate).toBeCloseTo(0.2, 5);
    expect(snapshot.summary.toolErrorRate).toBeCloseTo(0.25, 5);
    expect(snapshot.summary.totalSessions).toBe(3);
    expect(snapshot.summary.totalTurns).toBe(12);
    expect(snapshot.summary.longestSessionMs).toBe(3500);
    expect(snapshot.summary.activeDays).toBe(2);
    expect(snapshot.summary.currentStreakDays).toBe(2);
    expect(snapshot.summary.longestStreakDays).toBe(2);
    expect(snapshot.summary.peakDayTokens).toBe(600);
    expect(snapshot.summary.favoriteModel?.modelId).toBe("a");
    expect(snapshot.summary.favoriteModel?.share).toBeCloseTo(0.8, 5);

    // 七个自然日，缺失日补零。
    const cells = snapshot.heatmap.weeks.flatMap((w) => w.days).filter((c) => c !== null);
    expect(cells.length).toBe(7);
    expect(snapshot.heatmap.maxTokens).toBe(600);

    // trend: until 当天有两个模型
    const lastDay = snapshot.dailyModelUsage.at(-1);
    expect(lastDay?.models.length).toBe(2);

    expect(snapshot.models[0].share).toBeCloseTo(0.8, 5);
    expect(snapshot.tools[0].errorRate).toBeCloseTo(2 / 12, 5);
  });

  it("computes all-time peak tokens, longest chat duration and longest streak", () => {
    const until = 10 * DAY;
    const result = emptyResult();
    result.turnTotals = {
      totalSessions: 2,
      totalTurns: 4,
      avgTurnDurationMs: 2000,
      longestSessionMs: 9_000,
    };
    result.days = [
      { dayIndex: 1, totalTokens: 100, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 2, totalTokens: 300, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 4, totalTokens: 200, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 5, totalTokens: 800, turnCount: 1, toolCallCount: 0 },
      { dayIndex: 6, totalTokens: 700, turnCount: 1, toolCallCount: 0 },
    ];

    const snapshot = buildAppUsageSnapshot(result, {
      range: "all",
      timeZone: "UTC",
      generatedAt: until,
      since: 0,
      until,
    });

    expect(snapshot.summary.peakDayTokens).toBe(800);
    expect(snapshot.summary.longestSessionMs).toBe(9_000);
    expect(snapshot.summary.longestStreakDays).toBe(3);
    expect(snapshot.summary.currentStreakDays).toBe(0);
  });

  it("uses natural-day windows across spring/fall DST and year boundaries", () => {
    for (const [range, zone, now, expected] of [
      ["7d", "America/New_York", "2026-03-10T12:00:00Z", "2026-03-04T05:00:00Z"],
      ["7d", "America/New_York", "2026-11-03T12:00:00Z", "2026-10-28T04:00:00Z"],
      ["today", "America/New_York", "2026-11-01T22:00:00Z", "2026-11-01T04:00:00Z"],
      ["today", "Asia/Shanghai", "2026-01-01T02:00:00Z", "2025-12-31T16:00:00Z"],
      ["30d", "UTC", "2026-01-03T13:00:00Z", "2025-12-05T00:00:00Z"],
    ] as const) {
      expect(resolveAppUsageWindow(range, zone, Date.parse(now))).toEqual({
        since: Date.parse(expected),
        until: Date.parse(now),
      });
    }
  });

  it("continues yesterday streak, selects earliest tied peak, separates providers and bounds all history", () => {
    const result = emptyResult();
    const until = Date.parse("2026-11-03T12:00:00Z");
    const today = Math.floor(until / DAY);
    result.days = [
      { dayIndex: today - 2000, totalTokens: 50, turnCount: 1, toolCallCount: 0 },
      { dayIndex: today - 2, totalTokens: 50, turnCount: 1, toolCallCount: 0 },
      { dayIndex: today - 1, totalTokens: 30, turnCount: 1, toolCallCount: 0 },
    ];
    result.totals.totalTokens = 130;
    result.models = [
      {
        providerId: "one",
        modelId: "same",
        totalTokens: 80,
        inputTokens: 60,
        outputTokens: 20,
        requestCount: 2,
      },
      {
        providerId: "two",
        modelId: "same",
        totalTokens: 50,
        inputTokens: 40,
        outputTokens: 10,
        requestCount: 1,
      },
    ];
    result.favoriteModel = result.models[0];
    result.dayModels = [
      { dayIndex: today - 2000, providerId: "two", modelId: "same", totalTokens: 50 },
      { dayIndex: today - 2, providerId: "one", modelId: "same", totalTokens: 50 },
      { dayIndex: today - 1, providerId: "one", modelId: "same", totalTokens: 30 },
    ];
    const options = { range: "all" as const, timeZone: "UTC", generatedAt: until, since: 0, until };
    const snapshot = buildAppUsageSnapshot(result, options);
    expect(snapshot.summary.currentStreakDays).toBe(2);
    expect(snapshot.summary.peakDayDate).toBe(
      new Date((today - 2000) * DAY).toISOString().slice(0, 10),
    );
    expect(snapshot.trendGranularity).toBe("month");
    expect(snapshot.dailyModelUsage.length).toBeLessThan(70);
    expect(
      snapshot.dailyModelUsage
        .flatMap((day) => day.models)
        .reduce((sum, model) => sum + model.totalTokens, 0),
    ).toBe(130);
    expect(snapshot.heatmap.weeks.flatMap((week) => week.days).filter(Boolean)).toHaveLength(365);
    expect(snapshot.summary.favoriteModel?.providerId).toBe("one");
    const summary = buildAppUsageSnapshot(
      { ...result, models: [], tools: [], dayModels: [] },
      { ...options, summaryOnly: true },
    );
    expect(summary.summary).toEqual(snapshot.summary);
    expect(summary.dailyModelUsage).toEqual([]);
    expect(summary.heatmap.weeks).toEqual([]);
  });

  it("returns bounded zero data, null peak date and a full all-time activity year", () => {
    const until = Date.parse("2026-07-10T12:00:00Z");
    for (const range of ["today", "all"] as const) {
      const snapshot = buildAppUsageSnapshot(emptyResult(), {
        range,
        timeZone: "UTC",
        generatedAt: until,
        ...resolveAppUsageWindow(range, "UTC", until),
      });
      expect(snapshot.summary.peakDayDate).toBeNull();
      expect(snapshot.summary.currentStreakDays).toBe(0);
      expect(snapshot.dailyModelUsage).toHaveLength(1);
      expect(snapshot.heatmap.weeks.flatMap((week) => week.days).filter(Boolean)).toHaveLength(
        range === "all" ? 365 : 1,
      );
    }
  });

  it("pads a full activity year for recent history and includes leap day", () => {
    const until = Date.parse("2024-03-01T12:00:00Z");
    const result = emptyResult();
    result.days = [
      { dayIndex: Math.floor(until / DAY), totalTokens: 10, turnCount: 1, toolCallCount: 0 },
    ];
    const snapshot = buildAppUsageSnapshot(result, {
      range: "all",
      timeZone: "UTC",
      generatedAt: until,
      since: 0,
      until,
    });
    const cells = snapshot.heatmap.weeks.flatMap((week) => week.days).filter(Boolean);
    expect(cells).toHaveLength(366);
    expect(snapshot.heatmap.startDate).toBe("2023-03-02");
    expect(snapshot.heatmap.endDate).toBe("2024-03-01");
    expect(cells.at(0)?.totalTokens).toBe(0);
    expect(cells.at(-1)?.totalTokens).toBe(10);
  });

  it("resolveTzOffsetMs returns a finite offset for a named zone", () => {
    const off = resolveTzOffsetMs("UTC", 0);
    expect(off).toBe(0);
    expect(Number.isFinite(resolveTzOffsetMs("America/New_York", 0))).toBe(true);
  });
});
