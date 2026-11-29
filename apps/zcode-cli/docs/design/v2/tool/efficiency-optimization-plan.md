# 工具执行效率与调用主动性优化方案

> 状态：首轮观测与局部优化已落地；2026-11-29 已补齐全链路本地埋点、异步 JSONL 和正常退出刷新，并取得真实文件及 SQLite 重开验证。真实模型业务任务总耗时与成功率尚未做对照采样。
> 对比对象：当前可见的 `D:\code\adm\server` Go 服务端实现与 ZCode CLI 的工具调度、执行及结果处理实现。  
> 目标：在保持权限、取消、trace、工作区隔离和跨平台语义的前提下，减少不必要的模型/工具往返、长任务空等和大结果回读。

## 1. 执行摘要

**结论：ZCode 已有较完整的工具运行时基础，ADM 更值得借鉴的是运行接入与任务状态管理的简洁表达，不是它当前的串行工具执行方式。**

- ZCode 已有工具安全元数据调度、并发分组、并发上限、工具级 timeout/cancel、统一结果预算、artifact、结构化输出校验、后台 Bash 任务、进度事件与 trace。相关现状见[工具公共契约](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/README.md:48)、[工具分组调度](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/scheduler.ts:60)、[结果序列化](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/executor/result-serialization.ts:38)和[Bash 执行合同](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/04-bash.md:392)。
- ADM 服务端会话请求入队后异步运行；工具前置 hooks 可并发，但同一轮模型返回的工具调用在现有 `agent.go` 执行路径中是逐项串行执行。应**保留 ZCode 已有的并发能力**，仅把 ADM 的有界队列、明确任务 ID、取消入口和状态快照作为设计参照。[ADM 请求队列](D:/code/adm/server/server.go:77)、[ADM 会话派发](D:/code/adm/server/server.go:746)、[ADM 工具调用循环](D:/code/adm/server/agent.go:469)
- 当前优先事项是建立真实耗时分布，再做有针对性的工作流/结果投影优化；不建议先增加全局并行度、跨轮缓存或重复的后台任务层。
- 对日志/异常排查一类任务，应争取一次受控扫描就返回**命中摘要 + 精确定位 + 有界上下文 + 完整结果引用**，而不是先返回冗长输出、再整份读取输出文件。只有高频场景实测证明通用命令组合不足时，才考虑专用扫描能力。

## 2. 调研事实与边界

### 2.1 ADM 中可借鉴的部分

| 机制               | 本次可见实现                                                                                                                                                                                      | 对 ZCode 的启发                                                                                                | 不应照搬的部分                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话请求接入       | 空闲会话启动异步 run；运行中的会话使用有界 FIFO 队列，过载返回明确错误；HTTP 接入与后台执行分离。[server.go](D:/code/adm/server/server.go:746)                                                    | 任务所有权、入队/排队状态、过载和取消语义应显式，状态可由调用方追踪。                                          | ZCode 已有自己的 session/runtime admission 与事件链路；不另建第二套 session 队列或 run 所有者。                                                       |
| 工具执行           | `agent.go` 聚合流式 tool-call 参数后，经权限和 hook 等路径逐项执行，并按 tool-call ID 关联结果。[agent.go](D:/code/adm/server/agent.go:469)                                                       | 结果必须稳定配对；串行实现容易推理，可作为并发正确性的对照基线。                                               | 不把 ADM 当前的串行循环当成性能目标。ZCode 已按安全声明构造并发组，性能实验不能退回全局串行。                                                         |
| Hook 并发          | 同一轮的前置 hooks 并行运行，结果按既定次序汇总，并对重复 command 去重。[hooks.go](D:/code/adm/server/hooks.go:164)                                                                               | 可检查 ZCode hook 链是否存在可安全合并的重复只读工作；只有去重 key、顺序、副作用与失败语义都明确时才考虑合并。 | 不能仅凭命令字符串相同就合并有副作用的 hooks；现有项目 hook 语义优先。                                                                                |
| 后台命令           | shell 可显式或按阈值转后台；以任务 ID 查询/等待/终止，等待有上限。[tools.go](D:/code/adm/server/tools.go:616)、[jobs.go](D:/code/adm/server/jobs.go:72)                                           | 统一任务状态接口比反复启动进程更利于长任务观察、取消和恢复。                                                   | ADM 的 job 状态/输出主要为进程内存态，仍需考虑完成任务回收、重启后的 `lost` 状态和关闭清理；不能作为持久化队列范例。                                  |
| 输出与上下文       | 文件读取、搜索、shell 各有独立输出限制；工具结果进入后续模型历史。[tools.go](D:/code/adm/server/tools.go:139)、[agent.go](D:/code/adm/server/agent.go:612)                                        | 工具侧应限制输入/输出体量，减少无用 token 和二次读取。                                                         | 本次没有在可见 `server/` 执行链路中确认统一 artifact/result-budget 层；ZCode 已有通用结果预算和 artifact，不能把 ADM 的工具级裁剪当作替代方案。       |
| 提示词与上下文预算 | 设计文档强调固定系统提示词/工具定义前缀、把变化内容放尾部，并对前缀预算做测试。[admAgent-server.md](D:/code/adm/doc/admAgent-server.md:19)、[tools_test.go](D:/code/adm/server/tools_test.go:255) | 稳定请求前缀与显式预算测试有助于降低重复构造成本和输入 token 漂移。                                            | 前者属于 ADM 设计文档记录，不等于当前可见 Go 服务端已实现全部缓存行为。ZCode 已有 ToolSearch 投影复用和 prompt/token 观测设计，应从现有实现增量优化。 |

