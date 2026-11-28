import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AppUsageDetailsRequest,
  AppUsageDetailsResult,
  AppUsageRange,
  AppUsageSnapshot,
  CodingPlanUsageRange,
  CodingPlanUsageSnapshot,
  UsageStatsRange,
  UsageStatsSnapshot,
  ZCodeAccountAccess,
  ZCodeProviderAccountAccess,
} from "@zcode/shared";
import { logger } from "@/logger.js";
import { useServices } from "@/hooks/useServices.js";
import { useStableAccountAccess } from "@/hooks/useStableAccountAccess.js";
import { USAGE_ENTITLEMENT_ACCESS_REFRESH_MS } from "@/lib/usageEntitlementRefreshPolicy.js";

interface UsageStatsState {
  snapshot: UsageStatsSnapshot | null;
  loading: boolean;
  error: string | null;
}

interface AppUsageStatsState {
  snapshot: AppUsageSnapshot | null;
  loading: boolean;
  error: string | null;
}

interface CodingPlanUsageStatsState {
  snapshot: CodingPlanUsageSnapshot | null;
  loading: boolean;
  error: string | null;
}

interface CodingPlanUsageCacheEntry {
  snapshot: CodingPlanUsageSnapshot | null;
  requestedAt: number | null;
  inFlight?: Promise<CodingPlanUsageSnapshot>;
}

const codingPlanUsageAccessCache = new WeakMap<object, Map<string, CodingPlanUsageCacheEntry>>();

export function shouldRefreshCodingPlanUsageOnAccess(params: {
  lastUpdatedAt: number | null;
  now: number;
}): boolean {
  return (
    params.lastUpdatedAt === null ||
    params.now - params.lastUpdatedAt >= USAGE_ENTITLEMENT_ACCESS_REFRESH_MS
  );
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || String(error);
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }
  return String(error);
}

const INITIAL_STATE: UsageStatsState = {
  snapshot: null,
  loading: false,
  error: null,
};

