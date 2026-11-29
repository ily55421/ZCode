import { createHash } from "node:crypto";
import { appUsageDetailsRequestSchema } from "@zcode/shared";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  AppUsageDetailsQueryInput,
  AppUsageDetailsQueryResult,
  AppUsageDayModelRow,
  AppUsageDayRow,
  AppUsageModelRow,
  AppUsageQueryInput,
  AppUsageQueryResult,
  AppUsageToolRow,
  TaskUsageQueryInput,
  TaskUsageQueryResult,
  ModelUsageRecord,
  ToolUsageRecord,
  TurnUsageRecord,
} from "@zcode/contracts";
import { encodeJson } from "../json.js";

// 用量事实永久保留；查询时间范围只负责筛选，写入时不能清理历史统计。
export async function recordModelUsage(db: DatabaseSync, input: ModelUsageRecord): Promise<void> {
  const computedTotalTokens =
    input.computedTotalTokens ??
    inputSideTokensFromNormalizedUsage(
      input.inputTokens,
      input.cacheCreationInputTokens,
      input.cacheReadInputTokens,
    ) + integer(input.outputTokens);

  // 数据库沿用 0010 创建的历史列名；领域层使用更准确的 reasoningLevel。
  db.prepare(
    `
      insert into model_usage (
        id,
        logical_request_id,
        attempt_index,
        session_id,
        turn_id,
        trace_id,
        span_id,
        assistant_message_id,
        parent_user_message_id,
        query_source,
        provider_id,
        model_id,
        variant,
        agent,
        mode,
        task_type,
        status,
        started_at,
        first_token_at,
        completed_at,
        duration_ms,
        time_to_first_token_ms,
        finish_reason,
        tool_call_count,
        input_tokens,
        output_tokens,
        reasoning_tokens,
        cache_creation_input_tokens,
        cache_read_input_tokens,
        provider_total_tokens,
        computed_total_tokens,
        retry_count,
        retryable,
        cancelled_by_user,
        context_exceeded,
        error_type,
        error_code,
        error_message,
        raw_usage_json,
        provider_metadata_json
      )
      values (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      on conflict(id) do update set
        logical_request_id = excluded.logical_request_id,
        attempt_index = excluded.attempt_index,
        session_id = excluded.session_id,
        turn_id = excluded.turn_id,
        trace_id = excluded.trace_id,
        span_id = excluded.span_id,
        assistant_message_id = excluded.assistant_message_id,
        parent_user_message_id = excluded.parent_user_message_id,
        query_source = excluded.query_source,
        provider_id = excluded.provider_id,
        model_id = excluded.model_id,
        variant = excluded.variant,
        agent = excluded.agent,
        mode = excluded.mode,
        task_type = excluded.task_type,
        status = excluded.status,
        started_at = excluded.started_at,
        first_token_at = excluded.first_token_at,
        completed_at = excluded.completed_at,
        duration_ms = excluded.duration_ms,
        time_to_first_token_ms = excluded.time_to_first_token_ms,
        finish_reason = excluded.finish_reason,
        tool_call_count = excluded.tool_call_count,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cache_creation_input_tokens = excluded.cache_creation_input_tokens,
        cache_read_input_tokens = excluded.cache_read_input_tokens,
        provider_total_tokens = excluded.provider_total_tokens,
        computed_total_tokens = excluded.computed_total_tokens,
        retry_count = excluded.retry_count,
        retryable = excluded.retryable,
        cancelled_by_user = excluded.cancelled_by_user,
        context_exceeded = excluded.context_exceeded,
        error_type = excluded.error_type,
        error_code = excluded.error_code,
        error_message = excluded.error_message,
        raw_usage_json = excluded.raw_usage_json,
        provider_metadata_json = excluded.provider_metadata_json
      `,
  ).run(
    input.id,
    input.logicalRequestId,
    integer(input.attemptIndex),
    input.sessionID,
    input.turnID ?? null,
    input.traceID ?? null,
    input.spanID ?? null,
    input.assistantMessageID ?? null,
    input.parentUserMessageID ?? null,
    input.querySource,
    input.providerId,
    input.modelId,
    input.reasoningLevel ?? null,
    input.agent ?? null,
    input.mode ?? null,
    input.taskType ?? null,
    input.status,
    input.startedAt,
    input.firstTokenAt ?? null,
    input.completedAt ?? null,
    input.durationMs ?? null,
    input.timeToFirstTokenMs ?? null,
    input.finishReason ?? null,
    integer(input.toolCallCount),
    integer(input.inputTokens),
    integer(input.outputTokens),
    integer(input.reasoningTokens),
    integer(input.cacheCreationInputTokens),
    integer(input.cacheReadInputTokens),
    input.providerTotalTokens ?? null,
    computedTotalTokens,
    integer(input.retryCount),
    boolean(input.retryable),
    boolean(input.cancelledByUser),
    boolean(input.contextExceeded),
    input.errorType ?? null,
    input.errorCode ?? null,
    input.errorMessage ?? null,
    encodeJson(input.rawUsage),
    encodeJson(input.providerMetadata),
  );
}