### 2.2 ZCode 已具备的能力（避免重复建设）

- **并发安全分组与并发上限：** 工具声明 `concurrentSafe`、副作用范围等元数据，scheduler 按依赖与安全性生成并行组；`batch-runner` 执行同组并发、组间顺序推进。[scheduler.ts](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/scheduler.ts:43)、[batch-runner.ts](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/executor/batch-runner.ts:24)
- **工具执行闭环：** 输入/输出校验、权限、timeout、取消信号、结果预算、artifact、trace 和失败语义由公共 tool contract 与 executor 贯穿。[tool README](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/README.md:73)
- **长任务状态：** Bash 输出直接落 canonical 文件，后台任务通过 session events 通知；输出预览有界，模型可按需 `Read` 输出文件。[Bash 规范](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/04-bash.md:432)
- **搜索和读取的结果收敛：** Grep 有 `head_limit`、`offset`、模式选择与结果预算；Read 支持范围读取并会要求超大文件缩小范围或改为搜索。[Grep 规范](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/09-grep.md:31)、[Read 规范](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/01-read.md:232)
- **细粒度观测已有地基：** 存在 tool telemetry span；搜索和 Bash 结果也包含耗时/字节等工具级字段。后续应确认这些事实是否能在同一个 run 视图中区分排队、准入、执行、结果落盘等阶段，而不是另建一套重复追踪。[工具 telemetry](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/executor/telemetry.ts:5)、[Grep 输出字段](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/09-grep.md:59)

## 3. 建议的目标执行链路

```mermaid
flowchart LR
  A[用户目标] --> B[拆分只在信息依赖处设 barrier]
  B --> C[一次有界扫描/并发执行独立安全调用]
  C --> D[汇总命中、耗时、大小与定位]
  D --> E{摘要足以回答?}
  E -->|是| F[直接完成并说明范围]
  E -->|否| G[按命中位置读取小范围]
  G --> H[必要时通过任务 ID 等待/取消]
  H --> I[返回摘要，完整数据保留在 artifact/输出文件]
```

关键原则：**先保证所需证据完整，再减少等待与冗余数据；减少一次调用不能以丢失错误尾部、取消、权限检查或写入冲突为代价。**

## 4. 优化方案

### P0：先建性能基线与可诊断性

不先猜是“模型慢”或“工具慢”。用已有 trace/span 和工具事件，按一次用户任务串联并记录以下时间/体量：

- 模型请求与工具等待的总耗时；
- 工具排队/调度等待、权限审批等待、hook、handler/外部 I/O、结果校验与序列化、artifact 写入、事件/持久化各阶段耗时（某阶段尚无可分辨观测时，先补观测，不伪造字段）；
- 各工具调用数、并发组数/宽度、并发槽利用情况、工具结果原始字节与模型可见字节、截断/落盘情况、后续读取次数；
- 后台任务从启动到首进度、终态与终态通知被消费的延迟；
- 取消、超时、重试、权限拒绝、输出上限等结束原因。

用同一组真实任务对比 p50/p95 wall-clock、模型 round-trip 数、工具调用数、回读字节/模型可见 token、任务成功率和取消/权限行为。日志只记录结构化统计与稳定 ID，不新增命令全文、完整用户输出或凭据。

**验收：** 能从一个 trace 判断时间主要消耗在模型、排队、权限、handler、结果序列化还是用户等待，并且性能看板的指标口径可复现。

### P1：减少信息检索中的往返与无用回读

优先面向“扫描归档日志/异常”这类可重复的探索流程，改进模型的调用配方与结果形态：

