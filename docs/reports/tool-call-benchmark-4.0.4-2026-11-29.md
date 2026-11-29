# ZCode 4.0.4 工具调用链路与执行效率基准报告

- 日期：2026-11-29；报告中的业务时间统一为本机 UTC+08:00。
- 类型：升级后真实流量的观测基准。未进行固定负载压测、同题 A/B 或最大吞吐量测试。
- 主样本窗口：16:15:33.875 ≤ 时间 < 16:18:52.119；排除本次诊断请求及其子代理产生的调用。
- 核心结论：当前完整任务的主要耗时在模型请求；本地执行链路没有显示普遍性拥塞，但工具性能遥测存在已复现的类型校验缺陷。

## 1. 结论与处理顺序

| 优先级 | 发现 | 证据 | 判断与建议 |
| --- | --- | --- | --- |
| P1 | 工具性能遥测被拒收 | 15 次工具完成均伴随 `v4.telemetry.normalize` 错误，路径为 `performance.totalMs`，要求整数却收到小数 | 已确认观测链路缺陷。先统一生产者与协议 schema 的精度约定，再核验终态耗时是否完整送达消费者；不能把它记为工具执行失败 |
| P1 | 模型往返主导任务时间 | 117.460 秒任务中，模型网络区间并集 106.142 秒，占 90.36%；12 次模型往返 | 优先减少可合并的模型往返，控制无关上下文；再用固定任务验证。现有数据不能区分网络、代理转发、服务端排队与模型计算各自的贡献 |
| P2 | 一次 Bash 保序等待形成调度长尾 | 15 次 dispatch 中 14 次等待不超过 5.461 毫秒，另一次为 1,636.634 毫秒；当时全局峰值活跃数为 2，并发配置为 10 | 源码确认 Bash 为 `concurrentSafe: false`，符合当前保序规则。不是已证实的并发池耗尽缺陷，也不应直接调高并发上限或绕过保序 |
| P2 | MCP 冷启动与权限失败 | 两次启动完成耗时 4.243 / 2.821 秒；两次 HTTP 连接返回 `no permission` | 对首用体验有影响；权限问题应独立处理。这些启动发生在主任务前，不能累计到该任务的 117.460 秒中 |
| P2 | 数据库与日志的首响应口径不一致 | 日志覆盖 12/12 次首内容；数据库 TTFT 只有 9/12，空值的 3 次日志首内容均为 `tool` | 源码确认数据库只取文本/推理 delta，这是口径差异，未证实为漏记 bug；避免用数据库的 9 条直接代表完整的首内容样本 |
| P3 | 协议输出有流量优化空间 | 46 个输出汇总共 1,585 次写入、17.454 MB，最大单汇总 5.163 MB | 候选问题；当前背压、写错误、观测丢弃均为 0。缺少消息类型、单消息体积及渲染帧耗时，不能认定 UI 已被阻塞 |

**适用范围：**以上新版执行效率结论主要来自 1 个完整任务、12 次模型请求、15 次工具调用。足以建立初始基准并定位本次已发生的缺陷，不足以证明全场景性能、稳定 P95 或升级收益。

## 2. 版本与数据来源

| 项目 | 核验结果 |
| --- | --- |
| 安装桌面版本 | `app.asar` 内 `package.json`：`@zcode/desktop` **4.0.4** |
| 最新安装文件时间 | 2026-11-29 16:03:46～16:03:48；这是文件时间证据，不代表精确完成安装的审计事件 |
| 新版运行首次身份记录 | 2026-11-29 16:15:33.875 / 16:15:33.907，两个运行实例 |
| CLI 内部版本 | `runtimeVersion=0.18.0`，与桌面产品版本属于不同版本字段 |
| 遥测 schema | `telemetrySchemaVersion=6` |
| 运行构建提交水印 | `9d2aaf1462fcf6e99f2412fe3d6117d1ccca0843` |
| 安装 CLI bundle | `%LOCALAPPDATA%/Programs/zcodex/resources/glm/zcode.cjs`，15,874,043 字节 |
| bundle SHA-256 | `eb3597a9442fcd35d7525b22b544161681522fc2820e76c77c21b156053ce9f1`；实际安装文件与运行日志指纹一致 |
| 检出源码 HEAD | `cc0fcc7f30118dc296c8c19171c8cde342ab9f78` |
| 工作区基线检查 | 新鲜；与对应 origin 分支同步，相对 origin/main ahead 4 / behind 0 |