export function useUsageStats(
  range: UsageStatsRange,
  options: {
    dataSource?: "local" | "monitor";
    enabled?: boolean;
    preferredProviderId?: string;
    accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
    requirePreferredProvider?: boolean;
    allowEnvApiKey?: boolean;
  } = {},
) {
  const { usageStatsService } = useServices();
  const [state, setState] = useState<UsageStatsState>(INITIAL_STATE);
  const requestVersionRef = useRef(0);
  const dataSource = options.dataSource;
  const enabled = options.enabled ?? true;
  const preferredProviderId = options.preferredProviderId;
  const accountAccess = useStableAccountAccess(options.accountAccess);
  const requirePreferredProvider = options.requirePreferredProvider === true;
  const allowEnvApiKey = options.allowEnvApiKey;
  const requestScope = [
    dataSource ?? "",
    preferredProviderId ?? "",
    JSON.stringify(accountAccess ?? null),
    requirePreferredProvider ? "strict" : "relaxed",
    allowEnvApiKey === false ? "no-env" : "env",
  ].join("|");
  const lastRequestScopeRef = useRef(requestScope);

  const refresh = useCallback(async () => {
    if (!enabled) {
      return;
    }

    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;
    const keepPreviousSnapshot = lastRequestScopeRef.current === requestScope;
    lastRequestScopeRef.current = requestScope;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    setState((current) => ({
      // App Usage 与 Coding Plan 共用同一个 hook 实例。
      // 切 tab 后如果继续保留旧 snapshot，Coding Plan 请求期间或失败后会显示本地 App Usage 数据。
      snapshot: keepPreviousSnapshot ? current.snapshot : null,
      loading: true,
      error: null,
    }));

    try {
      const snapshot = await usageStatsService.getSnapshot({
        range,
        dataSource,
        preferredProviderId,
        accountAccess,
        requirePreferredProvider,
        allowEnvApiKey,
        timeZone,
      });
      if (requestVersionRef.current !== requestVersion) {
        return;
      }
      setState({
        snapshot,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (requestVersionRef.current !== requestVersion) {
        return;
      }
      const message = getErrorMessage(error);
      logger.warn("[useUsageStats] 读取 usage 统计失败", {
        dataSource,
        range,
        preferredProviderId,
        timeZone,
        error: message,
      });
      setState((current) => ({
        snapshot: lastRequestScopeRef.current === requestScope ? current.snapshot : null,
        loading: false,
        error: message,
      }));
    }
  }, [
    accountAccess,
    allowEnvApiKey,
    dataSource,
    enabled,
    preferredProviderId,
    range,
    requestScope,
    requirePreferredProvider,
    usageStatsService,
  ]);

  useEffect(() => {
    if (!enabled) {
      setState({
        // Coding Plan provider 被移除或禁用后，使用统计查询会被关闭。
        // 这里清空旧快照，避免设置页继续显示上一家账号的用量数据。
        snapshot: null,
        loading: false,
        error: null,
      });
      return;
    }

    void refresh();
  }, [enabled, refresh]);

  return {
    snapshot: state.snapshot,
    loading: state.loading,
    error: state.error,
    refresh,
  };
}

export function useAppUsageStats(range: AppUsageRange, summaryOnly = false) {
  const { usageStatsService } = useServices();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const scope = JSON.stringify([range, summaryOnly, timeZone]);
  const [state, setState] = useState<
    AppUsageStatsState & {
      scope: string;
      service: typeof usageStatsService;
    }
  >({ snapshot: null, loading: true, error: null, scope, service: usageStatsService });
  const requestVersionRef = useRef(0);

  const invalidateRequest = useCallback(() => {
    requestVersionRef.current++;
  }, []);
  const refresh = useCallback(async () => {
    const version = ++requestVersionRef.current;
    setState((current) => ({
      snapshot:
        current.scope === scope && current.service === usageStatsService ? current.snapshot : null,
      loading: true,
      error: null,
      scope,
      service: usageStatsService,
    }));
    try {
      const snapshot = await usageStatsService.getAppUsageSnapshot({
        range,
        timeZone,
        summaryOnly,
      });
      if (requestVersionRef.current !== version) return;
      setState({ snapshot, loading: false, error: null, scope, service: usageStatsService });
    } catch (error) {
      if (requestVersionRef.current !== version) return;
      const message = getErrorMessage(error);
      logger.warn("[useAppUsageStats] 读取本地使用统计失败", { range, timeZone, error: message });
      setState((current) => ({ ...current, loading: false, error: message }));
    }
  }, [range, scope, summaryOnly, timeZone, usageStatsService]);

  useEffect(() => {
    void refresh();
    // 作用域切换及卸载都使在途结果失效，避免旧范围或旧Host覆盖当前数据。
    return invalidateRequest;
  }, [invalidateRequest, refresh]);

  const current = state.scope === scope && state.service === usageStatsService;
  return {
    snapshot: current ? state.snapshot : null,
    loading: !current || state.loading,
    error: current ? state.error : null,
    refresh,
  };
}

export function useAppUsageDetails(request: AppUsageDetailsRequest | null, refreshKey: number) {
  const { usageStatsService } = useServices();
  const range = request?.range ?? "7d";
  const providerId = request?.providerId ?? null;
  const modelId = request?.modelId ?? null;
  const projectKey = request?.projectKey;
  const search = request?.search ?? "";
  const enabled = request !== null;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const scope = JSON.stringify([
    range,
    providerId,
    modelId,
    projectKey,
    search,
    timeZone,
    refreshKey,
  ]);
  const [state, setState] = useState<{
    scope: string;
    service: typeof usageStatsService;
    result: AppUsageDetailsResult | null;
    loading: boolean;
    error: string | null;
  }>({ scope, service: usageStatsService, result: null, loading: false, error: null });
  const versionRef = useRef(0);
  const invalidateRequest = useCallback(() => {
    versionRef.current++;
  }, []);
  const load = useCallback(
    async (cursor?: string) => {
      if (!enabled) return;
      const version = ++versionRef.current;
      setState((current) => ({
        scope,
        service: usageStatsService,
        result:
          current.scope === scope && current.service === usageStatsService ? current.result : null,
        loading: true,
        error: null,
      }));
      try {
        const result = await usageStatsService.getAppUsageDetails({
          range,
          providerId,
          modelId,
          projectKey,
          search,
          timeZone,
          cursor,
          limit: 20,
        });
        if (versionRef.current !== version) return;
        setState((current) => ({
          scope,
          service: usageStatsService,
          loading: false,
          error: null,
          result:
            cursor &&
            current.scope === scope &&
            current.service === usageStatsService &&
            current.result
              ? {
                  ...result,
                  items: [
                    ...new Map(
                      [...current.result.items, ...result.items].map((item) => [item.key, item]),
                    ).values(),
                  ],
                }
              : result,
        }));
      } catch (error) {
        if (versionRef.current !== version) return;
        logger.warn("[useAppUsageDetails] 读取统计明细失败", {
          range,
          error: getErrorMessage(error),
        });
        setState((current) => ({ ...current, loading: false, error: getErrorMessage(error) }));
      }
    },
    [enabled, modelId, projectKey, providerId, range, scope, search, timeZone, usageStatsService],
  );
  useEffect(() => {
    void load();
    return invalidateRequest;
  }, [invalidateRequest, load]);
  const current = state.scope === scope && state.service === usageStatsService;
  const result = enabled && current ? state.result : null;
  return {
    result,
    loading: enabled && (!current || state.loading),
    error: current ? state.error : null,
    retry: () => load(result?.nextCursor ?? undefined),
    loadMore: () => {
      if (result?.nextCursor && !state.loading) void load(result.nextCursor);
    },
  };
}

export function useCodingPlanUsageStats(
  range: CodingPlanUsageRange,
  options: {
    enabled?: boolean;
    preferredProviderId?: string;
    accountAccess?: ZCodeProviderAccountAccess | ZCodeAccountAccess;
    customStartDate?: string | null;
    customEndDate?: string | null;
  },
) {
  const { usageStatsService } = useServices();
  const requestScopeKey = [
    range,
    options.preferredProviderId ?? "",
    JSON.stringify(options.accountAccess ?? null),
    options.customStartDate?.trim() ?? "",
    options.customEndDate?.trim() ?? "",
  ].join("\0");
  const cachedUsage = codingPlanUsageAccessCache.get(usageStatsService)?.get(requestScopeKey);
  const [state, setState] = useState<CodingPlanUsageStatsState>({
    snapshot: cachedUsage?.snapshot ?? null,
    loading: false,
    error: null,
  });
  const latestSnapshotRef = useRef<CodingPlanUsageSnapshot | null>(cachedUsage?.snapshot ?? null);
  const requestVersionRef = useRef(0);
  const enabled = options.enabled ?? true;
  const preferredProviderId = options.preferredProviderId;
  const accountAccess = useStableAccountAccess(options.accountAccess);
  const customStartDate = options.customStartDate?.trim() || null;
  const customEndDate = options.customEndDate?.trim() || null;
  const requestIdentityKey = [
    preferredProviderId ?? "",
    JSON.stringify(accountAccess ?? null),
  ].join("\0");
  const lastRequestScopeKeyRef = useRef(requestIdentityKey);

  const refresh = useCallback(
    async (refreshOptions: { force?: boolean } = {}) => {
      if (!enabled || !preferredProviderId || !accountAccess) {
        latestSnapshotRef.current = null;
        setState({ snapshot: null, loading: false, error: null });
        return;
      }
      let serviceCache = codingPlanUsageAccessCache.get(usageStatsService);
      if (!serviceCache) {
        serviceCache = new Map();
        codingPlanUsageAccessCache.set(usageStatsService, serviceCache);
      }
      const cached = serviceCache.get(requestScopeKey);
      let request = cached?.inFlight;
      if (
        !request &&
        !refreshOptions.force &&
        cached?.snapshot &&
        !shouldRefreshCodingPlanUsageOnAccess({
          lastUpdatedAt: cached?.requestedAt ?? null,
          now: Date.now(),
        })
      ) {
        latestSnapshotRef.current = cached?.snapshot ?? null;
        setState({
          snapshot: cached?.snapshot ?? null,
          loading: false,
          error: null,
        });
        return;
      }
      const requestVersion = requestVersionRef.current + 1;
      requestVersionRef.current = requestVersion;
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const keepPreviousSnapshot = lastRequestScopeKeyRef.current === requestIdentityKey;
      lastRequestScopeKeyRef.current = requestIdentityKey;
      if (!request || refreshOptions.force) {
        request = usageStatsService.getCodingPlanUsageSnapshot({
          range,
          customStartDate,
          customEndDate,
          preferredProviderId,
          accountAccess,
          timeZone,
        });
        serviceCache.set(requestScopeKey, {
          // requestedAt 只能表示成功快照的生成时间。用请求开始时间预写空快照会
          // 导致同 scope 的后挂载实例把 pending 当成 fresh，并错过首个请求的成功或失败结果。
          snapshot: cached?.snapshot ?? null,
          requestedAt: cached?.inFlight ? null : (cached?.requestedAt ?? null),
          inFlight: request,
        });
      }
      setState((current) => ({
        // 切换 Z.AI/BigModel 时不能保留上一家 Coding Plan 的 monitor 快照；
        // 但同一 provider 切换 today/7d/30d 时保留旧快照，避免 Quota Remaining 和趋势区域闪空。
        snapshot: keepPreviousSnapshot ? current.snapshot : null,
        loading: true,
        error: null,
      }));
      try {
        const snapshot = await request;
        if (requestVersionRef.current !== requestVersion) {
          return;
        }
        if (serviceCache.get(requestScopeKey)?.inFlight === request) {
          serviceCache.set(requestScopeKey, {
            snapshot,
            requestedAt: Date.now(),
          });
        }
        latestSnapshotRef.current = snapshot;
        setState({ snapshot, loading: false, error: null });
      } catch (error) {
        if (requestVersionRef.current !== requestVersion) {
          return;
        }
        const message = getErrorMessage(error);
        logger.warn("[useCodingPlanUsageStats] 读取 Coding Plan 使用统计失败", {
          range,
          preferredProviderId,
          timeZone,
          error: message,
        });
        // 失败请求不能保留本次 access 预写入的 cache entry。
        // 否则 TTL 内重新打开同一组织会跳过真实请求，展示旧来源快照或静默空掉错误。
        if (serviceCache.get(requestScopeKey)?.inFlight === request) {
          serviceCache.delete(requestScopeKey);
        }
        latestSnapshotRef.current = null;
        setState({ snapshot: null, loading: false, error: message });
      }
    },
    [
      accountAccess,
      customEndDate,
      customStartDate,
      enabled,
      preferredProviderId,
      range,
      requestIdentityKey,
      requestScopeKey,
      usageStatsService,
    ],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { ...state, refresh };
}