1. **第一阶段只取目录/元信息。** 对 ZIP 先读取成员名、未压缩大小、类型；不解压归档。先过滤目标日期/日志类型，避免所有日志都读取。
2. **一次扫描返回有用摘要。** 对选定日志流式匹配错误/异常签名，去重相同异常，统计每文件命中数；保留少量首尾/上下文，并返回文件名、行号或可复现定位。避免“先列出一堆日志、再重新完整读取 stdout 文件”。
3. **按需精读。** 摘要不能回答时，按命中路径与行号读取上下文；使用 Read 的 `offset`/`limit` 或 `Grep` 的上下文参数，不把完整大文件作为默认二次调用。
4. **结果有界且可追溯。** 返回 summary、命中计数、截断标记、原始大小和完整输出引用；完整内容留在输出文件/artifact 中，模型只读取下一步所需片段。
5. **先复用工具组合，后做专用工具。** 先验证一条 Bash 命令/脚本是否能安全完成只读流水线；只有同类流程频繁出现、调用次数和人工复核成本有数据支持，才考虑稳定的结构化 log/archive scan tool 或项目 Skill。

**安全与正确性门槛：** 扫描为只读；必须遵循 workspace 与权限边界；归档成员路径按安全规则处理；大文件流式处理并可取消；不能为了降输出而只保留头部、漏掉错误尾部；报告样本量与截断事实。

**验收：** 相同测试档案中保留所有匹配错误及定位，降低二次完整读取率和模型可见输出；取消后不留下持续进程；输出限长时仍显式说明不完整。

### P1：把“调用积极”转化为有根据的推进

- **适度并行：** 发现多个互不依赖的只读文件/日志时，在同一轮内提出安全的并行调用，避免逐个等待；存在写入、依赖或权限上下文耦合时，按顺序执行。
- **选择性深入：** 第一轮用文件清单、计数或摘要缩小范围；只对可能改变结论的命中项精读。不要因为“可以再查”就无差别读取所有文件。
- **长任务主动可见：** 有条件地后台化长命令，基于事件/完成通知继续，而不是高频轮询；需结果时用已有 task ID 获取有界进度或输出路径，用户取消则及时停止。
- **及时收敛：** 已有证据覆盖目标、结果一致且没有未验证的关键异常时，停止扩展扫描并给结论；说明范围、样本和不足，避免追求无边界穷尽。
- **别把主动性做成额外调用：** 用户请求简单且一次只读查询即可回答时，直接回答；工具返回了明确的终态和摘要时，不再做重复查询。

**验收：** 独立只读步骤能合并进一个并发批次；无必要的轮询/重复读取减少；不增加误写、越权、遗漏错误或未取消后台进程。

### P2：评估 work-conserving 调度（仅在性能数据支持时）

当前 `executeToolSchedule` 按已构造的 `parallelGroups` 逐组执行；每组内部最多并发 `maxConcurrency`，需要等待整组完成才进入下一组。[batch-runner.ts](D:/code/ai/ZCode/apps/zcode-cli/packages/core/src/tool/executor/batch-runner.ts:60)

可以在性能基线证实“较慢调用拖住同组其他完成任务、且后续调用仍可安全启动”之后，试验动态 ready-queue：空出安全并发槽时，立即启动下一个无依赖、符合并发安全条件的调用，而不是按固定小批次等待。该改动不是默认优先级，尤其不应仅因理论上更快而重写调度器。

必须先明确：

- 依赖图、同路径读写冲突、副作用类别、权限审批和 destructive tool 的屏障；
- 工具调用与结果的 ID 配对、完成事件次序、turn-stop 后尚未启动调用的结算；
- abort、超时和失败时的同组及后续组语义；
- 最大活跃调用数与不同资源类型（CPU、网络、进程、内存）的限流；
- 并发只影响执行时间，不得改变既有可见结果和权限判断。

**验收：** 用可控的不同耗时混合调用做并发/串行对照；p95 wall-clock 改善且活跃度符合限制；工具结果不漏、不重、不串 ID；写冲突、turn-stop、审批和取消路径行为不变。

### P2：队列与缓存只做边界补齐，不重复造轮子

ADM 的有界 FIFO 和 HTTP 202 是适合服务端任务入口的设计，但对 ZCode 而言应先核对现有 CLI `CommandInbox`、每会话 Runtime、任务注册表和后台事件的职责边界。若已有可追踪的 admission、状态和取消能力，则只补“可观测排队时长、过载提示、结束状态回收或恢复投影”中的实测缺口。

ADM 文档还提示固定提示词前缀预算；ZCode 的 ToolSearch 规格已重用请求投影与工具 schema 编码、保留缓存前缀并避免跨请求旧状态。[ToolSearch 文档](D:/code/ai/ZCode/apps/zcode-cli/docs/design/v2/tool/19-tool-search.md:113) 因此只建议通过请求级指标定位真实 cache miss/前缀漂移，再修复导致失效的动态内容顺序；不建议无效的全局缓存或未经失效设计的跨 session 结果缓存。

