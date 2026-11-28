import type { AppUsageQueryResult } from "@zcode/contracts";
import type {
  AppUsageHeatmap,
  AppUsageHeatmapCell,
  AppUsageHeatmapWeek,
  AppUsageRange,
  AppUsageSnapshot,
} from "@zcode/shared";

const DAY_MS = 86_400_000;
const RANGE_DAYS = { today: 1, "7d": 7, "30d": 30 } as const;

export interface BuildAppUsageOptions {
  range: AppUsageRange;
  timeZone: string;
  generatedAt: number;
  since: number;
  until: number;
  summaryOnly?: boolean;
}

/** 每个时刻独立解析偏移，不能把当前 DST 偏移用于历史日期。 */
export function resolveTzOffsetMs(timeZone: string, atMs: number): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = formatter.formatToParts(new Date(atMs));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  return (
    Date.UTC(
      part("year"),
      part("month") - 1,
      part("day"),
      part("hour"),
      part("minute"),
      part("second"),
    ) -
    Math.floor(atMs / 1000) * 1000
  );
}

function localDayIndex(timeZone: string, atMs: number): number {
  return Math.floor((atMs + resolveTzOffsetMs(timeZone, atMs)) / DAY_MS);
}

export function resolveAppUsageWindow(range: AppUsageRange, timeZone: string, now: number) {
  if (range === "all") return { since: 0, until: now };
  const firstDay = localDayIndex(timeZone, now) - RANGE_DAYS[range] + 1;
  // 自然日边界可能恰在 DST 跳变；二分寻找该日期的首个真实时刻，也兼容午夜跳时。
  let low = (firstDay - 2) * DAY_MS;
  let high = (firstDay + 2) * DAY_MS;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (localDayIndex(timeZone, middle) < firstDay) low = middle + 1;
    else high = middle;
  }
  return { since: low, until: now };
}

function dayIndexToDate(dayIndex: number): string {
  return new Date(dayIndex * DAY_MS).toISOString().slice(0, 10);
}