提交水印与当前 HEAD 不同，不能单凭这一点断言运行了旧代码。已通过安装版本、运行日志指纹、磁盘 bundle 实际哈希与新版分阶段事件交叉确认本次分析对象。构建内容与提交树完全一致与否，需要构建时的 dirty/source 内容清单才能进一步证明。

只读数据来源：

1. `%USERPROFILE%/.zcode/cli/log/zcode-2026-11-28.jsonl` 与 `zcode-2026-11-29.jsonl`：共解析 176,950 条有效 JSON，未遇到无效 JSON；只取记录的文件字节前缀，避免统计过程中持续追加导致样本漂移。
2. `%USERPROFILE%/.zcode/cli/db/db.sqlite`：使用 `mode=ro`、`query_only=on` 和显式读事务读取 `model_usage`、`tool_usage`、`turn_usage`；正常读取 WAL，没有使用会忽略活跃 WAL 的 immutable 模式。
3. 安装包 manifest、CLI bundle，以及当前源码中的观测生产者和协议定义。

原始日志、数据库、命令正文、文件内容、端点和用户提示未复制进报告附件。附件只保留聚合数值及以 M01/T01 等别名表示的计时明细。

## 3. 样本与统计规则

- 主样本同时要求运行 bundle 指纹匹配、时间落在上述业务窗口内；该窗口匹配 2,620 条日志，完整业务任务发生于 **16:16:44.452～16:18:41.912**。
- 日志与数据库交叉吻合：模型完成 12 次，工具完成 15 次，任务完成 1 次。模型重试 0，工具执行错误 0；这是样本结果，不是总体故障率估计。
- 同名 `model.request.completed` 有 `adapters.model` 与 `core.runtime` 两层，各 12 条；不能相加为 24 次请求。网络计时使用 `model.network.completed`，请求数用数据库校验。
- 首响分解通过同一运行实例、request、attempt 关联 `ttft.model.*` 的 `context.at` 后相减；它表示首内容，可为文本、推理或工具调用，不等于首次显示给用户的文本。
- 分位数使用 nearest rank，即排序后第 `ceil(p×N)` 个值。N=12、15 时 P95 等于样本最大值；报告中的 P95 是描述统计，不是服务等级结论。
- 关键路径用日志完成时间减对应 `durationMs` 重建区间，裁剪至任务起止，取并集并去除模型/工具重叠。日志时间为毫秒级，区间分解是近似值。
- 工具的 `durationMs`、`performance.totalMs`、`terminalDurationMs` 边界不同。按各自名称分别报告，不把嵌套 stage、barrier 与外层耗时直接相加。
- 历史数据按另一个已识别 bundle 指纹隔离，仅作范围参照；工作负载、上下文与并发不同，不用于计算版本提升百分比。

## 4. 主任务关键路径

| 区间分类 | 去重时间 | 占任务时间 |
| --- | ---: | ---: |
| 模型请求网络区间并集 | 106.142 秒 | 90.36% |
| 工具执行独占区间 | 9.773 秒 | 8.32% |
| 其他与未分配区间 | 1.545 秒 | 1.32% |
| 合计 | **117.460 秒** | **100.00%** |

工具区间并集为 10.443 秒，其中 0.670 秒与模型区间重叠；不能把工具原始累计 10.467 秒再加到模型时间上。其他区间包含准备、事件发布、结算及未覆盖间隙，不能全部归因于某一个模块或纯 CPU 运算。

```mermaid
pie title 主任务时间分解（区间去重）
  "模型请求 106.142 秒" : 106.142
  "工具独占 9.773 秒" : 9.773
  "其他 1.545 秒" : 1.545
```