## 5. 分阶段落地路线

| 阶段              | 工作内容                                                                                             | 交付/门槛                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 0. 观测核实       | 用代表性任务核对 trace/span、duration、队列与输出体量能否闭环；必要时补低风险结构化观测。            | 可复现基线；确认瓶颈前不调并发度。               |
| 1. 低风险效率     | 优化探索/日志检索的单次摘要、命中定位、按需读取配方；评估现有 tool descriptions/Skill 是否需要更新。 | 扫描正确性、输出边界、用户可理解的截断说明。     |
| 2. 调度实验       | 仅对基线证明受固定 batch barrier 影响的安全任务，做受限 ready-queue 实验。                           | 独立 feature/实验门控、并发/串行基准及回滚条件。 |
| 3. 复用与生命周期 | 对照真实数据处理队列状态、任务回收和 prefix/cache miss。                                             | 只补确证缺口，不增加重复状态所有者。             |

## 6. 必须保持的 ZCode 约束

- 保留唯一工具执行 owner、既有 permission broker 和 hooks 顺序；UI 只消费事件/投影，不直接查询 adapter 内部 map。
- 继续通过 `ExecutionPort`、`FileSystemPort`、`HttpClientPort` 等边界执行外部 I/O；不把文件、进程、网络操作移入模型调用编排器。
- 同一任务和子调用继续传播 `traceId`，保留 `sessionId`、`turnId`、`toolCallId` 的关联；取消、超时、错误和后台终态可观测。
- 继续使用 `resultBudget` / artifact / bounded preview；模型可见摘要不能被误当作完整输出，不能丢失重要尾部错误。
- 并行不得越过 `sideEffectScope`、`concurrentSafe`、工作区身份、owner/lease 和 stale-run 防护。
- 评估 Windows、macOS、Linux shell 差异；新增行为按 ZCode 约定补 spec 和 CLI 回归场景，不只用微基准声称产品收益。

## 7. 建议采用的成功指标

以同一输入、同一模型/配置、固定样本重复跑基线与候选版本，比较：

1. 完成率与结论正确率（日志扫描需核对所有预置异常都被定位）；
2. p50/p95 用户可见完成时间，以及其中模型请求、排队、权限等待、handler、结果落盘各部分；
3. 每个任务的模型请求轮数、工具调用数和不必要的重复调用数；
4. 原始结果字节、模型可见字节/token、artifact 读取次数、完整文件回读率；
5. 安全/稳定性：越权、写冲突、重复副作用、遗漏结果、取消延迟、残留后台进程与事件恢复缺口；
6. 使用体验：长任务启动后是否有持续状态、终态是否清楚、用户是否能停止任务。

**性能提升必须与质量和安全指标共同看。** 若用更少输出换来异常漏报、误判截断或更差的恢复体验，不算优化。

### 7.1 当前程序自基线与结果裁剪复核（2026-11-28）

本轮以当前工作区源码和已有序列化耗时、原始/返回字节、截断状态作为初始验收基线，不以外部程序或尚未建立的真实业务样本集阻塞局部优化。先测当前实现，再改实现，最后用同一输入、预算、方向、运行环境和采样次数复核；测试命令墙钟时间不算产品性能收益。

已采集基线：`result-content-projection.ts` SHA-256 为 `03c888a253573ef8ef5d5ff9fdf132bb639efb8a38de42aa594a4fa8e6ac910d`。Windows x64、Node v24.22.1、Intel Core i9-14900HX；每场景预热 3 次、正式采样 21 次。9 个固定场景覆盖小 ASCII，以及约百万 UTF-16 码元的 ASCII、中文、emoji 混合文本，头/尾方向与 4 KiB / 64 KiB 预算。大输出 4 KiB 预算基线 p95 为 25.9023–70.8464 ms。原始样本、输入和结果哈希保存在本轮 scratch，不改写基线数据。

优化边界：既有 executor 继续唯一负责结果序列化；仅减少 `fitStringToBytes` 裁剪过程构造的字符数组范围，不改变预算、头尾方向、后缀、artifact、权限、取消或事件协议。UTF-8 字节预算限制可保留的 UTF-16 码元数，二分搜索只需按方向取预算加一个码元的候选窗口；额外码元保证窗口边缘截开的代理项不会被误当作可保留字符。

验收：

- 每个固定场景的完整序列化结果 SHA-256、原始字节、返回字节、截断状态与基线完全相同；返回内容继续满足字节预算。
- 大输出场景的序列化 p50/p95 逐项报告并与本轮基线比较；小输出原样列出，区分亚毫秒噪声与可测收益，不用比例夸大。
- 回归覆盖头尾、零/极小预算、ASCII、中文、emoji、成对及未成对代理项，逐项比较原实现语义；通用结果、工具引用与官方 CUA 投影相关测试继续通过。
- 局部序列化基准不等同用户任务总耗时、模型往返数、真实业务成功率或跨平台实测；未测部分继续明确标记，不据此宣称整体任务提升。

