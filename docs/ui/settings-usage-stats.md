# Settings Usage Stats

设置页保留 App Usage / Coding Plan 两个独立数据域。本文定义 App Usage 面板、精确统计口径与只读明细查询；Coding Plan 的 monitor、额度和共享年度热力图行为不变。

实施状态（2026-11-28）：面板、只读明细链路及统计口径已实现；查询/日期专项17项和真实组件隔离浏览器23项通过。真实Electron重验在CLI构建阶段阻断，尚未执行统计断言；详细门禁与失败证据见[覆盖矩阵](../testing/usage-stats-e2e-coverage-matrix.md)。

## 数据来源与统计口径

- 唯一事实源是本地 Agent SQLite 的 `model_usage`、`turn_usage`、`tool_usage`，不扫描 session JSON，不使用字符数折算，不补造旧数据。
- 总 Token = `input_tokens + output_tokens`（`computed_total_tokens`）。reasoning/cache 是拆分项，不重复相加。本地观测不等于供应商计费账单。
- 计入所有已记录的调用，包括主对话、压缩、标题、子代理等已有记录。调用次数定义为记录到的 attempt 数，包含重试；界面明确提示，不冒充逻辑请求次数。
- 模型身份为 `(providerId, modelId)`，允许 null，未知值使用独立桶；同名不同供应商绝不合并。排行、趋势、最常用模型和下钻使用同一身份。
- 会话数统计窗口内具有 usage 活动的独立会话；对话轮数来自 turn，不能标为消息数。最长会话为已完成 turn 的 `duration_ms` 累加，文案为“最长会话活跃时长”。
- 软删除会话保留统计和下钻记录，但明细隐藏标题及路径，显示“已删除会话”；物理删除随数据库级联清除。查询不返回提示词、消息、工具输出或凭据。
- 项目优先使用稳定 `project_id`；缺省回退 `workspace_id`；再缺省进入独立未归属桶。键必须区分身份类型，禁止凭 basename 合并不同项目。

## 时间范围与性能

- 预设：`today`、`7d`、`30d`、`all`；默认 `7d`。
- 按调用端 IANA `timeZone` 的自然日计数，包含今天；7/30 日分别从 6/29 天前当地零时到查询时刻。开始包含、结束不包含。跨月、跨年、夏令时必须按每个日期的真实时区偏移处理，不能把当前偏移套给所有历史记录。
- 响应包含 `rangeStartDate`、`rangeEndDate`、`timeZone`、`generatedAt`，摘要包含 `peakDayDate`，峰值并列时取最早日期。空数据峰值日期为 null。
- 当前连续天数允许今天尚无用量时接续昨天；今天与昨天均无用量才为 0。
- `AppUsageRequest.summaryOnly` 用于累计指标：仍返回全量摘要，省略不使用的逐日模型序列、模型/工具排行与活动图查询。
- 普通 7/30 日返回连续日级数据，今天仅一个点；all 长期趋势按月聚合，`trendGranularity` 标明 `day` / `month`，避免返回全历史逐日×模型序列。all 活动图固定补齐截至今天的最近一年（365/366个自然日），空库或不足一年历史的缺失日补零；累计摘要继续覆盖全部历史，summaryOnly不生成活动点。
- 明细仅按需拉取，服务端搜索与游标分页，默认20，最大100。项目/会话明细按稳定身份键排序并以该键续页，冻结首屏查询结束时间；不得用仍会随调用完成而变化的Token聚合值作翻页边界。模型排行保持按Token降序。游标必须校验查询作用域，不得一次性把所有会话传给Renderer。

## 页面布局与交互