```mermaid
sequenceDiagram
  participant R as Runtime：任务与事件所有者
  participant M as 模型适配器：请求与流
  participant S as 调度器：并发与保序
  participant E as Executor：权限与工具执行
  participant D as SQLite：用量与持久化
  participant G as v4 网关与协议输出
  R->>M: 准备、admission、setup、请求
  M-->>R: headers、首内容、工具调用、流完成
  R->>S: 工具调度（符合条件的只读工具可提前）
  S->>E: 通过并发与保序约束后 dispatch
  E-->>R: 结果与性能（totalMs 为小数）
  R->>D: 记录用量及完成状态
  R->>G: 工具终态遥测
  G-->>G: totalMs 整数校验失败（样本 15 次）
  R->>R: 结算、继续下一次模型请求
```

## 5. 模型侧基准

单位：秒；主样本均为已配置的 `gpt-6.1-sol` 主任务请求。

| 指标 | N | P50 | P90 | P95 / 样本最大 | 均值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 网络请求完成 | 12 | 7.789 | 13.601 | 13.677 | 8.845 |
| 请求开始 → 响应头 | 12 | 3.561 | 7.964 | 9.256 | 4.540 |
| 响应头 → 首内容 | 12 | 2.387 | 4.570 | 7.096 | 2.942 |
| 请求开始 → 首内容 | 12 | 7.006 | 12.226 | 12.926 | 7.482 |
| 数据库存储的模型请求总耗时 | 12 | 7.841 | 13.655 | 13.738 | 8.900 |

不同请求可能分别贡献各列分位数，不能把“响应头 P95”与“响应头后 P95”相加得到总 P95。

- 12 次请求累计输入 **2,200,655 tokens**，单次范围 **150,855～202,181**，平均 **183,387.9**；累计输出 **1,910 tokens**。
- `cache_read_input_tokens` 合计 **1,884,382**，与输入总量之比约 **85.63%**。这是 token 字段比值，不是时延或费用节省率；缓存字段不得再次加到输入总量中。
- 网络请求时间 106.142 秒中，请求到首内容的计时累计约 89.783 秒。可以确认等待首内容很显著，不能仅凭这些分段把根因定位为网络质量或模型供应方排队。
- 数据库 3 条空 TTFT 对应 M04、M07、M11；日志均记录了首工具内容，分别约 **3.859 / 12.926 / 4.839 秒**。数据库空值不能当作 0，也不能静默剔除后声称得到 12 条首内容分布。

**建议：**先合并相互独立、可一次取回的查询，减少“短工具调用—再等一轮模型”的循环；减少无关历史和重复长内容。压缩策略需要同时评估压缩本身的模型耗时与后续多轮收益，不能只以 token 减少为目标。

## 6. 工具及本地链路基准

工具终态 `durationMs`，单位：毫秒。

| 工具 | N | P50 | P90 | P95 / 最大 | 累计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Read | 7 | 22 | 54 | 54 | 191 |
| Bash | 7 | 1,619 | 2,324 | 2,324 | 9,268 |
| TaskOutput | 1 | 1,008 | 1,008 | 1,008 | 1,008 |

Read 最小值为 4 毫秒。Bash 中 6 次有前台 command 明细，`runMs` 合计 8.007 秒，其余 1 次为后台化返回；不能把后台化返回时间当作命令真正完成时间。TaskOutput 的等待时间属于其调用语义，不应自动归类为计算效率问题。

| 本地阶段 | N | P50（ms） | P90（ms） | P95（ms） | 最大（ms） |
| --- | ---: | ---: | ---: | ---: | ---: |
| dispatch 队列等待 | 15 | 3.347 | 5.461 | 1,636.634 | 1,636.634 |
| 模型 admission | 13 | 0.127 | 0.338 | 0.348 | 0.348 |
| 模型 setup | 13 | 3.375 | 8.879 | 15.215 | 15.215 |
| 下一请求准备 | 12 | 31.290 | 113.092 | 127.048 | 127.048 |
| 流内容本地组装计时 | 12 | 1.457 | 4.766 | 7.170 | 7.170 |
| SQLite 写入观测 | 184 | 1.873 | 2.929 | 3.278 | 38.022 |
| 会话持久化完成观测 | 27 | 2 | 5 | 5 | 7 |
| 工具结果结算 | 11 | 8.008 | 20.943 | 23.014 | 23.014 |
| 工具结果事件发布 | 15 | 5.757 | 8.099 | 10.237 | 10.237 |
| 工具结果序列化 | 15 | 0.278 | 0.789 | 0.903 | 0.903 |