## 8. 首轮落地规格

首轮不调整并发上限、依赖分组或后台状态所有者。成功路径在既有 `ToolCallResult.result.perf` 中记录可选非负阶段耗时：`preHookMs`、`handlerMs`、`serializationMs`、`artifactWriteMs`、`postHookMs`；`permissionWaitMs` 与 `totalMs` 复用既有字段。阶段仅在有真实计时边界时写入；`artifactWriteMs` 只在确实尝试 artifact 写入时产生。工具调用的生命周期起点在 deferred admission 前，终态事件发出前计算 `totalMs`；成功保留 `duration` 现有 handler 执行边界，避免改变既有消费者语义。

工具结果事件已有 `traceId`、`toolCallId`、原始/返回字节、截断状态和 artifact 引用；执行完成日志补充 `resultEventPublishMs`，定义为 `emitToolCallResult` Promise 的实际耗时，不宣称它等于数据库持久化或通知消费耗时。现有 `batch_start` 提供并发组索引和工具 ID；模型请求与命令 span 继续用同一 trace 关联。后台首输出/终态状态沿用已有字段；若缺少通知消费时间，不添加估算值。
终态观测增补：`ToolCallError` 可选携带 `performance.totalMs`，与成功结果使用同一计时起止边界；提前校验、lookup、Hook/权限拒绝及取消写 `tool.call.terminal` 结构化摘要，包含 trace/toolCall ID、固定阶段名及耗时。完成/失败日志另记 `terminalDurationMs`（含终态事件发布等待），不把它等同数据库提交或通知消费时间。Bash 内层命令、文件及 patch 统计仅按数值/受控枚举投影到日志；不记录命令、参数、输出正文、命令 hash 或 artifact 绝对路径。

P1 日志排查优先复用 Bash/Grep/Read：先收集文件/归档元信息并过滤范围；对选定流一次扫描，逐条保留匹配错误的文件与行号，摘要可去重但不得丢掉不同定位；只对改变结论的命中做有界上下文读取。ZIP 默认不解压，成员路径须先安全校验；大文件应流式处理、可取消，输出显式声明样本数/截断并保留完整输出引用。暂不新增专用扫描工具或 Skill，待重复工作流与复核成本有数据后再评估。

P1 推进规则写入 CLI agent 操作规范：独立且只读的查询合并并行；存在依赖、写入冲突或权限上下文耦合时按序；首轮摘要缩小范围后再精读；长任务使用现有 task ID 与完成事件，不高频轮询；证据足以回答即收敛，并说明范围、样本和未测项。

阶段耗时只用于诊断同一任务链，不记录命令全文、用户完整输出、凭据或 artifact 绝对路径。运行时 performance 样本与本轮代码执行耗时分开记录，不能把后者当产品基线。

**验收：** schema 拒绝负数及未知字段；执行器输出各阶段真实计时且维持 trace/toolCallId 关联；artifact 时间仅对实际写入尝试出现；日志扫描指南覆盖完整匹配定位、按需读取、取消和截断事实；CLI typecheck/lint、受影响测试与 architecture 检查通过。

## 8.1 第二阶段：受限 ready-queue 实验（2026-11-29）

本阶段以当前第一批实现为基线，先运行受控混合耗时工具，确认固定批次屏障让空闲槽等待，再对同一输入做 batch / readyQueue / 串行对照。局部调度样本不能代替真实 provider 任务收益。

配置沿现有 `toolConcurrency` 路径新增 `scheduling: "batch" | "readyQueue"`，默认 `batch`；用户配置按现有层级合并，显式 runtime override 优先，项目 runtime 参数过滤规则保持不变，项目文件不能激活实验。该对象按字段保留前层值：只覆盖 scheduling 不能把已配置 maxConcurrency 重置为默认，只覆盖上限也不能丢失模式。不新增环境变量或 UI 开关；设回 `batch`（或删除该配置）即回滚。并发上限继续使用 `maxConcurrency`，不提高默认值。

Scheduler 是依赖与安全屏障的唯一所有者：保持 `parallelGroups` / `executionOrder` 旧含义，额外标记同一依赖层中连续、显式声明 readOnly / concurrentSafe / 无 destructive / sideEffectScope=none 的安全调用区段；不能根据组长度猜测屏障。依赖层以拓扑排序后的调用计算；输入中的 child 先于 parent 声明时，直接和传递依赖仍必须隔离，不能跨层补槽。Executor 只在显式实验模式下、已标记且 registry 再确认安全的区段补充空闲槽；缺少标记、审批或 turn-control 能力、HookRunner 存在或未知安全声明时沿旧批次路径；registry 的 metadata 必须明确安全，若有 permission 覆盖，其有效审批与副作用声明也须安全；未覆盖字段沿权限服务既有 metadata fallback，声明冲突则回退。写入、依赖层、未知能力和权限耦合仍构成硬屏障。

