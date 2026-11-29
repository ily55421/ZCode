# Usage Observability

## Goal

Persist long-lived usage facts for `/usage` and local diagnostics. The data answers:

- Daily token usage by provider and model.
- Daily user turn count, similar to an activity heatmap.
- Model latency versus tool latency versus whole-turn latency.
- Cache hit and cache creation token volume.
- Error, retry, cancellation, and context-overflow rates.

Usage observability is not a billing ledger. Model, turn, and tool usage facts are retained
indefinitely, with no automatic age-based deletion on startup, writes, or queries.

## Source Of Truth

`model_usage` is the canonical token source. One row represents one recorded model attempt,
including retries, main turns, compact summaries, title generation, target completion verification,
workflow child sessions, and subagents. Request counts count attempts, not logical requests.

`message` and `part` may keep token snapshots for transcript rendering, but `/usage` must not read
them as the canonical source after this migration. `part` is a UI transcript unit, not a billing or
usage unit.

## Token Fields

Persist provider-normalized token fields separately:

- `input_tokens`
- `output_tokens`
- `reasoning_tokens`
- `cache_creation_input_tokens`
- `cache_read_input_tokens`
- `provider_total_tokens`
- `computed_total_tokens`

`input_tokens` stores provider-normalized total input. For AI SDK v6 Anthropic
usage this already includes ordinary input, cache-hit input, and cache-write
input. `cache_read_input_tokens` is cache-hit volume and
`cache_creation_input_tokens` is cache-write volume; both stay separate only as
breakdown fields so `/usage` can render cache behavior without hiding it.

`computed_total_tokens` is:

```text
input_tokens + output_tokens
```

`reasoning_tokens` is stored as its own provider detail. It is not added to `computed_total_tokens`
by default because providers may already include it in output totals.

## Tables

### `model_usage`

One row per recorded model attempt. The row includes logical request identity, attempt index,
query source, provider/model identity, latency, token split, retry/error flags, and raw usage JSON.

### `turn_usage`

One row per user turn. The row aggregates model usage and tool usage for that turn. It is the source
for activity-style turn counts and loop-level latency.

### `tool_usage`

One row per tool call. The row tracks tool name, side-effect metadata, approval status, latency,
output byte counts, truncation, errors, and cancellation flags.

Rollups are intentionally deferred. `/usage` groups facts within the requested time range directly;
if queries grow expensive later, daily rollups can be rebuilt from the retained facts.

## Retention

`model_usage`, `turn_usage`, and `tool_usage` have no retention cutoff. Writing a new fact or
updating an existing fact must not delete older facts, including records older than 30 days or a year.
Closing and reopening the database must preserve the same history.

```text
Runtime usage events → CLI-owned SQLite write/upsert → retained usage facts
                                                    → requested-range aggregation
```

The store exposes no time-based `pruneUsage` operation. Remove the former 30-day constants, automatic
pruning calls, store method, and port capability together. Usage write capability detection must
only require the existing write methods; it must not depend on a removed cleanup method.

Query ranges remain filters, not retention policies: `since=0` includes all retained history, while
7-day and 30-day queries include only their requested windows. No schema migration is needed.
Previously pruned data cannot be restored by this change. Explicit session/data deletion keeps its
existing behavior; indefinite retention means no automatic expiry, not protection from user deletion.

## Write Points

- Runtime writes `model_usage` after every successful `ModelComplete` and after model request
  failures when a request reached the runtime boundary.
- 明确超窗且无有效输出的 finish 在 Adapter 归一为失败；若 provider 已报告 usage，将其保留在
  `model_request_failed.usage`。既有失败记账消费该事实，不添加额外 usage 数组。
  Turn 和 Subagent 汇总计入失败事件的 usage；成功响应仍只从 `ModelComplete` 计入，避免双计。
  记账在 Reactive Compact 前完成，压缩成功、失败、禁用和取消均不得遗漏原请求。
- Runtime writes `turn_usage` at turn completion or turn error.
- Runtime writes `tool_usage` from tool lifecycle events:
  `tool_call_scheduled`, `permission_requested`, `permission_resolved`,
  `permission_denied`, `tool_call_started`, `tool_call_progress`, `tool_call_result`, and
  `tool_call_error`.

All writes must use trace/session/turn identifiers already present in the runtime trace context.
Statistics rows must not store full prompts, full tool input/output, secrets, tokens, cookies, or
private file contents.

## Full-chain local diagnostics (2026-11-29)

JSONL is the detailed stage diagnostic index, while SQLite remains the canonical usage aggregate. This change adds no span table, retention change, UI protocol, or external exporter. Reuse trace/session/turn/step/logical/request/batch/tool-call correlation; unavailable links are omitted, never inferred. Actual storage completion, event publication, protocol write and remote consumption remain different boundaries.