function monthStart(dayIndex: number): number {
  const date = new Date(dayIndex * DAY_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / DAY_MS;
}

function nextMonth(dayIndex: number): number {
  const date = new Date(dayIndex * DAY_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / DAY_MS;
}

function levelFor(tokens: number, max: number): AppUsageHeatmapCell["level"] {
  if (tokens <= 0 || max <= 0) return 0;
  const ratio = tokens / max;
  if (ratio > 0.75) return 4;
  if (ratio > 0.5) return 3;
  if (ratio > 0.25) return 2;
  return 1;
}

export function buildAppUsageSnapshot(
  result: AppUsageQueryResult,
  opts: BuildAppUsageOptions,
): AppUsageSnapshot {
  const { totals, turnTotals, toolTotals } = result;
  const endDayIndex = localDayIndex(opts.timeZone, opts.until);
  const days = [...result.days].sort((a, b) => a.dayIndex - b.dayIndex);
  const startDayIndex =
    opts.range === "all"
      ? (days[0]?.dayIndex ?? endDayIndex)
      : localDayIndex(opts.timeZone, opts.since);
  const dayMap = new Map(days.map((day) => [day.dayIndex, day]));
  let runningStreakDays = 0;
  let longestStreakDays = 0;
  let previousDay: number | undefined;
  let peakDayTokens = 0;
  let peakDayDate: string | null = null;
  // 只遍历有事实的稀疏日期，空库不会从 epoch 补到今天。
  for (const day of days) {
    runningStreakDays = previousDay === day.dayIndex - 1 ? runningStreakDays + 1 : 1;
    longestStreakDays = Math.max(longestStreakDays, runningStreakDays);
    previousDay = day.dayIndex;
    if (peakDayDate === null || day.totalTokens > peakDayTokens) {
      peakDayTokens = day.totalTokens;
      peakDayDate = dayIndexToDate(day.dayIndex);
    }
  }
  const currentStreakDays =
    previousDay === endDayIndex || previousDay === endDayIndex - 1 ? runningStreakDays : 0;
  const endDate = new Date(endDayIndex * DAY_MS);
  const yearStart =
    Date.UTC(endDate.getUTCFullYear() - 1, endDate.getUTCMonth(), endDate.getUTCDate() + 1) /
    DAY_MS;
  // all 的活动图固定补齐一年，新用户与空库也保持相同日期坐标。
  const activityStart = opts.range === "all" ? yearStart : startDayIndex;
  const activityMax = days.reduce(
    (max, day) => (day.dayIndex >= activityStart ? Math.max(max, day.totalTokens) : max),
    0,
  );
  const weeks: AppUsageHeatmapWeek[] = [];
  let week: Array<AppUsageHeatmapCell | null> = [];
  if (!opts.summaryOnly) {
    for (let dayIndex = activityStart; dayIndex <= endDayIndex; dayIndex++) {
      const day = dayMap.get(dayIndex);
      week.push({
        date: dayIndexToDate(dayIndex),
        level: levelFor(day?.totalTokens ?? 0, activityMax),
        totalTokens: day?.totalTokens ?? 0,
        turnCount: day?.turnCount ?? 0,
        toolCallCount: day?.toolCallCount ?? 0,
      });
      if (week.length === 7) {
        weeks.push({ weekIndex: weeks.length, days: week });
        week = [];
      }
    }
    if (week.length) {
      while (week.length < 7) week.push(null);
      weeks.push({ weekIndex: weeks.length, days: week });
    }
  }
  const heatmap: AppUsageHeatmap = {
    startDate: opts.summaryOnly ? null : dayIndexToDate(activityStart),
    endDate: opts.summaryOnly ? null : dayIndexToDate(endDayIndex),
    maxTokens: opts.summaryOnly ? 0 : activityMax,
    weeks,
  };
  const monthly = opts.range === "all";
  const dailyMap = new Map<
    number,
    Map<string, AppUsageSnapshot["dailyModelUsage"][number]["models"][number]>
  >();
  for (const row of result.dayModels) {
    const period = monthly ? monthStart(row.dayIndex) : row.dayIndex;
    const models = dailyMap.get(period) ?? new Map();
    const key = JSON.stringify([row.providerId, row.modelId]);
    const previous = models.get(key);
    models.set(key, {
      providerId: row.providerId,
      modelId: row.modelId,
      totalTokens: (previous?.totalTokens ?? 0) + row.totalTokens,
    });
    dailyMap.set(period, models);
  }
  const dailyModelUsage: AppUsageSnapshot["dailyModelUsage"] = [];
  if (!opts.summaryOnly) {
    for (
      let period = monthly ? monthStart(startDayIndex) : startDayIndex;
      period <= endDayIndex;
      period = monthly ? nextMonth(period) : period + 1
    ) {
      dailyModelUsage.push({
        date: dayIndexToDate(period),
        models: [...(dailyMap.get(period)?.values() ?? [])],
      });
    }
  }
  const models = result.models.map((model) => ({
    ...model,
    share: totals.totalTokens > 0 ? model.totalTokens / totals.totalTokens : 0,
  }));
  const favorite = result.favoriteModel;
  const favoriteModel = favorite
    ? {
        providerId: favorite.providerId,
        modelId: favorite.modelId,
        totalTokens: favorite.totalTokens,
        share: totals.totalTokens > 0 ? favorite.totalTokens / totals.totalTokens : 0,
      }
    : null;
  const cacheDenom =
    totals.inputTokens > 0
      ? totals.inputTokens
      : totals.cacheCreationTokens + totals.cacheReadTokens;
  return {
    range: opts.range,
    rangeStartDate: dayIndexToDate(startDayIndex),
    rangeEndDate: dayIndexToDate(endDayIndex),
    trendGranularity: monthly ? "month" : "day",
    generatedAt: opts.generatedAt,
    timeZone: opts.timeZone,
    source: "agent-db",
    summary: {
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      cacheCreationTokens: totals.cacheCreationTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheHitRate: cacheDenom > 0 ? totals.cacheReadTokens / cacheDenom : 0,
      totalSessions: turnTotals.totalSessions,
      totalTurns: turnTotals.totalTurns,
      toolCallCount: toolTotals.toolCallCount,
      toolErrorRate:
        toolTotals.toolCallCount > 0 ? toolTotals.toolErrorCount / toolTotals.toolCallCount : 0,
      modelErrorRate:
        totals.modelRequestCount > 0 ? totals.modelErrorCount / totals.modelRequestCount : 0,
      avgTimeToFirstTokenMs: totals.avgTimeToFirstTokenMs,
      avgTurnDurationMs: turnTotals.avgTurnDurationMs,
      activeDays: days.length,
      currentStreakDays,
      longestSessionMs: turnTotals.longestSessionMs,
      longestStreakDays,
      peakDayTokens,
      peakDayDate,
      favoriteModel,
    },
    heatmap,
    dailyModelUsage,
    models,
    tools: result.tools.map((tool) => ({
      ...tool,
      errorRate: tool.callCount > 0 ? tool.errorCount / tool.callCount : 0,
    })),
  };
}