export async function upsertTurnUsage(db: DatabaseSync, input: TurnUsageRecord): Promise<void> {
  db.prepare(
    `
      insert into turn_usage (
        session_id,
        turn_id,
        trace_id,
        user_message_id,
        status,
        started_at,
        first_model_start_at,
        first_token_at,
        completed_at,
        duration_ms,
        time_to_first_token_ms,
        model_request_count,
        model_retry_count,
        tool_call_count,
        tool_error_count,
        input_tokens,
        output_tokens,
        reasoning_tokens,
        cache_creation_input_tokens,
        cache_read_input_tokens,
        computed_total_tokens,
        retryable,
        cancelled_by_user,
        context_exceeded,
        error_type,
        error_code
      )
      values (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      on conflict(session_id, turn_id) do update set
        trace_id = coalesce(excluded.trace_id, turn_usage.trace_id),
        user_message_id = coalesce(excluded.user_message_id, turn_usage.user_message_id),
        status = excluded.status,
        started_at = min(turn_usage.started_at, excluded.started_at),
        first_model_start_at = coalesce(turn_usage.first_model_start_at, excluded.first_model_start_at),
        first_token_at = coalesce(turn_usage.first_token_at, excluded.first_token_at),
        completed_at = coalesce(excluded.completed_at, turn_usage.completed_at),
        duration_ms = coalesce(excluded.duration_ms, turn_usage.duration_ms),
        time_to_first_token_ms = coalesce(excluded.time_to_first_token_ms, turn_usage.time_to_first_token_ms),
        model_request_count = excluded.model_request_count,
        model_retry_count = excluded.model_retry_count,
        tool_call_count = excluded.tool_call_count,
        tool_error_count = excluded.tool_error_count,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cache_creation_input_tokens = excluded.cache_creation_input_tokens,
        cache_read_input_tokens = excluded.cache_read_input_tokens,
        computed_total_tokens = excluded.computed_total_tokens,
        retryable = excluded.retryable,
        cancelled_by_user = excluded.cancelled_by_user,
        context_exceeded = excluded.context_exceeded,
        error_type = coalesce(excluded.error_type, turn_usage.error_type),
        error_code = coalesce(excluded.error_code, turn_usage.error_code)
      `,
  ).run(
    input.sessionID,
    input.turnID,
    input.traceID ?? null,
    input.userMessageID ?? null,
    input.status,
    input.startedAt,
    input.firstModelStartAt ?? null,
    input.firstTokenAt ?? null,
    input.completedAt ?? null,
    input.durationMs ?? null,
    input.timeToFirstTokenMs ?? null,
    integer(input.modelRequestCount),
    integer(input.modelRetryCount),
    integer(input.toolCallCount),
    integer(input.toolErrorCount),
    integer(input.inputTokens),
    integer(input.outputTokens),
    integer(input.reasoningTokens),
    integer(input.cacheCreationInputTokens),
    integer(input.cacheReadInputTokens),
    integer(input.computedTotalTokens),
    boolean(input.retryable),
    boolean(input.cancelledByUser),
    boolean(input.contextExceeded),
    input.errorType ?? null,
    input.errorCode ?? null,
  );
}