1. 标题区：范围控件、刷新与更新时间；注明本地数据、不上传及本地观测口径。
2. 累计主指标：突出累计 Token；次级显示单日峰值及日期、最长会话活跃时长、当前/最长连续天数。所有紧凑数字提供可聚焦的精确值提示或完整可访问名称。
3. 当前窗口指标：Token、活跃天数、活跃日均（Token / 活跃天数，空时为 0）、会话数、对话轮数和最常用模型，明确当前窗口日期。
4. 活跃分布：跟随所选窗口，用日级点阵表示用量；每一天可键盘聚焦并查看日期、精确 Token、轮数；all 注明仅最近一年。App Usage 独立实现，不改 Coding Plan 的共享 `UsageHeatmap`。
5. 趋势：显示 Y 轴，最多 6 条主模型与一条“其他模型”，所有序列之和必须与窗口总量对账；图例为可聚焦按钮、支持筛选，至少保留一条。Y 轴随可见序列峰值变化；显示峰值点，Tooltip 包含日期、完整总量、各可见模型用量与 Token 单位。
6. 模型：保留环图与联动横条清单，显示供应商、Token、占比、调用次数（含重试）。全部模型均可通过清单进入明细，“其他”只是图形聚合，不成为伪模型查询键。
7. 明细：模型 → 项目 → 会话；提供返回、服务端搜索、加载更多、错误重试和空态。展示输入/输出/总 Token、调用次数及会话数，已删除会话匿名。选择明细模型不改变趋势筛选。
8. 切范围、模型、项目、搜索或刷新后旧请求结果不得覆盖新作用域；切作用域立即隐藏旧数据，卸载使在途结果失效；刷新同步刷新累计、窗口和已打开明细。
9. 仅使用现有设置页内容宽度；按 DESIGN.md 使用语义色和 `text-ui-*`，适配窄屏、Zai Light/Dark 和五种语言。

## 只读查询契约

- 现有 `getAppUsageSnapshot(AppUsageRequest)` / `v4/usage/stats` 增加 `summaryOnly?: boolean`。
- 新增 `getAppUsageDetails(AppUsageDetailsRequest)` / `v4/usage/details`，复用同一 Host/CLI 链路并校验输入输出 schema。
- 请求：`range`、`timeZone?`、`providerId: string | null`、`modelId: string | null`、`projectKey?: string`、`search?: string`、`cursor?: string`、`limit?: number`。无 projectKey 返回项目，有 projectKey 返回会话。
- 响应：`level: "project" | "session"`、`items`、`nextCursor: string | null`。每项：`key: string`、`label: string | null`、`totalTokens`、`inputTokens`、`outputTokens`、`requestCount`、`sessionCount`、`deleted: boolean`。
- `key` 是不透明稳定键，仅返回到下一层请求；label 不包含敏感路径，删除记录 label 为 null。search 限长并参数化，不允许客户端 SQL。

```mermaid
sequenceDiagram
    participant UI as AppUsagePanel（筛选/分页展示）
    participant Hook as useAppUsageStats/Details（请求版本）
    participant Host as UsageStatsService/AgentService
    participant CLI as V4查询/SQLite（唯一统计owner）
    UI->>Hook: 改变范围/模型/搜索
    Hook->>Host: 带作用域的只读请求
    Host->>CLI: 校验参数后转发
    CLI-->>Host: 聚合快照或有界明细
    Host-->>Hook: 校验结果
    Hook-->>UI: 仅当前版本可提交
```

桌面 continuous 与手机 replayable 均使用注入的 Host 服务；不新建 Runtime、不进入 task snapshot/replay，不改变 owner/lease 或会话写入路径。

## Impact Brief

### Feature Summary

- 意图：完整优化 App Usage 面板与精确明细；层级 `presentation`、`validation`、只读查询契约；模式 `implementation-handoff`。
- 种子：AppUsagePanel、useAppUsageStats、createUsageStatsService、getAppUsageStats、queryAppUsage、buildAppUsageSnapshot。
- 不在范围：计费金额、供应商网络采集、Coding Plan 改版、会话持久化写入、设置页全局宽度。

### UI Surface Matrix

| 场景/入口              | 共享实现            | 展示owner/默认             | 校验/提交           | 权威owner        | 模式/隔离                     |
| ---------------------- | ------------------- | -------------------------- | ------------------- | ---------------- | ----------------------------- |
| Settings > App Usage   | hook/Host统计服务   | 面板范围7d，图例和下钻独立 | schema → v4只读查询 | CLI SQLite       | 桌面/手机同Host，不写会话     |
| Settings > Coding Plan | 图表基础设施/格式化 | CodingPlanUsagePanel       | monitor接口         | provider monitor | 不读取App Usage，不修改热力图 |

