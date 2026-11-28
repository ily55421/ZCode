import { useCallback, useMemo, useState } from "react";
import { Cell, Pie, PieChart } from "recharts";
import type { AppUsageModelUsage, AppUsageSnapshot } from "@zcode/shared";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  buildAppUsageModelPieChartViewModel,
  type AppUsageModelPieSlice,
} from "@/settings/usage-stats/appUsageModelPieChartViewModel.js";
import {
  UsageEmptyState,
  formatCompactTokenUsage,
  formatPercent,
  resolveModelLabel,
} from "@/settings/usage-stats/usageStatsUiParts.js";

const APP_USAGE_MODEL_PIE_CHART_MARGIN = { top: 4, right: 4, bottom: 4, left: 4 } as const;
const identity = (model: AppUsageModelUsage) => JSON.stringify([model.providerId, model.modelId]);

export function AppUsageModelUsagePieChart({
  snapshot,
  onSelectModel,
  selectedModel,
}: {
  snapshot: AppUsageSnapshot;
  onSelectModel?: (model: AppUsageModelUsage) => void;
  selectedModel?: AppUsageModelUsage | null;
}) {
  const { intl, locale } = useZCodeIntl();
  const { chartConfig, chartData, totalModelTokens } = useMemo(
    () => buildAppUsageModelPieChartViewModel({ intl, snapshot }),
    [intl, snapshot],
  );
  const [highlight, setHighlight] = useState<string | null>(null);
  const tokenUnit = intl.formatMessage({ id: "settings.usage.tokenUnit" });
  const formatTooltipItem = useCallback(
    (value: unknown, name: unknown, item: { color?: string; payload?: unknown }) => {
      const slice = item.payload as AppUsageModelPieSlice | undefined;
      return (
        <>
          <span
            className="size-2 shrink-0 self-center rounded-full"
            style={{ backgroundColor: item.color ?? slice?.color }}
          />
          <div className="grid min-w-0 flex-1 gap-1">
            <div className="max-w-64 truncate text-foreground-subtle">
              {slice?.label ?? String(name)}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="flex items-baseline gap-1 text-foreground">
                <span className="font-mono font-medium tabular-nums">
                  {new Intl.NumberFormat(locale).format(Number(value))}
                </span>
                <span className="text-foreground-subtle">{tokenUnit}</span>
              </span>
              <span className="font-mono text-foreground-subtle tabular-nums">
                {formatPercent(locale, slice?.share ?? 0)}
              </span>
            </div>
          </div>
        </>
      );
    },
    [locale, tokenUnit],
  );
  const tooltipContent = useMemo(
    () => <ChartTooltipContent hideLabel indicator="line" formatter={formatTooltipItem} />,
    [formatTooltipItem],
  );
  const selectedIdentity = selectedModel ? identity(selectedModel) : null;
  const activeIdentity = highlight ?? selectedIdentity;
  const topIdentities = new Set(
    chartData.flatMap((slice) => (slice.model ? [identity(slice.model)] : [])),
  );
  return (
    <section className="space-y-3 rounded-xl bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "settings.usage.modelChartTitle" })}
        </h3>
        <span className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.usage.app.drillHint" })}
        </span>
      </div>
      {snapshot.models.length === 0 ? (
        <UsageEmptyState
          title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
          description={intl.formatMessage({ id: "settings.usage.emptyDescription" })}
        />
      ) : (
        <div className="grid min-w-0 items-start gap-4 md:grid-cols-2">
          {totalModelTokens > 0 ? (
            <div className="relative mx-auto h-56 w-full max-w-64 self-center md:h-64 md:max-w-72">
              <ChartContainer config={chartConfig} className="relative z-20 h-56 w-full md:h-64">
                <PieChart accessibilityLayer margin={APP_USAGE_MODEL_PIE_CHART_MARGIN}>
                  <ChartTooltip cursor={false} content={tooltipContent} />
                  <Pie
                    data={chartData}
                    dataKey="totalTokens"
                    nameKey="key"
                    innerRadius="56%"
                    outerRadius="86%"
                    paddingAngle={chartData.length > 1 ? 2 : 0}
                    stroke="var(--color-surface)"
                    strokeWidth={2}
                    isAnimationActive={false}
                    onClick={(_, index) => {
                      const model = chartData[index]?.model;
                      if (model) onSelectModel?.(model);
                    }}
                    onMouseEnter={(_, index) => {
                      const model = chartData[index]?.model;
                      setHighlight(model ? identity(model) : null);
                    }}
                    onMouseLeave={() => setHighlight(null)}
                  >
                    {chartData.map((slice) => {
                      const active =
                        !activeIdentity ||
                        (slice.model
                          ? identity(slice.model) === activeIdentity
                          : !topIdentities.has(activeIdentity));
                      return (
                        <Cell
                          key={slice.key}
                          fill={`var(--color-${slice.key})`}
                          opacity={active ? 1 : 0.3}
                          cursor={slice.model ? "pointer" : "default"}
                        />
                      );
                    })}
                  </Pie>
                </PieChart>
              </ChartContainer>
              <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center px-8 text-center">
                <div className="max-w-full truncate text-ui-lg font-semibold text-foreground">
                  {formatCompactTokenUsage(locale, totalModelTokens)}
                </div>
                <div className="text-ui-sm text-foreground-subtle">{tokenUnit}</div>
              </div>
            </div>
          ) : (
            <UsageEmptyState
              title={intl.formatMessage({ id: "settings.usage.emptyTitle" })}
              description={intl.formatMessage({ id: "settings.usage.emptyDescription" })}
            />
          )}
          <div className="max-h-96 min-w-0 space-y-1 overflow-y-auto p-1" role="list">
            {snapshot.models.map((model) => {
              const modelIdentity = identity(model);
              const slice =
                chartData.find((entry) => entry.model && identity(entry.model) === modelIdentity) ??
                chartData.find((entry) => !entry.model);
              const color = slice?.color ?? "var(--color-foreground-subtle)";
              const label = resolveModelLabel(intl, model.modelId);
              const provider =
                model.providerId ??
                intl.formatMessage({ id: "settings.usage.app.unknownProvider" });
              const attempts = intl.formatMessage(
                { id: "settings.usage.app.attemptCount" },
                { count: model.requestCount },
              );
              return (
                <div role="listitem" key={modelIdentity}>
                  <button
                    type="button"
                    data-app-usage-model={modelIdentity}
                    data-value={model.totalTokens}
                    aria-pressed={selectedIdentity === modelIdentity}
                    aria-label={`${label} · ${provider} · ${new Intl.NumberFormat(locale).format(model.totalTokens)} ${tokenUnit} · ${attempts}`}
                    onClick={() => onSelectModel?.(model)}
                    onMouseEnter={() => setHighlight(modelIdentity)}
                    onMouseLeave={() => setHighlight(null)}
                    onFocus={() => setHighlight(modelIdentity)}
                    onBlur={() => setHighlight(null)}
                    className={`block w-full min-w-0 rounded-lg p-2 text-left outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring ${selectedIdentity === modelIdentity ? "bg-accent" : ""}`}
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span
                        className="min-w-0 truncate text-ui-sm font-medium"
                        title={`${label} · ${provider}`}
                      >
                        {label}
                      </span>
                      <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">
                        {formatPercent(locale, model.share)}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-ui-xs text-foreground-subtle">
                      {provider}
                    </div>
                    <div
                      aria-hidden="true"
                      className="my-2 h-1 overflow-hidden rounded-full bg-background"
                    >
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.min(100, Math.max(0, model.share * 100))}%`,
                          backgroundColor: color,
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 text-ui-sm text-foreground-subtle">
                      <span className="tabular-nums">
                        {formatCompactTokenUsage(locale, model.totalTokens)} {tokenUnit}
                      </span>
                      <span>{attempts}</span>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