export async function upsertToolUsage(db: DatabaseSync, input: ToolUsageRecord): Promise<void> {
  db.prepare(
    `
      insert into tool_usage (
        id,
        session_id,
        turn_id,
        trace_id,
        tool_call_id,
        tool_name,
        side_effect_scope,
        read_only,
        destructive,
        approval_status,
        status,
        started_at,
        first_output_at,
        completed_at,
        duration_ms,
        time_to_first_output_ms,
        exit_code,
        output_bytes,
        stdout_bytes,
        stderr_bytes,
        truncated,
        retry_count,
        retryable,
        cancelled_by_user,
        error_type,
        error_code,
        error_message
      )
      values (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
      on conflict(id) do update set
        session_id = excluded.session_id,
        turn_id = coalesce(excluded.turn_id, tool_usage.turn_id),
        trace_id = coalesce(excluded.trace_id, tool_usage.trace_id),
        tool_call_id = excluded.tool_call_id,
        tool_name = case
          when excluded.tool_name = 'unknown' then tool_usage.tool_name
          else excluded.tool_name
        end,
        side_effect_scope = coalesce(excluded.side_effect_scope, tool_usage.side_effect_scope),
        read_only = coalesce(excluded.read_only, tool_usage.read_only),
        destructive = coalesce(excluded.destructive, tool_usage.destructive),
        approval_status = case
          when excluded.approval_status is null then tool_usage.approval_status
          when excluded.approval_status = 'none'
            and tool_usage.approval_status in ('requested', 'allowed', 'denied')
            then tool_usage.approval_status
          else excluded.approval_status
        end,
        status = case
          when tool_usage.status in ('completed', 'error', 'cancelled') and excluded.status = 'running'
            then tool_usage.status
          else excluded.status
        end,
        started_at = min(tool_usage.started_at, excluded.started_at),
        -- 回放可能先到较晚进度、再补更早事件；两列必须由同一组最早事实收敛。
        first_output_at = case
          when tool_usage.first_output_at is null then excluded.first_output_at
          when excluded.first_output_at is null then tool_usage.first_output_at
          else min(tool_usage.first_output_at, excluded.first_output_at)
        end,
        completed_at = coalesce(excluded.completed_at, tool_usage.completed_at),
        duration_ms = coalesce(excluded.duration_ms, tool_usage.duration_ms),
        time_to_first_output_ms = (
          case
            when tool_usage.first_output_at is null then excluded.first_output_at
            when excluded.first_output_at is null then tool_usage.first_output_at
            else min(tool_usage.first_output_at, excluded.first_output_at)
          end
        ) - min(tool_usage.started_at, excluded.started_at),
        exit_code = coalesce(excluded.exit_code, tool_usage.exit_code),
        output_bytes = max(tool_usage.output_bytes, excluded.output_bytes),
        stdout_bytes = max(tool_usage.stdout_bytes, excluded.stdout_bytes),
        stderr_bytes = max(tool_usage.stderr_bytes, excluded.stderr_bytes),
        truncated = max(tool_usage.truncated, excluded.truncated),
        retry_count = excluded.retry_count,
        retryable = excluded.retryable,
        cancelled_by_user = excluded.cancelled_by_user,
        error_type = coalesce(excluded.error_type, tool_usage.error_type),
        error_code = coalesce(excluded.error_code, tool_usage.error_code),
        error_message = coalesce(excluded.error_message, tool_usage.error_message)
      `,
  ).run(...toolUsageValues(input));
}