`io.model.stream_assembly.durationMs` 包含等待流的时间；本地组装耗时必须看 `assemblyDurationMs`。把前者的秒级等待解释为 JavaScript 组装 CPU 开销，会得出错误瓶颈结论。admission/setup 的 13 次阶段事件也不能替代 12 次已完成请求的计数。

### 6.1 一次调度长尾的时间线

- 16:17:10.730：第一条 Bash 开始。
- 16:17:12.353：第一条 Bash 完成，执行记录耗时 1.619 秒。
- 16:17:12.357：第二条 Bash dispatch，记录 queueWait 1.637 秒。
- 16:17:12.364：第二条 Bash 开始；16:17:12.756 完成。

当时调度模式为 batch，并发上限 10，全局观测峰值 2。等待和前一条 Bash 的执行时段吻合，支持“同批保序等待”的解释，不支持“所有 10 个槽位都忙”。主样本仅观察到低并发，无法评价 10 路满载下的公平性与吞吐量。只有确认两条命令相互独立、语义只读且符合现有副作用策略后，才有依据讨论并行。

### 6.2 工具遥测类型冲突

错误摘要：`performance.totalMs` → `expected int / safeint` → `received number`。工具执行器给出的 totalMs 来自高精度计时，15 个样本均为小数；网关记录 15 次规范化错误。与此同时，`tool.call.completed` 和 `tool_usage` 的 15 个完成记录相互吻合，任务也正常完成。

源码进一步确认：call-runner 用 `performance.now()` 的差值写入 `perf.totalMs`；normalizer 不转换精度，直接映射到 fact；共享协议的 `totalMs` 使用 `.int().nonnegative()`，在 `conversationTelemetryFactSchema.parse()` 抛错，网关捕获后记录 `v4.telemetry.normalize`。对应工具生命周期遥测 fact 未能正常发射；网关明确将此异常与 conversation 主投影隔离。因此这是**遥测规范化缺陷**，不是工具执行失败，也不应泛化为会话主链路被阻断。

未进行界面验收，不能断言具体哪一块 UI 已经丢失。修复方向是在协议边界统一“非负有限数”或明确的整数换算规则，并为小数耗时补充协议回归场景；不要静默丢掉整条终态遥测。源码位置见第 12 节。

## 7. 冷启动、协议输出与内存

- 协议启动完成有 2 个样本：103 / 129 毫秒；应用 bootstrap 另有 458 / 516 毫秒。边界不同，不合成为单一启动指标。
- MCP 两次启动批次分别 4.243 / 2.821 秒；连接失败各 1 次，均是 HTTP `no permission`。成功连接有 7 条；第二次批次存在池复用，不能把 serverCount=7 理解为每批都重新成功连接 7 次。
- 业务窗另有 1 次 `v4.hydrate` 的 Session not found；记录为独立恢复异常，尚无证据把它归因于执行耗时。
- 协议 46 个汇总记录共 1,585 次写入、17,453,953 字节，编码耗时合计 97.383 毫秒；最大单个汇总输出 5,162,880 字节。工具面向模型的输出共 87,516 字节，两者语义不同，不能直接认定差值就是冗余。
- 协议写入回调累计计时 39.187 秒，是多次可重叠回调的和，**不是任务被阻塞 39 秒**。背压、写错误、编码错误、丢失观测和汇总时待写计数均为 0。
- 主窗有 4 条进程内存样本，RSS 范围约 202～354 MiB、heapUsed 约 93～153 MiB，跨运行实例且样本稀疏。没有持续 CPU、事件循环延迟、GC 停顿或渲染帧采样，不能判断内存泄漏或排除 UI 短暂停顿。