### Shared And Divergent Behavior

共享 ChartContainer、语义色、格式化和注入服务；范围、数据、热力图与下钻仅属于 App Usage。无新增写入路径、持久化缓存或恢复状态。

### Feature Relationships / State Owners And Commit Sinks

- must-inspect：UI → hook → usage service → Agent service → V4 → SQLite；契约字段必须贯通。
- should-inspect：同名供应商、请求重试、自然日/DST、软删除匿名与对账。
- invariant-only：Coding Plan monitor、共享年度热力图、手机复用Host；不触及会话写入。
- evidence-only：CLI query/builder测试、App Usage SQLite fixture/E2E；不将历史覆盖率当本次证据。

### Codegraph Evidence / Graph Drift Candidates / Graph Delta

当前环境无 codegraph 工具，使用精准符号检索核对上述直接调用链（语义深度2），不声称运行过图分析。现有 capability.app-usage / surface.app-usage-dashboard / service.usage-stats-bridge / persistence.usage-observability-db 仍成立；补充新查询种子和契约文档关系。旧文档的JSON扫描和字符估算是已确认漂移，本文替换为当前SQLite来源。

### Unresolved Questions / Clarification Log

用户要求完整执行已有分析。本轮采用保持现有数据纳入范围的默认：所有已记录调用、软删除继续计入、稳定项目身份；仅改变显示与只读查询，不引入统计重分类。产品规则无未决问题；执行阻塞见覆盖矩阵。

### Dimensions / Candidate Combinations / Pruning Decisions

- 时间：today/7d/30d/all × UTC/亚洲/DST；日期数学由CLI回归覆盖，不复制全部GUI组合。
- 身份：同名不同provider、未知模型、未归属项目、软删除；分别校验不合并/可对账/匿名。
- 请求：首次/切换/并发旧结果/分页/搜索/刷新/错误恢复；UI通过请求版本隔离。
- 展示：宽/窄、浅/深、中/英代表样本；五语言保持同键，不穷举全笛卡尔积。

### Accepted Cases / Matrix Backfill / E2E Handoff Notes

| Case     | Setup → Action                              | 断言                                     | 证据             |
| -------- | ------------------------------------------- | ---------------------------------------- | ---------------- |
| US-AU-01 | 空库 → 打开/刷新                            | 确定空态，所有指标为0，无远端monitor     | SQLite/E2E       |
| US-AU-02 | 多会话/模型/供应商 → 打开                   | 真Token、身份分离、累计/窗口明确         | CLI/E2E          |
| US-AU-03 | 超30天/DST边界 → 切范围                     | 自然日准确，累计不变，窗口跟随           | CLI/E2E          |
| US-AU-04 | 稀疏日期 → 聚焦活动点                       | 日期、精确Token、轮数；不变更Coding Plan | UI/E2E           |
| US-AU-05 | 7+模型 → 筛图例                             | 其他模型对账，可见轴/峰值，至少一条      | UI/E2E           |
| US-AU-06 | 多项目、20+会话、删除/未知 → 下钻/搜索/分页 | 参数化分页，无重复遗漏，匿名，对账       | CLI/E2E          |
| US-AU-07 | 在途请求 → 快切/刷新                        | 不显示旧作用域，无卸载后写入             | UI/E2E           |
| US-AU-08 | 长期大数据 → all/summaryOnly                | 摘要不生成日模型，长期按月，查询计划有界 | CLI回归/查询计划 |

更新既有 case catalog / coverage matrix；正式E2E沿用隔离SQLite fixture，不依赖真实Provider调用，新增场景未执行前不标green。

## Coding Plan 保留合同

- `UsageHeatmap` 保留52周/周日起始、每日/每周/累计模式与现有Tooltip。
- 模型/工具趋势保持并排柱状图及最多3个勾选项，积分/Token单位不变。
- 系统健康度固定近7日，不受App Usage筛选或下钻影响。