function toolUsageValues(input: ToolUsageRecord): SQLInputValue[] {
  return [
    input.id,
    input.sessionID,
    input.turnID ?? null,
    input.traceID ?? null,
    input.toolCallID,
    input.toolName,
    input.sideEffectScope ?? null,
    nullableBoolean(input.readOnly),
    nullableBoolean(input.destructive),
    input.approvalStatus ?? null,
    input.status,
    input.startedAt,
    input.firstOutputAt ?? null,
    input.completedAt ?? null,
    input.durationMs ?? null,
    input.firstOutputAt == null ? null : input.firstOutputAt - input.startedAt,
    input.exitCode ?? null,
    integer(input.outputBytes),
    integer(input.stdoutBytes),
    integer(input.stderrBytes),
    boolean(input.truncated),
    integer(input.retryCount),
    boolean(input.retryable),
    boolean(input.cancelledByUser),
    input.errorType ?? null,
    input.errorCode ?? null,
    input.errorMessage ?? null,
  ];
}

const USAGE_DAY_MS = 86_400_000;
const DETAILS_DEFAULT_LIMIT = 20;
const DETAILS_CURSOR_VERSION = 2;
const usageWindow = "started_at >= ? and started_at < ?";

export async function queryAppUsage(
  db: DatabaseSync,
  input: AppUsageQueryInput,
): Promise<AppUsageQueryResult> {
  const { since, until, summaryOnly } = input;
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone: input.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  // 固定偏移会把历史 DST 的零点归错日；SQLite 按每条事实的真实 IANA 日期聚合。
  const localDate = (value: SQLInputValue) => formatter.format(new Date(Number(value)));
  db.function("app_usage_day", { deterministic: true }, (value) =>
    Math.floor(Date.parse(localDate(value)) / USAGE_DAY_MS),
  );
  db.function("app_usage_period", { deterministic: true }, (value) => {
    const date = localDate(value);
    return Math.floor(
      Date.parse(input.trendGranularity === "month" ? `${date.slice(0, 7)}-01` : date) /
        USAGE_DAY_MS,
    );
  });
  const totals = db
    .prepare(`select
    coalesce(sum(computed_total_tokens), 0) as totalTokens,
    coalesce(sum(input_tokens), 0) as inputTokens,
    coalesce(sum(output_tokens), 0) as outputTokens,
    coalesce(sum(reasoning_tokens), 0) as reasoningTokens,
    coalesce(sum(cache_creation_input_tokens), 0) as cacheCreationTokens,
    coalesce(sum(cache_read_input_tokens), 0) as cacheReadTokens,
    count(*) as modelRequestCount,
    coalesce(sum(status = 'error'), 0) as modelErrorCount,
    avg(time_to_first_token_ms) as avgTimeToFirstTokenMs
    from model_usage where ${usageWindow}`)
    .get(since, until) as unknown as AppUsageQueryResult["totals"];
  const turnTotals = db
    .prepare(`select count(*) as totalTurns,
    avg(case when status = 'completed' then duration_ms end) as avgTurnDurationMs
    from turn_usage where ${usageWindow}`)
    .get(since, until) as unknown as AppUsageQueryResult["turnTotals"];
  // 标题/压缩等 model-only 会话与 tool-only 会话也有用量，不能只数 turn 表。
  const sessions = db
    .prepare(`select count(distinct session_id) as totalSessions from (
    select session_id from model_usage where ${usageWindow}
    union all select session_id from turn_usage where ${usageWindow}
    union all select session_id from tool_usage where ${usageWindow})`)
    .get(since, until, since, until, since, until) as { totalSessions: number };
  const longest = db
    .prepare(`select coalesce(max(duration), 0) as longestSessionMs from (
    select sum(duration_ms) as duration from turn_usage
    where ${usageWindow} and status = 'completed' group by session_id)`)
    .get(since, until) as { longestSessionMs: number };
  const toolTotals = db
    .prepare(`select count(*) as toolCallCount,
    coalesce(sum(status = 'error'), 0) as toolErrorCount
    from tool_usage where ${usageWindow}`)
    .get(since, until) as unknown as AppUsageQueryResult["toolTotals"];
  // 历史表身份列非空，空字符串作为缺失值统一映射到契约的 null 桶。
  const modelSql = `select nullif(provider_id, '') as providerId, nullif(model_id, '') as modelId,
    coalesce(sum(computed_total_tokens), 0) as totalTokens,
    coalesce(sum(input_tokens), 0) as inputTokens,
    coalesce(sum(output_tokens), 0) as outputTokens, count(*) as requestCount
    from model_usage where ${usageWindow} group by providerId, modelId
    order by totalTokens desc, providerId asc, modelId asc`;
  // 累计卡只要第一名，不能为了 favorite 查询/传输完整模型排行。
  const models = summaryOnly
    ? []
    : (db.prepare(modelSql).all(since, until) as unknown as AppUsageModelRow[]);
  const favoriteModel = summaryOnly
    ? ((db.prepare(`${modelSql} limit 1`).get(since, until) as unknown as
        | AppUsageModelRow
        | undefined) ?? null)
    : (models[0] ?? null);
  const tools = summaryOnly
    ? []
    : (db
        .prepare(`select tool_name as toolName, count(*) as callCount,
    coalesce(sum(status = 'error'), 0) as errorCount, avg(duration_ms) as avgDurationMs
    from tool_usage where ${usageWindow} group by tool_name order by callCount desc, tool_name`)
        .all(since, until) as unknown as AppUsageToolRow[]);
  // 稀疏日聚合只用于摘要的峰值/连续天数；summaryOnly 不另查活动图或日模型。
  const days = db
    .prepare(`select dayIndex, sum(totalTokens) as totalTokens,
    sum(turnCount) as turnCount, sum(toolCallCount) as toolCallCount from (
      select app_usage_day(started_at) as dayIndex, sum(computed_total_tokens) as totalTokens,
        0 as turnCount, 0 as toolCallCount from model_usage where ${usageWindow} group by dayIndex
      union all select app_usage_day(started_at) as dayIndex, 0, count(*), 0
        from turn_usage where ${usageWindow} group by dayIndex
      union all select app_usage_day(started_at) as dayIndex, 0, 0, count(*)
        from tool_usage where ${usageWindow} group by dayIndex
    ) group by dayIndex order by dayIndex`)
    .all(since, until, since, until, since, until) as unknown as AppUsageDayRow[];
  const dayModels = summaryOnly
    ? []
    : (db
        .prepare(`select app_usage_period(started_at) as dayIndex,
    nullif(provider_id, '') as providerId, nullif(model_id, '') as modelId, sum(computed_total_tokens) as totalTokens
    from model_usage where ${usageWindow} group by dayIndex, providerId, modelId
    order by dayIndex, providerId, modelId`)
        .all(since, until) as unknown as AppUsageDayModelRow[]);
  return {
    totals,
    turnTotals: { ...turnTotals, ...sessions, ...longest },
    toolTotals,
    models,
    tools,
    days,
    dayModels,
    favoriteModel,
  };
}