Stage records cover admission, model attempts, tool assembly/drain, queue/dispatch, executor/adapter phases, event-store/durable/usage/sinks, result settlement, post-settlement tail and next request preparation. Monotonic durations and wall-clock endpoints are recorded without redefining existing duration fields. Usage-write failure remains business-isolated but is visible as a failed storage phase; a completed settlement does not imply successful usage persistence if the existing isolated writer failed.

Acceptance requires real JSONL flush and SQLite close/reopen checks, not only in-memory event assertions. Repeated lifecycle events must not duplicate usage; no output or permission evidence remains unknown. Disk failures, overflow and unclosed stages must be diagnosable. Full inputs, commands, results, secrets and private file contents never become monitoring fields.

## First-batch data quality and correlation (2026-11-29)

Status: implemented and verified with targeted regressions and direct package gates; aggregate
CLI typecheck and full formatting blockers are recorded in
[the execution log](tool/efficiency-optimization-execution-log.md). Historical rows are not
rewritten and no SQLite schema migration is introduced in this batch.

### Facts and owners

- Runtime remains the lifecycle owner; `appendEvent` is the accepted event path. Turn tool-error
  counts must include executor terminal events even though those events do not all enter the
  model loop's local event array. Count distinct tool-call IDs per turn, including streamed,
  cancelled and early rejected calls; duplicate delivery must not double count. Handler output
  failures keep their existing completed/result semantics in this batch.
- `first_output_at` means an observed non-empty progress output, never a completion fallback.
  Without an observation, both first-output fields stay null. SQLite owns the merged fact:
  earliest observed output and earliest start determine the paired duration, including delayed
  or repeated events. Completion must not overwrite either with a different boundary.
- Permission events own approval facts. Result settlement does not assert `none`. Unknown stays
  null; requested/allowed/denied cannot be erased by a later scheduled/result upsert. This batch
  does not repair historical approval or first-output facts from incomplete evidence.

### Cross-stage association and timing

Reuse the real model-step identity, assign one logical call per core request, and reuse the
adapter's physical `requestId` for each provider attempt. Propagate structured `stepId`,
`logicalCallId`, `requestId`, `toolCallId` and `batchId` through the existing request, generated
calls, executor summaries and settlement summaries. A retry has a new physical request ID;
streamed tools retain the attempt that generated them. An unavailable association is omitted,
never inferred from timestamps or an unrelated trace. These high-cardinality IDs are log/trace
fields, never metric labels. Existing SQLite columns and public tool input/output remain intact.

Runtime measures `toolResultsSettlementMs` around the existing complete settlement operation
(including usage, media, part, checkpoint, recovery anchor and batch attachments). It emits one
compact batch summary with completed/error/cancelled outcome; partial failure must not be
reported as successful persistence. `nextRequestPreparationMs` measures the actual next loop
preparation before model invocation, separately from provider time, after settlement has finished.
Process-local durations use a monotonic clock. Existing `durationMs`, `handlerMs`, executor
`totalMs`, result publication and terminal-duration semantics do not change.

```mermaid
sequenceDiagram
  participant R as Runtime (step/logical call owner)
  participant P as Provider adapter (physical request owner)
  participant E as Existing executor
  participant S as Existing settlement / SQLite
  R->>R: Prepare request (monotonic duration)
  R->>P: stepId + logicalCallId
  P-->>R: attempt requestId + generated toolCallId
  R->>E: inherited association + batchId
  E->>R: accepted lifecycle / terminal events
  R->>S: settle results and required recovery facts
  S-->>R: settlement completed
  R->>R: batch summary; prepare next request
```

Desktop continuous delivery and mobile replayable delivery still consume the same persisted
session facts. Diagnostic summaries introduce no queue, replay owner, permission decision or
new scheduling policy; cancellation and stale-run checks remain at existing boundaries.

### Build identity and regression acceptance

Record runtime instance ID, runtime version, build commit, bundle hash and telemetry schema
version at startup and make the same identity available to terminal diagnostics. Build facts
come from the existing build/bootstrap adapter; unavailable commit/hash stay null. Do not hash
source or run Git on each tool invocation, and do not label the source checkout's HEAD as the
identity of an installed bundle. No command, arguments, file contents or output is added to logs.

