import { ArrowLeft, ChevronRight, LoaderCircle, RefreshCcw, Search } from "lucide-react";
import { lazy, useEffect, useRef, useState } from "react";
import { APP_USAGE_RANGES } from "@zcode/shared";
import type { AppUsageModelUsage, AppUsageRange, AppUsageSnapshot } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useAppUsageDetails, useAppUsageStats } from "@/hooks/useUsageStats.js";
import { UsageChartLoadBoundary } from "@/settings/usage-stats/UsageChartLoadBoundary.js";
import { UsageStatsErrorNotice } from "@/settings/usage-stats/UsageStatsErrorNotice.js";
import {
  UsageEmptyState,
  formatCompactNumber,
  formatFullDay,
  formatSummaryCompactTokenUsage,
  resolveModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";

// 图表依赖仍延迟加载；图表初始化失败只影响局部，不阻断整个设置页。
const AppUsageDailyModelTrendChart = lazy(() =>
  import("@/settings/usage-stats/AppUsageDailyModelTrendChart.js").then((module) => ({
    default: module.AppUsageDailyModelTrendChart,
  })),
);
const AppUsageModelUsagePieChart = lazy(() =>
  import("@/settings/usage-stats/AppUsageModelUsagePieChart.js").then((module) => ({
    default: module.AppUsageModelUsagePieChart,
  })),
);

type UsageIntl = ReturnType<typeof useZCodeIntl>["intl"];

export function AppUsagePanel() {
  const { intl, locale } = useZCodeIntl();
  const [range, setRange] = useState<AppUsageRange>("7d");
  const lifetime = useAppUsageStats("all", true);
  const { snapshot, loading, error, refresh } = useAppUsageStats(range);
  const [selectedModel, setSelectedModel] = useState<AppUsageModelUsage | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshing = loading || lifetime.loading;
  const refreshAll = () => {
    setRefreshKey((value) => value + 1);
    void Promise.all([refresh(), lifetime.refresh()]);
  };
  return (
    <div data-app-usage-panel="" className="min-w-0 space-y-5" aria-busy={refreshing}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.usage.app.localOnly" })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={intl.formatMessage({ id: "settings.usage.appUsageRangeTitle" })}
            className="flex flex-wrap gap-1 rounded-lg bg-surface p-1"
          >
            {APP_USAGE_RANGES.map((option) => (
              <Button
                key={option}
                type="button"
                variant={option === range ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2 text-ui-sm"
                data-app-usage-range={option}
                data-state={option === range ? "active" : "inactive"}
                aria-pressed={option === range}
                onClick={() => setRange(option)}
              >
                {intl.formatMessage({ id: `settings.usage.range.${option}` })}
              </Button>
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            onClick={refreshAll}
            disabled={refreshing}
          >
            {refreshing ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <RefreshCcw className="size-3.5" />
            )}
            {intl.formatMessage({ id: "settings.usage.refresh" })}
          </Button>
        </div>
      </div>
      <AppUsageLifetimeSummaryStrip snapshot={lifetime.snapshot} />
      {lifetime.error ? <UsageStatsErrorNotice error={lifetime.error} /> : null}
      {error ? <UsageStatsErrorNotice error={error} /> : null}
      {snapshot ? (
        <>
          <AppUsageWindowSummary snapshot={snapshot} />
          <AppUsageActivity snapshot={snapshot} />
          <UsageChartLoadBoundary
            scope="settings.usage.app-daily-model-chart"
            resetKeys={[snapshot.range, snapshot.generatedAt]}
            loadingDescription={intl.formatMessage({
              id: "settings.usage.appUsageLoadingDescription",
            })}
          >
            <AppUsageDailyModelTrendChart key={range} snapshot={snapshot} />
          </UsageChartLoadBoundary>
          <UsageChartLoadBoundary
            scope="settings.usage.app-model-pie-chart"
            resetKeys={[snapshot.range, snapshot.generatedAt, "model-pie"]}
            loadingDescription={intl.formatMessage({
              id: "settings.usage.appUsageLoadingDescription",
            })}
          >
            <AppUsageModelUsagePieChart
              snapshot={snapshot}
              onSelectModel={setSelectedModel}
              selectedModel={selectedModel}
            />
          </UsageChartLoadBoundary>
          {selectedModel ? (
            <AppUsageModelDetails
              key={JSON.stringify([range, selectedModel.providerId, selectedModel.modelId])}
              range={range}
              model={selectedModel}
              refreshKey={refreshKey}
              onClose={() => setSelectedModel(null)}
            />
          ) : null}
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "settings.usage.lastRefreshTime" },
              {
                time: new Intl.DateTimeFormat(locale, {
                  dateStyle: "short",
                  timeStyle: "medium",
                }).format(snapshot.generatedAt),
              },
            )}{" "}
            · {snapshot.timeZone}
          </p>
        </>
      ) : (
        <UsageEmptyState
          title={intl.formatMessage({
            id: loading ? "settings.usage.loadingTitle" : "settings.usage.emptyTitle",
          })}
          description={intl.formatMessage({
            id: loading
              ? "settings.usage.appUsageLoadingDescription"
              : "settings.usage.emptyDescription",
          })}
        />
      )}
      <p className="text-ui-sm leading-relaxed text-foreground-subtle">
        {intl.formatMessage({ id: "settings.usage.app.observation" })}
      </p>
    </div>
  );
}

function AppUsageMetric({
  name,
  label,
  value,
  exact,
  helper,
  exactUnit,
  prominent = false,
}: {
  name: string;
  label: string;
  value: string;
  exact: number | string | undefined;
  helper?: string;
  prominent?: boolean;
  exactUnit?: string;
}) {
  const { locale } = useZCodeIntl();
  const precise =
    typeof exact === "number"
      ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(exact)}${exactUnit ? ` ${exactUnit}` : ""}`
      : (exact ?? "--");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          tabIndex={0}
          data-app-usage-stat={name}
          data-value={exact}
          aria-label={`${label}: ${precise}${helper ? ` · ${helper}` : ""}`}
          className={`min-w-0 rounded-lg px-3 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring ${prominent ? "bg-accent sm:col-span-2" : "bg-surface"}`}
        >
          <div className="text-ui-sm text-foreground-subtle">{label}</div>
          <div
            className={`mt-1 truncate font-medium tabular-nums text-foreground ${prominent ? "text-ui-xl" : "text-ui-lg"}`}
          >
            {value}
          </div>
          {helper ? (
            <div className="mt-1 truncate text-ui-sm text-foreground-subtle">{helper}</div>
          ) : null}
        </div>
      </TooltipTrigger>
      <TooltipContent>
        {label}: {precise}
        {helper ? ` · ${helper}` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

export function AppUsageLifetimeSummaryStrip({ snapshot }: { snapshot: AppUsageSnapshot | null }) {
  const { intl, locale } = useZCodeIntl();
  const summary = snapshot?.summary;
  return (
    <section
      aria-label={intl.formatMessage({ id: "settings.usage.range.all" })}
      className="grid grid-cols-2 gap-2 sm:grid-cols-6"
    >
      <AppUsageMetric
        name="lifetimeTokens"
        prominent
        label={intl.formatMessage({ id: "settings.usage.lifetimeTotalTokens" })}
        value={summary ? formatSummaryCompactTokenUsage(locale, summary.totalTokens) : "--"}
        exact={summary?.totalTokens}
      />
      <AppUsageMetric
        name="peakDayTokens"
        label={intl.formatMessage({ id: "settings.usage.lifetimePeakTokens" })}
        value={summary ? formatSummaryCompactTokenUsage(locale, summary.peakDayTokens) : "--"}
        exact={summary?.peakDayTokens}
        helper={summary?.peakDayDate ? formatFullDay(locale, summary.peakDayDate) : undefined}
      />
      <AppUsageMetric
        name="longestSessionMs"
        label={intl.formatMessage({ id: "settings.usage.app.activeDuration" })}
        value={summary ? formatAppUsageDuration(summary.longestSessionMs, intl) : "--"}
        exact={summary?.longestSessionMs}
        exactUnit="ms"
      />
      <AppUsageMetric
        name="currentStreakDays"
        label={intl.formatMessage({ id: "settings.usage.currentStreak" })}
        value={summary ? formatAppUsageDays(summary.currentStreakDays, intl, locale) : "--"}
        exact={summary?.currentStreakDays}
      />
      <AppUsageMetric
        name="longestStreakDays"
        label={intl.formatMessage({ id: "settings.usage.longestStreak" })}
        value={summary ? formatAppUsageDays(summary.longestStreakDays, intl, locale) : "--"}
        exact={summary?.longestStreakDays}
      />
    </section>
  );
}

function AppUsageWindowSummary({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useZCodeIntl();
  const { summary } = snapshot;
  const favorite = summary.favoriteModel;
  const favoriteLabel = favorite
    ? `${resolveModelLabel(intl, favorite.modelId)} · ${favorite.providerId ?? intl.formatMessage({ id: "settings.usage.app.unknownProvider" })}`
    : "--";
  const metrics = [
    {
      name: "totalTokens",
      label: "settings.usage.totalTokens",
      number: summary.totalTokens,
      tokens: true,
    },
    { name: "activeDays", label: "settings.usage.activeDays", number: summary.activeDays },
    {
      name: "dailyAverage",
      label: "settings.usage.app.dailyAverage",
      number: summary.activeDays > 0 ? summary.totalTokens / summary.activeDays : 0,
      tokens: true,
    },
    { name: "totalSessions", label: "settings.usage.app.sessions", number: summary.totalSessions },
    { name: "totalTurns", label: "settings.usage.app.turns", number: summary.totalTurns },
  ];
  return (
    <section data-app-usage-window="" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui-base font-medium">
          {intl.formatMessage({ id: `settings.usage.range.${snapshot.range}` })}
        </h3>
        <span className="text-ui-sm text-foreground-subtle">
          {snapshot.rangeStartDate} – {snapshot.rangeEndDate}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {metrics.map((metric) => (
          <AppUsageMetric
            key={metric.name}
            name={metric.name}
            label={intl.formatMessage({ id: metric.label })}
            value={
              metric.tokens
                ? formatSummaryCompactTokenUsage(locale, metric.number)
                : formatCompactNumber(locale, metric.number)
            }
            exact={metric.number}
          />
        ))}
        <AppUsageMetric
          name="favoriteModel"
          label={intl.formatMessage({ id: "settings.usage.favoriteModel" })}
          value={favoriteLabel}
          exact={favoriteLabel}
        />
      </div>
    </section>
  );
}

function AppUsageActivity({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useZCodeIntl();
  const days = snapshot.heatmap.weeks.flatMap((week) => week.days.filter((day) => day !== null));
  // 当前消息插值只支持 {count}；数字先按语言格式化，避免把 ICU number 占位符显示给用户。
  const number = new Intl.NumberFormat(locale);
  return (
    <section
      className="space-y-3 rounded-xl bg-surface p-4"
      aria-label={intl.formatMessage({ id: "settings.usage.app.activityTitle" })}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium">
          {intl.formatMessage({ id: "settings.usage.app.activityTitle" })}
        </h3>
        <span className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id:
              snapshot.range === "all"
                ? "settings.usage.app.recentYear"
                : "settings.usage.app.dailyActivity",
          })}
        </span>
      </div>
      <div
        className={`grid max-h-64 gap-1 overflow-y-auto p-1 ${days.length <= 7 ? "grid-cols-7" : "grid-cols-[repeat(auto-fill,minmax(1.5rem,1fr))]"}`}
      >
        {days.map((day) => {
          const description = `${formatFullDay(locale, day.date)} · ${number.format(day.totalTokens)} ${intl.formatMessage({ id: "settings.usage.tokenUnit" })} · ${intl.formatMessage({ id: "settings.usage.app.turnCount" }, { count: number.format(day.turnCount) })}`;
          return (
            <Tooltip key={day.date}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-app-usage-day={day.date}
                  data-value={day.totalTokens}
                  aria-label={description}
                  className="flex h-7 min-w-6 items-center justify-center rounded-md outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    aria-hidden="true"
                    className="size-4 rounded-full border border-border"
                    style={{
                      backgroundColor: `var(--color-usage-heatmap-${day.level})`,
                      transform: `scale(${day.totalTokens > 0 ? 0.6 + day.level * 0.1 : 0.5})`,
                    }}
                  />
                </button>
              </TooltipTrigger>
              <TooltipContent>{description}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <div className="flex justify-between gap-3 text-ui-sm text-foreground-subtle">
        <span>{snapshot.heatmap.startDate}</span>
        <span>{snapshot.heatmap.endDate}</span>
      </div>
    </section>
  );
}

function AppUsageModelDetails({
  range,
  model,
  refreshKey,
  onClose,
}: {
  range: AppUsageRange;
  model: AppUsageModelUsage;
  refreshKey: number;
  onClose: () => void;
}) {
  const { intl, locale } = useZCodeIntl();
  const [project, setProject] = useState<{ key: string; label: string } | null>(null);
  const [draftSearch, setDraftSearch] = useState("");
  const [search, setSearch] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const { result, loading, error, retry, loadMore } = useAppUsageDetails(
    {
      range,
      providerId: model.providerId,
      modelId: model.modelId,
      projectKey: project?.key,
      search,
    },
    refreshKey,
  );
  useEffect(() => {
    heading.current?.focus();
  }, [project?.key]);
  const changeLevel = (next: typeof project) => {
    setProject(next);
    setSearch("");
    setDraftSearch("");
  };
  const exact = (value: number) => new Intl.NumberFormat(locale).format(value);
  return (
    <section
      data-app-usage-details-level={project ? "session" : "project"}
      aria-busy={loading}
      className="space-y-3 rounded-xl border border-border bg-surface p-4"
    >
      <div className="flex items-start gap-2">
        <Button
          data-app-usage-back=""
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => (project ? changeLevel(null) : onClose())}
          aria-label={intl.formatMessage({ id: "settings.usage.app.back" })}
        >
          <ArrowLeft className="size-4" />
        </Button>
        <div className="min-w-0 flex-1">
          <h3
            ref={heading}
            tabIndex={-1}
            className="break-words text-ui-base font-medium outline-none"
          >
            {resolveModelLabel(intl, model.modelId)} ·{" "}
            {model.providerId ?? intl.formatMessage({ id: "settings.usage.app.unknownProvider" })}
          </h3>
          <p className="mt-1 break-words text-ui-sm text-foreground-subtle">
            {project?.label ?? intl.formatMessage({ id: "settings.usage.app.projects" })} ·{" "}
            {intl.formatMessage({ id: `settings.usage.range.${range}` })}
          </p>
        </div>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSearch(draftSearch.trim());
        }}
      >
        <Input
          data-app-usage-search=""
          value={draftSearch}
          maxLength={200}
          onChange={(event) => setDraftSearch(event.target.value)}
          placeholder={intl.formatMessage({
            id: project ? "settings.usage.app.searchSessions" : "settings.usage.app.searchProjects",
          })}
          aria-label={intl.formatMessage({
            id: project ? "settings.usage.app.searchSessions" : "settings.usage.app.searchProjects",
          })}
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="outline" size="sm">
          <Search className="size-3.5" />
          {intl.formatMessage({ id: "settings.usage.app.search" })}
        </Button>
      </form>
      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle"
        >
          <span>{intl.formatMessage({ id: "settings.usage.app.detailsError" })}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void retry();
            }}
          >
            {intl.formatMessage({ id: "settings.usage.app.retry" })}
          </Button>
        </div>
      ) : null}
      <div className="divide-y divide-border">
        {result?.items.map((item) => {
          const label = item.deleted
            ? intl.formatMessage({ id: "settings.usage.app.deletedSession" })
            : (item.label ??
              intl.formatMessage({
                id: project
                  ? "settings.usage.app.untitledSession"
                  : "settings.usage.app.unassignedProject",
              }));
          const content = (
            <>
              <div className="flex min-w-0 items-center justify-between gap-3">
                <span className="min-w-0 break-words text-ui-base font-medium">{label}</span>
                {!project ? <ChevronRight className="size-4 shrink-0" /> : null}
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-ui-sm text-foreground-subtle">
                <span>
                  {exact(item.totalTokens)} {intl.formatMessage({ id: "settings.usage.tokenUnit" })}
                </span>
                <span>
                  {intl.formatMessage({ id: "settings.usage.modelChart.input" })}{" "}
                  {exact(item.inputTokens)}
                </span>
                <span>
                  {intl.formatMessage({ id: "settings.usage.modelChart.output" })}{" "}
                  {exact(item.outputTokens)}
                </span>
                <span>
                  {intl.formatMessage(
                    { id: "settings.usage.app.attemptCount" },
                    { count: exact(item.requestCount) },
                  )}
                </span>
                {!project ? (
                  <span>
                    {intl.formatMessage(
                      { id: "settings.usage.app.sessionCount" },
                      { count: exact(item.sessionCount) },
                    )}
                  </span>
                ) : null}
              </div>
            </>
          );
          return project ? (
            <div
              key={item.key}
              data-app-usage-detail-key={item.key}
              data-value={item.totalTokens}
              className="py-3"
            >
              {content}
            </div>
          ) : (
            <button
              key={item.key}
              type="button"
              data-app-usage-detail-key={item.key}
              data-value={item.totalTokens}
              onClick={() => changeLevel({ key: item.key, label })}
              className="block w-full rounded-md px-2 py-3 text-left outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
            >
              {content}
            </button>
          );
        })}
      </div>
      <div role="status" aria-live="polite" className="text-ui-sm text-foreground-subtle">
        {loading
          ? intl.formatMessage({ id: "settings.usage.loadingTitle" })
          : !error && result?.items.length === 0
            ? intl.formatMessage({ id: "settings.usage.app.noResults" })
            : null}
      </div>
      {result?.nextCursor ? (
        <Button
          data-app-usage-more=""
          type="button"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={loadMore}
        >
          {intl.formatMessage({ id: "settings.usage.app.loadMore" })}
        </Button>
      ) : null}
    </section>
  );
}

function formatAppUsageDays(days: number, intl: UsageIntl, locale: string): string {
  return `${formatCompactNumber(locale, days)} ${intl.formatMessage({ id: "settings.usage.duration.day" })}`;
}

export function formatAppUsageDuration(durationMs: number, intl: UsageIntl): string {
  const totalMinutes = Math.max(0, Math.floor(durationMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${intl.formatMessage({ id: "settings.usage.duration.day" })}`);
  if (hours > 0)
    parts.push(`${hours} ${intl.formatMessage({ id: "settings.usage.duration.hour" })}`);
  if (minutes > 0 || parts.length === 0)
    parts.push(`${minutes} ${intl.formatMessage({ id: "settings.usage.duration.minute" })}`);
  return parts.join(" ");
}