function usageKey(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function queryAppUsageDetails(
  db: DatabaseSync,
  input: AppUsageDetailsQueryInput,
): Promise<AppUsageDetailsQueryResult> {
  const { since, until: requestedUntil, ...request } = input;
  const params = appUsageDetailsRequestSchema.parse(request);
  const { projectKey, providerId, modelId } = params;
  const search = params.search ?? "";
  const limit = params.limit ?? DETAILS_DEFAULT_LIMIT;
  const scope = usageKey([
    params.range,
    since,
    params.timeZone ?? "UTC",
    providerId,
    modelId,
    projectKey ?? null,
    search,
  ]);
  let until = requestedUntil;
  let afterKey = "";
  if (params.cursor) {
    // 游标属于查询作用域而非 offset；冻结首屏上界，跨模型/搜索/日期复用必须失败。
    let cursor: Record<string, unknown>;
    try {
      cursor = JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      throw new Error("invalid_app_usage_cursor");
    }
    if (
      !cursor ||
      cursor.v !== DETAILS_CURSOR_VERSION ||
      cursor.scope !== scope ||
      typeof cursor.until !== "number" ||
      !Number.isSafeInteger(cursor.until) ||
      cursor.until < since ||
      cursor.until > requestedUntil ||
      typeof cursor.key !== "string" ||
      !/^[a-f0-9]{64}$/.test(cursor.key)
    ) {
      throw new Error("invalid_app_usage_cursor");
    }
    until = cursor.until;
    afterKey = cursor.key;
  }
  db.function("app_usage_project_key", { deterministic: true }, (project, workspace) =>
    usageKey(
      project ? ["project", project] : workspace ? ["workspace", workspace] : ["unassigned"],
    ),
  );
  db.function("app_usage_session_key", { deterministic: true }, (id) => usageKey(["session", id]));
  db.function(
    "app_usage_project_label",
    { deterministic: true },
    (directory) =>
      String(directory ?? "")
        .split(/[\\/]/)
        .filter(Boolean)
        .at(-1) ?? null,
  );
  const level = projectKey ? "session" : "project";
  // 先按索引窗口与模型筛选事实，再联 session 元数据；不扫描 JSON 或向 Host 发送所有会话。
  // 删除匿名发生在搜索之前，避免原始标题/目录通过搜索结果泄漏。
  // 调用完成会改变 Token 聚合值；仅以稳定身份键续页，避免未读项越过游标而漏项。
  const rows = db
    .prepare(`with facts as (
    select session_id, sum(computed_total_tokens) as totalTokens, sum(input_tokens) as inputTokens,
      sum(output_tokens) as outputTokens, count(*) as requestCount
    from model_usage where ${usageWindow} and nullif(provider_id, '') is ? and nullif(model_id, '') is ? group by session_id
  ), visible as (
    select f.*, app_usage_project_key(s.project_id, s.workspace_id) as projectKey,
      app_usage_session_key(s.id) as sessionKey,
      case when s.time_deleted is null then s.title end as sessionLabel,
      case when s.time_deleted is null then app_usage_project_label(s.directory) end as projectLabel,
      s.time_deleted is not null as deleted
    from facts f join session s on s.id = f.session_id
  ), grouped as (
    select ${projectKey ? "sessionKey" : "projectKey"} as key,
      min(${projectKey ? "sessionLabel" : "projectLabel"}) as label,
      sum(totalTokens) as totalTokens, sum(inputTokens) as inputTokens,
      sum(outputTokens) as outputTokens, sum(requestCount) as requestCount,
      count(*) as sessionCount, min(deleted) as deleted
    from visible ${projectKey ? "where projectKey = ?" : ""} group by key
  ) select * from grouped
    where (? = '' or instr(lower(coalesce(label, '')), lower(?)) > 0)
      and key > ?
    order by key asc limit ?`)
    .all(
      since,
      until,
      providerId,
      modelId,
      ...(projectKey ? [projectKey] : []),
      search,
      search,
      afterKey,
      limit + 1,
    ) as unknown as Array<
    Omit<AppUsageDetailsQueryResult["items"][number], "deleted"> & { deleted: number }
  >;
  const items = rows.slice(0, limit).map((row) => ({ ...row, deleted: Boolean(row.deleted) }));
  const last = items.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            v: DETAILS_CURSOR_VERSION,
            scope,
            until,
            key: last.key,
          }),
        ).toString("base64url")
      : null;
  return { level, items, nextCursor };
}