```mermaid
sequenceDiagram
  participant C as Existing config owner
  participant S as Existing scheduler
  participant E as Existing executor
  participant R as Runtime / persistence
  C->>E: scheduling + unchanged maxConcurrency
  S->>E: original groups + explicit safe-run descriptors
  E->>R: batch_start (only newly dispatched IDs)
  R-->>E: running parts persisted
  E->>E: existing per-call permission / timeout / handler path
  E->>E: completed slot admits next safe call
  E->>E: stop / abort closes admission, drains active calls
  E->>R: ordered results + existing terminal facts
  R->>R: existing complete settlement and recovery
```

Executor 继续唯一拥有调度中的活跃/待执行集合，不建立 session 队列。`batch_start` 仅包含确实派发的调用，不能把等待槽位的 ToolPart 提前标为 running；区段完成才发 `batch_complete`，返回结果按原调度顺序配对。普通工具错误继续后续调用；turn-stop 立即停止补槽，等待已启动调用结束，并为全部未启动调用生成一次取消终态。readyQueue 的 abort 在派发前关闭 admission，不把尚未派发的 part 写成 running；默认 / 显式 batch 保留既有 batch_start 与断流恢复落盘边界。三种模式均不执行取消后的 handler，清理并等待已有调用，避免悬空 Promise 或重复终态。每次派发继续携带第一批的 trace/step/logical/request/toolCall/batch 关联、workspace 身份及 automation/offPeak 限制；desktop continuous 与 mobile replayable 消费相同持久事实，不新增协议或恢复 owner。

验收：可控阻塞回归证明 batch 等待、readyQueue 补槽；活跃数不超过原上限；默认行为及无标记 schedule 不变；写入/依赖/审批/Hook/turn-stop/取消/超时/普通失败均有回归；结果不漏、不重、不串 ID且顺序稳定。保存基线源码哈希与样本，同输入报告 p50/p95 和成功/并发上限。若无收益或安全回归则不启用实验；正式 provider 总耗时和跨平台实测如实留空。

本轮验证状态：实现、核心 143/143 与配置链 127/127 定向回归、最终候选同输入性能对照及独立原始证据复核已完成。Windows x64、同一上限 4、每预算预热 3 次 / 正式 21 次时，readyQueue 相对当前候选显式 batch 的 p95 在 64 KiB / 512 B 预算下分别下降 56.90% / 58.10%；2688/2688 次正式工具调用成功，同预算结果 hash、字节、截断、ID 配对与顺序相同。该 batch 是当前行为对照，不能当作修改前版本。默认仍为 batch，不据此宣称真实 provider 或整体任务收益。