## 8. 历史参照，不用于宣称升级收益

历史 cohort 指纹：`131a98fb63f3e703fac27f8bdca77af044c7896069681273dd128b63c6a7a48d`，提交水印 `e7fdb409ef0fb64b3b80adaa31df1a405506ddb4`。只纳入已带此身份的事件；未把无构建身份的开发/测试记录混入。

| 类别 | N | P50 | P95 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 同模型主任务网络请求 | 895 | 9.200 秒 | 27.182 秒 | 267.113 秒 |
| 同模型子代理网络请求 | 1,391 | 7.876 秒 | 29.330 秒 | 217.996 秒 |
| compact 模型请求 | 6 | 179.065 秒 | 262.674 秒 | 262.674 秒 |
| Read | 1,084 | 12 毫秒 | 141 毫秒 | 1,193 毫秒 |
| Bash | 713 | 451 毫秒 | 11,005 毫秒 | 80,724 毫秒 |
| Node REPL 工具 | 132 | 257 毫秒 | 5,219 毫秒 | 32,280 毫秒 |
| WebFetch | 8 | 14.276 秒 | 27.300 秒 | 27.300 秒 |

历史说明长上下文压缩和远端调用可能形成分钟级长尾，值得后续覆盖。新版主样本没有实际 compact 请求、MCP RPC 工具调用或子代理业务任务，无法据此确认这些旧长尾已消失。历史与新版不是同题、同上下文、同并发条件，**不计算“4.0.4 提升了多少”**。

## 9. 后续固定基准建议

以下是建议的下一轮验收方案，不是本次已执行结果：

1. 固定同一模型、上下文 token 档位、缓存冷/热状态和工具输出规模，重复至少 30 个完整任务；要稳定评估 P95，还需扩大独立样本量并报告不确定性。
2. 分开测试本地 Read、独立只读多调用、需要保序的 Bash、冷/热 MCP、远端超时恢复、后台任务通知和 compact；保留 Desktop 连续链路与 Web 远控恢复链路的分别结果。
3. 优先把遥测 normalize 错误、终态缺失、小数耗时兼容、数据库/日志计数一致性作为 correctness 门槛，再比较时延。
4. 并发按 1 / 2 / 5 / 10 档记录排队时间、活跃数、关键路径及完成吞吐；不要仅凭配置值推断并行效率。
5. 建议建立告警线：与本报告同负载条件下，非保序 dispatch 等待超过 50 毫秒、SQLite 写 P95 超过 20 毫秒、准备阶段超过 200 毫秒时调查。以上均为建议目标，未经本次容量测试验证。
6. 对模型首响分别输出 request→headers、headers→first content、first text；对 renderer 增加消息类型/大小、处理耗时与长任务采样后，再决定是否优化 snapshot/增量输出。

## 10. 附件与本次验证

- [聚合统计 JSON](tool-call-benchmark-4.0.4-2026-11-29.metrics.json)：脱敏聚合统计、区间分解、来源指纹、样本口径。
- [模型请求明细 CSV](tool-call-benchmark-4.0.4-2026-11-29.models.csv)：12 次模型请求的别名明细，含首内容分解、数据库 TTFT、token 规模。
- [工具调用明细 CSV](tool-call-benchmark-4.0.4-2026-11-29.tools.csv)：15 次工具调用的别名明细，含排队、handler、序列化与终态计时。

已执行工作区新鲜度检查、安装指纹校验、日志/数据库计数及耗时交叉核对。`pnpm typecheck` 退出码 0；`pnpm lint` 退出码 0，但现有基线包含 **535 warnings / 0 errors**，不能描述为零告警。检查使用本机 Node **24.22.1**，与 `mise.toml` 固定的 **24.14.0** 不同，pnpm 给出 engine 警告，且本机未找到 mise 命令；因此不宣称完成了固定 Node 版本的门禁复现。这些检查发生于业务采样截止后，不计入本报告时延。

本次只新增报告与脱敏数据附件，没有修改产品行为、运行配置、权限规则、生产日志或数据库，没有进行界面和远控运行时验收。

