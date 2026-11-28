import { type ComponentProps, useCallback, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceDot, XAxis, YAxis } from "recharts";
import type { AppUsageSnapshot } from "@zcode/shared";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  UsageEmptyState,
  formatCompactTokenUsage,
  formatDay,
  formatFullDay,
  resolveModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";
import { getAppUsageModelChartColor } from "@/settings/usage-stats/appUsageChartPalette.js";

// 为首尾日期留出文本半宽；窄屏交由Recharts跳过重叠刻度。
export const APP_USAGE_TREND_CHART_MARGIN = { top: 16, right: 24, left: 0 } as const;
const MAX_TREND_MODELS = 6;
const OTHER_IDENTITY = "other-models";
type DailyModelChartRow = {
  date: string;
  label: string;
  tooltipLabel: string;
  total: number;
} & Record<string, number | string>;
type UsageIntl = ReturnType<typeof useZCodeIntl>["intl"];
type ChartTooltipContentProps = ComponentProps<typeof ChartTooltipContent>;

export function filterDailyModelTooltipPayload<T extends { value?: unknown }>(
  payload: readonly T[] | undefined,
): T[] {
  return (payload ?? []).filter(
    (item) => Number.isFinite(Number(item.value)) && Number(item.value) > 0,
  );
}

export function resolveDailyModelTooltipTokenParts(
  locale: string,
  value: unknown,
  tokenUnit: string,
): { number: string; unit: string } {
  const numericValue = Number(value);
  return Number.isFinite(numericValue)
    ? { number: new Intl.NumberFormat(locale).format(numericValue), unit: tokenUnit }
    : { number: String(value), unit: "" };
}

export function buildAppUsageDailyModelChartViewModel({
  intl,
  locale,
  snapshot,
}: {
  intl: UsageIntl;
  locale: string;
  snapshot: AppUsageSnapshot;
}) {
  const topModels = snapshot.models.slice(0, MAX_TREND_MODELS);
  const modelKeys = topModels.map((model, index) => ({
    modelId: model.modelId,
    identity: JSON.stringify([model.providerId, model.modelId]),
    key: `model${index}`,
    color: getAppUsageModelChartColor(index),
    label: `${resolveModelLabel(intl, model.modelId)} · ${model.providerId ?? intl.formatMessage({ id: "settings.usage.app.unknownProvider" })}`,
  }));
  if (snapshot.models.length > MAX_TREND_MODELS)
    modelKeys.push({
      modelId: null,
      identity: OTHER_IDENTITY,
      key: "other",
      color: "var(--color-foreground-subtle)",
      label: intl.formatMessage({ id: "settings.usage.modelChart.other" }),
    });
  const modelKeyById = new Map(
    modelKeys
      .filter((model) => model.identity !== OTHER_IDENTITY)
      .map((model) => [model.identity, model.key]),
  );
  const chartConfig = Object.fromEntries(
    modelKeys.map((model) => [model.key, { label: model.label, color: model.color }]),
  ) satisfies ChartConfig;
  const chartData: DailyModelChartRow[] = snapshot.dailyModelUsage.map((day) => {
    const monthly = snapshot.trendGranularity === "month";
    const label = monthly ? day.date.slice(0, 7) : formatDay(locale, day.date);
    const row: DailyModelChartRow = {
      date: day.date,
      label,
      tooltipLabel: monthly ? label : formatFullDay(locale, day.date),
      total: 0,
    };
    for (const model of modelKeys) row[model.key] = 0;
    for (const model of day.models) {
      // 未入Top6的模型必须汇入其他，避免折线之和与窗口/环图总量对不上。
      const key = modelKeyById.get(JSON.stringify([model.providerId, model.modelId])) ?? "other";
      row[key] = Number(row[key] ?? 0) + model.totalTokens;
      row.total += model.totalTokens;
    }
    return row;
  });
  let maxTokens = 0;
  for (const row of chartData)
    for (const model of modelKeys) maxTokens = Math.max(maxTokens, Number(row[model.key] ?? 0));
  return { topModels, modelKeys, chartConfig, chartData, maxTokens };
}

function DailyModelChartTooltipContent(props: ChartTooltipContentProps) {
  const filteredPayload = useMemo(
    () => filterDailyModelTooltipPayload(props.payload),
    [props.payload],
  );
  if (!props.active || filteredPayload.length === 0) return null;
  return <ChartTooltipContent {...props} payload={filteredPayload} />;
}