export async function queryTaskUsage(
  db: DatabaseSync,
  input: TaskUsageQueryInput,
): Promise<TaskUsageQueryResult> {
  const rows = db
    .prepare(
      `select
         id,
         query_source as querySource,
         status,
         input_tokens as inputTokens,
         output_tokens as outputTokens,
         reasoning_tokens as reasoningTokens,
         cache_creation_input_tokens as cacheCreationTokens,
         cache_read_input_tokens as cacheReadTokens,
         computed_total_tokens as computedTotalTokens,
         provider_total_tokens as providerTotalTokens
       from model_usage
       where session_id = ?
       order by started_at asc, id asc`,
    )
    .all(input.sessionID) as Array<{
    cacheCreationTokens: number;
    cacheReadTokens: number;
    computedTotalTokens: number;
    inputTokens: number;
    outputTokens: number;
    providerTotalTokens: number | null;
    querySource: string;
    reasoningTokens: number;
    status: string;
  }>;

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheCreationTokens = 0;
  let cacheReadTokens = 0;
  let modelErrorCount = 0;
  const inputBaselineBySource: Record<string, number> = {};

  for (const row of rows) {
    const rawTotalTokens = Number(row.providerTotalTokens ?? row.computedTotalTokens ?? 0);
    const inputSideTokens = inputSideTokensFromStoredUsage(row);
    const source = taskUsageInputBaselineSource(row.querySource);
    const incrementalInputTokens =
      source === undefined
        ? inputSideTokens
        : Math.max(0, inputSideTokens - (inputBaselineBySource[source] ?? 0));
    if (source !== undefined) {
      // 压缩会让后续 context input 变小；累计消耗不能因此回扣历史，
      // 但 baseline 必须降到压缩后的值，后续新增轮次才能继续按增量计算。
      inputBaselineBySource[source] = inputSideTokens;
    }

    const nonInputTokens = Math.max(0, rawTotalTokens - inputSideTokens);
    const rowOutputTokens = Number(row.outputTokens ?? 0);
    const rowReasoningTokens = Number(row.reasoningTokens ?? 0);
    totalTokens += incrementalInputTokens + nonInputTokens;
    inputTokens += incrementalInputTokens;
    outputTokens += rowOutputTokens;
    reasoningTokens += rowReasoningTokens;
    if (source === undefined) {
      cacheCreationTokens += Number(row.cacheCreationTokens ?? 0);
      cacheReadTokens += Number(row.cacheReadTokens ?? 0);
    }
    if (row.status === "error") {
      modelErrorCount += 1;
    }
  }

  return {
    sessionID: input.sessionID,
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
    modelRequestCount: rows.length,
    modelErrorCount,
    inputBaselineBySource,
  };
}