## 11. 最小复核查询

以下 SQL 用于在正常读取 WAL 的只读连接中复核时间窗内的数据库计数；它本身不提供构建过滤。要复核本报告的版本归属，仍须先按日志中的 bundle 指纹确认该窗口的运行身份。时间戳单位为 epoch 毫秒，右端点不包含。

```sql
BEGIN;
SELECT 'model' AS dataset, COUNT(*) AS rows,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(duration_ms) AS duration_ms,
       COUNT(time_to_first_token_ms) AS with_ttft
FROM model_usage
WHERE started_at >= 1795940133875 AND started_at < 1795940332119;
-- 本次：12 / 12 / 106800 / 9

SELECT 'tool' AS dataset, COUNT(*) AS rows,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(duration_ms) AS duration_ms
FROM tool_usage
WHERE started_at >= 1795940133875 AND started_at < 1795940332119;
-- 本次：15 / 15 / 10467

SELECT status, duration_ms, model_request_count,
       model_retry_count, tool_call_count, tool_error_count
FROM turn_usage
WHERE started_at >= 1795940133875 AND started_at < 1795940332119;
-- 本次：completed / 117460 / 12 / 0 / 15 / 0
ROLLBACK;
```

`model_usage.duration_ms` 合计包含其自身计时边界，故为 106.800 秒；它不能替代关键路径分解中的网络区间并集 106.142 秒。

## 12. 已核对的源码位置

以下定位基于当前检出源码，用于验证运行观测对应的机制；没有修改代码。运行 bundle 与该提交树逐字一致未作证明。

| 机制 | 源码位置与核对结果 |
| --- | --- |
| 工具总耗时生产 | [call-runner.ts:1018](../../apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts#L1018)：`totalMs: elapsedMsSince(totalStartedAt)`；该函数从 telemetry 模块别名导入 |
| 高精度计时 | [telemetry.ts:54](../../apps/zcode-cli/packages/core/src/tool/executor/telemetry.ts#L54)：返回 `Math.max(0, performance.now() - startedAt)`，不取整 |
| 性能字段映射 | [conversation-telemetry-facts.ts:251](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-telemetry-facts.ts#L251)：直接保留 `perf.totalMs`；[同文件:596](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-telemetry-facts.ts#L596) 对工具生命周期 fact 执行严格 schema parse |
| 整数协议约束 | [共享 telemetry.ts:33](../../packages/shared/src/zcode-protocol-v4/telemetry.ts#L33)：`totalMs: z.number().int().nonnegative().optional()`；CLI [contracts/performance.ts:98](../../apps/zcode-cli/packages/contracts/src/tools/performance.ts#L98) 也存在整数约束 |
| 遥测异常隔离 | [v4-gateway.ts:953](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts#L953)：先 normalize 再 emit fact；972～974 行 catch 记录 `v4.telemetry.normalize`，明确不反向阻断会话投影 |
| Bash 保序元数据 | [bash.ts:645](../../apps/zcode-cli/packages/core/src/tool/handlers/bash.ts#L645)：`readOnly: false`、`concurrentSafe: false`、`sideEffectScope: system` |
| 调度分组 | [scheduler.ts:153](../../apps/zcode-cli/packages/core/src/tool/scheduler.ts#L153)：`concurrentSafe === false` 禁止并行；[同文件:253](../../apps/zcode-cli/packages/core/src/tool/scheduler.ts#L253) 将此类调用置于独立 group |
| 数据库 TTFT 口径 | [usage-observability.ts:405](../../apps/zcode-cli/packages/core/src/runtime/methods/usage-observability.ts#L405)：只寻找非空 `text_delta` / `reasoning_delta`，不包含工具调用首内容；因此本次 3 条工具首内容对应的数据库空值符合该实现口径 |

源码交叉核对将“Bash 排队”和“数据库 TTFT 空值”归类为当前规则/口径，将小数总耗时的 schema 冲突归类为已确认缺陷；其余候选仍需要固定负载或界面运行时证据。