export function AppUsageDailyModelTrendChart({ snapshot }: { snapshot: AppUsageSnapshot }) {
  const { intl, locale } = useZCodeIntl();
  const { modelKeys, chartConfig, chartData } = useMemo(
    () => buildAppUsageDailyModelChartViewModel({ intl, locale, snapshot }),
    [intl, locale, snapshot],
  );
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const selected = modelKeys.filter((model) => !hidden.has(model.identity));
  const visible = selected.length > 0 ? selected : modelKeys;
  let maxTokens = 0;
  const peaks = visible.map((model) => {
    let peak: DailyModelChartRow | undefined;
    for (const row of chartData) {
      const value = Number(row[model.key] ?? 0);
      maxTokens = Math.max(maxTokens, value);
      if (value > Number(peak?.[model.key] ?? 0)) peak = row;
    }
    return { model, row: peak };
  });
  const formatTooltipLabel = useCallback(
    (_: unknown, payload: readonly { payload?: unknown }[]) => {
      const row = payload[0]?.payload as DailyModelChartRow | undefined;
      return `${row?.tooltipLabel ?? ""} · ${intl.formatMessage({ id: "settings.usage.app.total" })}: ${new Intl.NumberFormat(locale).format(row?.total ?? 0)} ${intl.formatMessage({ id: "settings.usage.tokenUnit" })}`;
    },
    [intl, locale],
  );
  const tokenUnit = intl.formatMessage({ id: "settings.usage.tokenUnit" });
  const formatTooltipItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string }) => {
      const itemName = String(name);
      const tokenValue = resolveDailyModelTooltipTokenParts(locale, value, tokenUnit);
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: item.color ?? `var(--color-${itemName})` }}
          />
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <span className="max-w-48 truncate text-foreground-subtle">
              {chartConfig[itemName]?.label ?? itemName}
            </span>
            <span className="flex items-baseline gap-1 text-foreground">
              <span className="font-mono font-medium tabular-nums">{tokenValue.number}</span>
              <span className="text-foreground-subtle">{tokenValue.unit}</span>
            </span>
          </div>
        </>
      );
    },
    [chartConfig, locale, tokenUnit],
  );
  const tooltipContent = useMemo(
    () => (
      <DailyModelChartTooltipContent
        indicator="line"
        labelFormatter={formatTooltipLabel}
        formatter={formatTooltipItem}
      />
    ),
    [formatTooltipItem, formatTooltipLabel],
  );
  const peak = peaks.reduce<(typeof peaks)[number] | undefined>(
    (highest, next) =>
      Number(next.row?.[next.model.key] ?? 0) > Number(highest?.row?.[highest.model.key] ?? 0)
        ? next
        : highest,
    undefined,
  );
  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({
            id:
              snapshot.trendGranularity === "month"
                ? "settings.usage.app.monthlyTrend"
                : "settings.usage.dailyChartTitle",
          })}
        </h3>
        <span className="text-ui-sm text-foreground-subtle">{tokenUnit}</span>
      </div>
      {modelKeys.length > 0 ? (
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={intl.formatMessage({ id: "settings.usage.app.filterModels" })}
        >
          {modelKeys.map((model) => {
            const pressed = visible.some((item) => item.identity === model.identity);
            return (
              <button
                key={model.identity}
                type="button"
                data-app-usage-legend={model.identity}
                aria-pressed={pressed}
                disabled={pressed && visible.length === 1}
                title={model.label}
                onClick={() =>
                  setHidden(() => {
                    const next = new Set(
                      modelKeys
                        .filter(
                          (item) => !visible.some((entry) => entry.identity === item.identity),
                        )
                        .map((item) => item.identity),
                    );
                    if (pressed) next.add(model.identity);
                    else next.delete(model.identity);
                    return next;
                  })
                }
                className={`flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-ui-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${pressed ? "border-border bg-background text-foreground" : "border-transparent text-foreground-subtle opacity-60"}`}
              >
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: model.color }}
                />
                <span className="truncate">{model.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {maxTokens <= 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({ id: "settings.usage.emptyDescription" })}
        />
      ) : (
        <>
          {peak?.row ? (
            <p className="text-ui-sm text-foreground-subtle" data-app-usage-peak="">
              {intl.formatMessage({ id: "settings.usage.dailyChart.max" })}: {peak.row.tooltipLabel}{" "}
              · {new Intl.NumberFormat(locale).format(Number(peak.row[peak.model.key]))} {tokenUnit}
            </p>
          ) : null}
          <ChartContainer config={chartConfig} className="h-64 w-full">
            <LineChart accessibilityLayer data={chartData} margin={APP_USAGE_TREND_CHART_MARGIN}>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                dataKey="date"
                tickFormatter={(date: string) =>
                  snapshot.trendGranularity === "month" ? date.slice(0, 7) : formatDay(locale, date)
                }
                tickLine={false}
                axisLine={false}
                interval="preserveStartEnd"
                minTickGap={8}
                tickMargin={8}
              />
              <YAxis
                domain={[0, Math.ceil(maxTokens * 1.1)]}
                width={52}
                tickLine={false}
                axisLine={false}
                tickFormatter={(value: number) => formatCompactTokenUsage(locale, value)}
              />
              <ChartTooltip cursor={false} content={tooltipContent} />
              {visible.map((model) => (
                <Line
                  key={model.identity}
                  dataKey={model.key}
                  type="monotone"
                  stroke={`var(--color-${model.key})`}
                  strokeWidth={2}
                  dot={chartData.length === 1}
                  activeDot={{ r: 4 }}
                  isAnimationActive={false}
                />
              ))}
              {peaks.map(({ model, row }) =>
                row ? (
                  <ReferenceDot
                    key={model.identity}
                    x={row.date}
                    y={Number(row[model.key])}
                    r={3.5}
                    fill={model.color}
                    stroke="var(--color-surface)"
                  />
                ) : null,
              )}
            </LineChart>
          </ChartContainer>
        </>
      )}
    </section>
  );
}