function inputSideTokensFromNormalizedUsage(
  inputTokens: number | null | undefined,
  cacheCreationTokens: number | null | undefined,
  cacheReadTokens: number | null | undefined,
): number {
  const input = integer(inputTokens);
  if (input > 0) {
    return input;
  }
  return integer(cacheCreationTokens) + integer(cacheReadTokens);
}

function inputSideTokensFromStoredUsage(row: {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  computedTotalTokens: number;
  inputTokens: number;
  outputTokens: number;
  providerTotalTokens: number | null;
}): number {
  const input = integer(row.inputTokens);
  const cache = integer(row.cacheCreationTokens) + integer(row.cacheReadTokens);
  if (input <= 0) {
    return cache;
  }
  if (cache <= 0) {
    return input;
  }

  const output = integer(row.outputTokens);
  const total = integer(row.providerTotalTokens ?? row.computedTotalTokens);
  if (total > 0) {
    const totalInputDistance = Math.abs(total - (input + output));
    const noCacheInputDistance = Math.abs(total - (input + cache + output));
    if (noCacheInputDistance < totalInputDistance) {
      return input + cache;
    }
  }

  // AI SDK v6 写入的 inputTokens 已经是 total input；历史表里 cache 字段只是 breakdown。
  // task usage 和 compact 基线不能再把 cache read/write 叠到 inputTokens 上。
  return input;
}

function taskUsageInputBaselineSource(querySource: string): string | undefined {
  if (
    querySource === "main_turn" ||
    querySource === "subagent" ||
    querySource === "workflow_child"
  ) {
    return querySource;
  }
  return undefined;
}

function integer(value: number | null | undefined): number {
  // providerTotalTokens 这类旧记录字段可能是 null；adapters 独立 tsc 需要先完成类型收窄。
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function boolean(value: boolean | undefined): number {
  return value ? 1 : 0;
}

function nullableBoolean(value: boolean | undefined): number | null {
  return value === undefined ? null : boolean(value);
}