最终根 typecheck / lint、CLI lint、受影响包直接类型检查和 architecture 已通过；CLI 聚合 typecheck 缺 turbo、全量 test 在 pretest 受固定 Node 缺失阻断、format:check 受既有 fixture 解析错误阻断。扩展回归 7 项失败在仅覆盖 HEAD 旧调度源码后仍复现，未扩大范围修复；不称扩展 suite 或全部门禁通过。**第二阶段仍不标记为全部验证完成。** 源码 SHA-256、全部模式的 p50 / p95、原始样本绝对路径、隔离对照与未测范围见 [第二阶段执行记录](efficiency-optimization-execution-log.md#2026-11-29第二阶段受限-readyqueue-回归与候选对照)。

## 8.2 全链路本地观测与落盘（2026-11-29）

状态：本地全链路埋点及异步落盘实现已补齐，真实 runtime＋JSONL＋SQLite 重开和异常终态文件矩阵已取得回归证据。本轮仅扩大观测，不改变默认 batch、权限/Hook 顺序、执行并发控制或结果恢复语义。真实 provider 的任务总耗时、成功率和生产分布仍未测。

覆盖：输入准入 → 模型准备/物理 attempt 准入 → 工具参数收齐/事件 drain/coordinator accept → schedule/排队/实际派发 → lookup/校验/权限/Hook/handler/adapter IO/序列化 → 事件存储/usage/sink → 结果媒体/part/checkpoint/anchor/附件落盘 → warnings/step-finish/guide-drain → 下一次请求。各阶段记录开始、结束、单调耗时和终态；已有 settlement/preparation 总计时复用，新增 post-settlement tail 消除观测空档。实际存储完成时间单独记录，不改写既有 completedAt/committedAt 业务语义。

调度摘要记录配置模式、实际模式、固定回退原因、上限、队列深度、派发等待、活跃与峰值；流式独立 schedule 的执行重叠只做观测，不新增业务队列或信号量。事件与协议摘要区分编码、write 和对端消费；不将写出标成 UI 已渲染。

复用 TraceContext 与现有 logger/ports，完整阶段落本地 JSONL，SQLite usage 保留汇总；不新增远端 exporter、UI 看板或 SQLite span 表。日志使用有界异步保序写入、flush/正常关闭屏障、明确失败和丢失计数；高频事件有界聚合，单次生命周期和终态不采样。字段白名单只允许受控状态/计数/耗时和关联ID，禁止输入输出正文与凭据。

验收先补 CLI 回归，再实现：所有成功/提前拒绝/错误/超时/取消及后台终态均能关联且不重复；真实磁盘 JSONL＋SQLite 重开核对；可控慢 handler/sink/持久化准确归因；测试异步日志满队列、失败恢复与子进程正常退出；对照固定样本日志体量和耗时。未运行真实 provider、原生 CUA或其他OS时明确未测。

采样时的当前候选使用固定 16 次轻量调用、并发上限 4、预热 3 组、正式 11 组；这是启用观测的记录成本对照，不能解释为修改前后优化收益：

| 记录方式    | 每组执行 p50 / p95   | 每组 flush p50 / p95 | 11 组日志体量          |
| ----------- | -------------------- | -------------------- | ---------------------- |
| 无 logger   | 4.281 / 6.3164 ms    | 不适用               | 0                      |
| 内存 logger | 5.077 / 6.2811 ms    | 不适用               | 8,646 条 / 3,223,999 B |
| Node JSONL  | 27.8279 / 41.4430 ms | 11.8318 / 16.7968 ms | 8,470 行 / 5,934,729 B |

三种方式的结果 SHA-256 均为 `4fcd6d7ed138e12f956bcf69812b31d9ff59eb8e798ae422e6d3fb9190b8e476`，返回字节与截断状态一致。真实 writer 每组单独 flush；执行和 flush 时间分别统计，不相加各自的分位数。内存 logger 也收集 debug，所以条数不能直接用来比较 Info 写盘体量。真实模型任务 p50/p95、日志长期增长和多进程磁盘竞争仍未测。

## 8.3 真实流量基准后的三项收敛（2026-11-29）

状态：源码修复和每侧 32 个正式任务对照已完成，本次 15 项新增/变更回归通过；扩展回归存在失败与环境阻塞，详见 [本轮验证报告](../../../../../../docs/reports/tool-call-optimization-2026-11-29.md)。摘要请求 8→0，但最终受控耗时未证实改善；未替换安装包。依据 `docs/reports/tool-call-benchmark-4.0.4-2026-11-29.md` 的单任务观测；该样本不作为固定负载的优化前对照，也不推断真实 provider 的提速比例。

### 合同与所有者

- 工具耗时仍由 executor 的单调时钟产生，沿既有 performance 事件、V4 normalizer、严格 schema 和遥测 fact 发射路径传递；修复生产者与协议的精度冲突，保留非负、有限值校验。旧 durationMs、权限、执行结果和持久化口径不变；不得靠 catch 后丢弃 fact 作为修复。
- 模型请求与自动压缩继续由当前 runtime/context owner 决策；复用已有 request preparation 与 compact 路径，只有能证明与任务无关或重复的工作才可省略。不删除有效历史、不合并有副作用工具、不增加第二套请求队列，不用工具次数硬停止任务。压缩请求自身的调用数、输入输出规模与代价须进入受控对照，不能只计算压缩后的输入下降。
- 固定基准使用真实运行时及可控 provider/外部端口，固定模型标识、上下文、缓存字段、输出、并发预算、warmup 和样本数；至少 32 个完整任务，保留修改前源码指纹及 before/after 原始 JSON。真实网络、付费模型、冷启动进程与 UI 帧率未运行时明确记为未测，不能把 fake-port 数值当成真实端到端收益。

```mermaid
sequenceDiagram
    participant R as Runtime / Context owner
    participant M as Provider port
    participant E as Existing scheduler / Executor
    participant V as V4 normalizer / Schema
    participant C as Desktop continuous / Mobile replayable
    R->>M: 固定上下文请求或符合条件的 compact
    M-->>R: 同批独立只读调用或最终输出
    R->>E: 原安全元数据与保序边界
    E-->>R: 唯一工具终态与原结果
    E->>V: 既有 performance 精度合同
    V-->>C: 同源 fact / 已有持久化重放
```

runtime 保留执行身份与取消所有权；desktop continuous 和 mobile replayable 消费同一事实，不新增 owner/lease、恢复队列或重放状态。迟到结果、后台终态去重与 gap repair 沿用当前边界，由定向回归验证。

### 本地清理后的用量基线

已确认的触发链：microcompact 替换旧 tool result → 后续 assistant 仍携带覆盖旧前缀的 provider usage → 紧接着的 auto-compact 使用旧窗口量，可能在新投影已低于阈值时请求摘要。修复归属 `maybeLocalMicrocompactRuntimeEntries` 的 copy-on-write 投影：从首个实际被清理的结果之后，使覆盖该结果的 assistant usage 失效，复用既有 `invalidateRuntimeTokenUsage`；此前的有效基线及未清理路径保持原样。新的主请求提交后自然提供新基线。原始 SessionStore 计费/缓存 usage、工具配对、清理范围和最近结果保留规则不变。无可用基线时沿用当前本地估算，不按省下的估算量直接扣减 provider 的真实 token。

```mermaid
sequenceDiagram
    participant H as 原始历史 / SessionStore
    participant P as Runtime 投影
    participant A as Auto-compact policy
    participant M as Provider
    H->>P: 原消息与 usage（只读）
    P->>P: 既有 microcompact 清理 + 受影响基线失效
    P->>A: 当前消息 + 仍有效的前置基线或本地估算
    A-->>P: 仅真实超过阈值时执行摘要
    P->>M: 下一主请求
    M-->>H: 新响应与原始 usage
```

回归须覆盖：最新及中间多个受影响基线、首个清理前的有效基线、未清理路径、源对象不变、缓存累计仍读原始记录、确实超限时仍摘要。固定任务需在相同脚本与用量字段下比较 compact 次数及其输入输出，不能只比较估算值。

### 验收

1. 小数毫秒工具终态可以经过真实 normalizer/schema 并发射；成功、失败和取消仍各只有一个终态；无效负数、NaN、Infinity 不被静默接受。
2. 同一受控任务的必要结果、工具配对、输出哈希/字节保持一致；截断状态仅在事件实际提供时比较，缺失标记 `not_reported`，并以结果投影/预算定向回归补充验证。明确列出消除的重复准备或 compact 请求、请求数与上下文变化，未证实的模型行为收益标为未测。
3. 至少 32 个完整任务成功，记录 nearest-rank P50/P95、模型与 compact 次数、工具数、输入输出体量和成功率；同时覆盖冷/热 MCP、安全并行/保序、后台通知及恢复的相关现有回归。各场景的运行时任务与适配器回归分开报告，不宣称单个样本覆盖所有真实外部服务。
4. 执行受影响 CLI 包测试、根 typecheck/lint、CLI typecheck/lint、架构与差异检查。任何基线失败、环境阻塞或未运行项目均如实记录。

## 9. 本轮证据来源

### ADM（只读参考）

- `D:\code\adm\server\server.go`：每会话队列、请求派发、取消入口。
- `D:\code\adm\server\agent.go`：模型轮次、工具调用执行、结果汇总。
- `D:\code\adm\server\hooks.go`：hooks 并发与聚合。
- `D:\code\adm\server\jobs.go`、`tools.go`：后台任务、等待/终止和输出限制。
- `D:\code\adm\doc\admAgent-server.md`：上下文预算/稳定前缀的设计记录；这是文档证据，不据此断言当前 Go 服务端的运行时行为。

### ZCode（当前仓库实现/规格）

- `apps/zcode-cli/packages/core/src/tool/scheduler.ts`
- `apps/zcode-cli/packages/core/src/tool/executor/batch-runner.ts`
- `apps/zcode-cli/packages/core/src/tool/executor/result-serialization.ts`
- `apps/zcode-cli/packages/core/src/tool/executor/telemetry.ts`
- `apps/zcode-cli/docs/design/v2/tool/README.md`
- `apps/zcode-cli/docs/design/v2/tool/04-bash.md`
- `apps/zcode-cli/docs/design/v2/tool/08-glob.md`
- `apps/zcode-cli/docs/design/v2/tool/09-grep.md`
- `apps/zcode-cli/docs/design/v2/tool/19-tool-search.md`

本轮首阶段已落地成功路径阶段计时、结果事件发布等待和有界输出统计；真实任务样本已显示 Bash handler 是主要耗时来源，但尚未有可区分 Bash handler 内部运行时间的日志字段，也未完成同任务 ADM 对照。当前补充工作仅扩大终态与安全子阶段观测，不调整执行/并发语义；本节首阶段的真实 provider 优化收益仍未测；后续固定脚本任务集的 p50/p95、摘要请求数与验证限制见 8.3 及本轮验证报告。执行与验证耗时凭证见 [本轮耗时日志](efficiency-optimization-execution-log.md)。