Regression evidence must cover: real executor failure -> non-zero turn tool errors; duplicate
and streamed terminal handling; no-output and progress/completion/replay first-output coherence;
approval preservation; distinct attempts with one logical call; streamed and post-stream tool
association; settlement/preparation boundaries and failure/cancellation outcomes; exact or null
build identity. Run affected CLI package tests, root typecheck/lint and architecture checks.
Performance p50/p95 and fixed real-provider task comparisons remain unmeasured until a controlled
before/after sample is collected; passing code tests is not a speedup claim.

## `/usage` Query Shape

Daily model usage:

```sql
select
  date(started_at / 1000, 'unixepoch', 'localtime') as day,
  provider_id,
  model_id,
  sum(input_tokens) as input_tokens,
  sum(output_tokens) as output_tokens,
  sum(cache_creation_input_tokens) as cache_creation_input_tokens,
  sum(cache_read_input_tokens) as cache_read_input_tokens,
  sum(computed_total_tokens) as computed_total_tokens,
  count(*) as model_request_count,
  avg(duration_ms) as avg_duration_ms,
  avg(time_to_first_token_ms) as avg_time_to_first_token_ms
from model_usage
where started_at >= ?
group by day, provider_id, model_id
order by day asc;
```

Daily turn activity:

```sql
select
  date(started_at / 1000, 'unixepoch', 'localtime') as day,
  count(*) as turn_count,
  sum(computed_total_tokens) as computed_total_tokens
from turn_usage
where started_at >= ?
group by day
order by day asc;
```

Tool latency:

```sql
select
  tool_name,
  count(*) as calls,
  avg(duration_ms) as avg_duration_ms,
  sum(case when status = 'error' then 1 else 0 end) as error_count
from tool_usage
where started_at >= ?
group by tool_name
order by calls desc;
```

## Tests

- SQLite migration creates all usage tables and indexes.
- SQLite usage repository retains model, turn, and tool rows older than a year after writes,
  updates, and database reopening.
- All-time queries include historical facts; explicit 30-day queries still exclude them.
- Runtime usage recording works with a store that has no cleanup capability.
- Runtime records main-turn model usage, turn usage, and tool usage.
- Runtime records non-transcript model calls such as session title generation and compact through
  the same `model_usage` path.

## App Usage read contract

- SQLite remains the single owner. Host `IUsageStatsService.getAppUsageSnapshot` and
  `getAppUsageDetails(AppUsageDetailsRequest): Promise<AppUsageDetailsResult>` forward through
  AgentService and validated `v4/usage/stats` / `v4/usage/details`; no session JSON scans or writes.
- Ranges are `today`, `7d`, `30d`, `all`. IANA `timeZone` defines calendar days including today;
  query intervals are `[local midnight of first date, generatedAt)`. Historical DST uses each
  timestamp's real offset. Invalid zones fail input validation. Omitted zone uses the CLI system zone.
- Snapshot exposes `rangeStartDate`, `rangeEndDate`, `trendGranularity: day | month`, and
  `summary.peakDayDate` (null when empty, earliest date for tied peaks). All model identities,
  favorites and trend series use `(providerId, modelId)`, with null as a separate identity.
- Sessions include distinct IDs from all three usage sources. Completed turn duration defines
  longest session active time. Current streak may end yesterday when today has no activity.
- `summaryOnly` returns the complete summary including favorite model, skips full model/tool
  rankings, period-model and heatmap construction. Sparse daily aggregates still serve summary
  peak/streak computations. `all` model trends are monthly; activity covers at most the latest
  calendar year, while summaries cover all retained history. Empty data never starts at epoch.
- Details accept range/timeZone, required nullable providerId/modelId, optional projectKey,
  search (at most 200 characters), cursor and limit (default 20, maximum 100). Without projectKey
  they return projects; with it sessions. Result is `{level, items, nextCursor}`. Each item has
  opaque stable key, nullable label, total/input/output Tokens, requestCount, sessionCount, deleted.
- Project identity prefers project_id, then workspace_id, then an unassigned bucket; identity
  types remain distinct. Labels expose only a directory basename or session title. Soft-deleted
  sessions remain counted but titles/paths are never returned or searched. Fully deleted project
  buckets also have null labels. Physical deletion follows existing SQLite cascades.
- Search is literal, parameterized and applied before paging. Stable ordering is totalTokens
  descending, opaque key ascending. Cursor binds range, start date, zone, model/provider,
  project and normalized search; it fixes the first page's exclusive upper bound and rejects
  malformed or different-scope cursors. Page queries return at most limit + 1 aggregate rows.

Regression acceptance: provider names do not merge; DST spring/fall boundaries and local
midnight match natural dates; zero/long-history and yesterday streaks are bounded; detail
pagination/search/deletion/null buckets reconcile totals; retry attempts count individually;
range predicates use usage time indexes at scale; summaryOnly omits unused ranking/series queries.
