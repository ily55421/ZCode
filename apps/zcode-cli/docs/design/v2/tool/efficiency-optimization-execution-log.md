# 工具效率优化执行耗时日志

## 本轮范围

记录三项优化的实施与验证墙钟时间，以及可复现的检查结果。产品运行时性能数据与代码修改/测试耗时分开记录；没有真实业务任务样本时，不填写产品性能 p50/p95 或成功率。

## 计时口径

- 计时窗口开始：2026-11-27T16:23:58.0474406Z
- 计时窗口结束：2026-11-27T17:11:09.6653964Z
- 总耗时：47 分 11.618 秒（2,831,618 ms）
- 窗口包含：规格、实现、定向验证及日志复核；不包括开始时间前只读摸底。
- 规格、实现、操作规范各阶段没有独立秒表起止记录，不填推测耗时；下面只列实际计时命令。

## 阶段记录

| 阶段 | 实际耗时 |
| --- | --- |
| 规格与变更边界 | 未独立计时 |
| 阶段耗时埋点与实现 | 未独立计时 |
| 操作流程与安全边界 | 未独立计时 |
| 总窗口（含验证、收尾） | 47 分 11.618 秒 |

## 命令耗时与结果

以下为命令运行期间 Stopwatch 实测的墙钟时间；并行命令时间相互重叠，不应相加估计总窗口。

| 命令/检查 | 耗时 | 结果 |
| --- | ---: | --- |
| contracts schema 定向测试（最终运行） | 876 ms | 4/4 通过 |
| core tool executor trace 定向测试（最终运行） | 9735 ms | 49/49 通过 |
| contracts 构建（刷新 workspace 声明） | 7008 ms | 通过 |
| contracts typecheck | 6934 ms | 通过 |
| core typecheck（contracts 构建后） | 14414 ms | 通过 |
| 根 `pnpm typecheck` | 25412 ms | 通过 |
| 根 `pnpm lint` | 5035 ms | 通过 |
| CLI `pnpm lint` | 13627 ms | 通过 |
| `pnpm architecture:check --changed`（最终复跑） | 13083 ms | 通过，0 violations / 0 baseline / 0 new |
| `git diff --check` | 253 ms | 通过；Git 仅对工作区其他既有文件报告换行转换警告 |
| CLI package 总入口 `pnpm typecheck` | 688 ms | 失败：找不到 `turbo`；已用受影响包直接 typecheck 通过替代 |
| root `pnpm fmt:check` | 19682 ms | 失败：全仓 9672 个文件报告格式问题；未做无关全仓格式化 |
| CLI 全量 `pnpm format:check` | 1864 ms | 失败：两份既有 dynamic-workflow graph fixture 的顶层 `for await` 被解析器拒绝 |

阶段耗时字段的回归在 core executor trace 测试中通过；artifact store 写入与结果事件发布均保持原有 trace/toolCallId 关联。`resultEventPublishMs` 只代表等待 `emitToolCallResult` Promise 的时间，不代表持久化或通知消费时间。

门禁结论：仓库 typecheck/lint、CLI lint、contracts/core 直接 typecheck、定向测试与 architecture check 通过。CLI 全量 typecheck 入口受缺失 turbo 阻塞；CLI 格式检查由既有 fixture 语法阻塞，格式检查目标文件参数也未能通过本机包装器单独运行，因此不声称本次文件已单独 format-check 通过。基线 freshness 脚本因 `git fetch origin --prune` TLS handshake failure 未完成。

## 本轮工作区基线

- 开工时存在未提交 UI、文档、E2E 与 CLI 优化方案改动；均保留，没有纳入本轮。
- `node scripts/check-workspace-freshness.mjs`：未完成；网络 TLS 握手失败，不代表本地代码错误。

## 产品性能基线

未运行固定的真实业务任务集；p50/p95、模型往返、成功率、取消/权限行为和日志扫描往返改善均未测。代码验证时间不能代替产品性能数据。

## 后续复测字段

至少按同一 trace 记录模型请求与工具等待、工具阶段耗时、调用数/并发组、原始与模型可见字节、截断/artifact、后台首进度与终态通知消费延迟、取消/超时/重试/权限拒绝/输出上限原因。用同一任务集比较 p50/p95、模型往返数、回读字节/token、成功率与取消/权限行为；日志只放结构化统计和稳定 ID。


## 2026-11-28：当前程序自基线、结果裁剪优化与复核

本节记录本轮实际运行结果，与上面的历史实施耗时分开。以修改前当前工作区的程序为基准，沿用现有序列化耗时、原始/返回字节及截断指标，先采样、后修改、再按同一口径复核；没有把缺少完整业务任务样本当成本轮局部验证的前置阻塞。

### 测量条件与边界

- 实际测量：基线 `2026-11-28T06:07:26.507Z`，改进后 `2026-11-28T06:09:35.287Z`。这是测量完成时间，不作为实施耗时。
- 环境：Windows x64、Node v24.22.1、Intel Core i9-14900HX；两次相同。项目声明的 Node 为 24.14.0，本机存在版本警告，本轮未切换运行环境。
- 入口：直接调用现有 `serializeOutput`，固定 9 个输入/预算/裁剪方向；每场景预热 3 次、正式采样 21 次。p50/p95 使用排序样本的 nearest-rank；计时不含输入哈希与结果核对。
- 1 MiChars 表示约百万 UTF-16 码元：ASCII 1,048,576 字节；中文 3,145,734 字节；emoji 混合 2,097,156 字节。小样本为 1,000 字节 ASCII。
- 原实现会为大输出执行 `Array.from(value)` 并反复二分拼接；现实现仅展开按方向选取的预算加一个 UTF-16 码元窗口，保留原有字节判断和二分语义。额外码元把截开的代理项置于可保留预算之外。
- 修改前源码 SHA-256：`03c888a253573ef8ef5d5ff9fdf132bb639efb8a38de42aa594a4fa8e6ac910d`；修改后：`2b1f4a491a9cdab04fc240fcee0eee80f155588c5ca56f1c3c0651248398cdac`。`result-serialization.ts` 两次 SHA-256 均为 `5048a8dd42683a0f5f630bf046145568ff9109d74550caacdafcd22c629041c8`。
- 本轮 scratch 保留 `result-projection-benchmark.mts`、`baseline-result-content-projection.ts`、`result-projection-baseline.json`、`result-projection-candidate.json`，包含全部采样值、输入/输出哈希和环境信息。命令：在仓库根执行 `pnpm exec tsx <本轮 scratch>/result-projection-benchmark.mts baseline`，修改后以 `candidate` 参数复测；不要覆盖已有基线。

### 同口径结果

以下均为序列化阶段耗时，单位 ms；不是模型请求或完整用户任务耗时。

| 场景与预算 | 基线 p50 | 改进后 p50 | 基线 p95 | 改进后 p95 | p95 降幅 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 小 ASCII，4 KiB，头 | 0.0049 | 0.0056 | 0.0112 | 0.0130 | 不计收益 |
| ASCII 1 MiChars，4 KiB，头 | 25.4565 | 1.3839 | 31.3089 | 1.4581 | 95.34% |
| 中文 1 MiChars，4 KiB，头 | 50.5495 | 2.1196 | 70.8464 | 2.7578 | 96.11% |
| emoji 混合 1 MiChars，4 KiB，头 | 47.7240 | 1.7229 | 51.8137 | 1.9777 | 96.18% |
| emoji 混合 1 MiChars，64 KiB，头 | 41.8554 | 9.7150 | 53.5709 | 16.3854 | 69.41% |
| ASCII 1 MiChars，4 KiB，尾 | 25.0202 | 1.3804 | 25.9023 | 1.4440 | 94.43% |
| 中文 1 MiChars，4 KiB，尾 | 44.1831 | 2.4283 | 61.9126 | 2.5587 | 95.87% |
| emoji 混合 1 MiChars，4 KiB，尾 | 41.3636 | 2.2519 | 46.9469 | 3.5461 | 92.45% |
| emoji 混合 1 MiChars，64 KiB，尾 | 40.3843 | 15.7756 | 47.5178 | 27.7868 | 41.52% |

9/9 场景的完整序列化结果 SHA-256、原始字节、返回字节和截断状态完全一致；每次运行均断言返回内容不超过同一字节预算。8 个大输出场景 p50/p95 全部低于本轮原程序基线。小输出 p95 增加 0.0018 ms，绝对值原样保留；这一路径未进入改动的裁剪分支，不把单进程微秒级差异宣传为优化或已证明的回归。

### 验证与实际阻塞

- `node scripts/check-workspace-freshness.mjs`：通过；main 与 origin/main 同步，ahead 0 / behind 0。
- contracts build：通过。
- core 定向回归：4 个文件、66 项通过，包括新加 Unicode/代理项/极小及小数字节预算回归 5 项、工具引用预算 9 项、多模态 3 项、执行器 trace 49 项。
- 首次执行器回归被工作区原有 `call-runner.ts` 多余右括号阻断；本轮只删除该括号，保留其他既有改动，复跑上述测试通过。
- 根 `pnpm typecheck`、根 `pnpm lint`、CLI `pnpm lint`、contracts/core 直接 typecheck、`pnpm architecture:check --changed`、`git diff --check`：通过；架构 0 violations / 0 baseline / 0 new。根 lint 包含既有告警，本轮两个裁剪文件及 `call-runner.ts` 未命中告警。
- CLI 总类型检查：未通过；入口仍因缺少 `turbo` 无法启动。以 contracts/core 直接类型检查作为受影响包证据，不称总入口通过。
- CLI 全量格式检查：未通过；被既有 dynamic-workflow graph fixture 的顶层 `for await` 解析错误阻断。对 scratch 副本独立格式化复核，本轮裁剪源码与新测试按规范校验；`call-runner.ts` 仍有既有格式差异，不做无关整文件格式化。
- 未测：真实模型任务总耗时/成功率/模型往返数、取消延迟、跨平台运行、长期内存行为。当前收益仅指上述固定输入下的结果序列化阶段；没有用代码验证命令耗时替代产品基线。

## 2026-11-29：首批统计质量与跨阶段关联

状态：首批实现、定向回归与包级验证已完成；CLI 聚合类型检查和全量格式检查的环境 / 既有 fixture 阻塞见下文。沿用现有 runtime、executor、SQLite usage 与日志体系；不调整并发上限或调度策略，不迁移或改写本机历史数据库。规格见 [Usage Observability](../usage-observability.md#first-batch-data-quality-and-correlation-2026-11-29)。

| 工作项 | 进度 / 证据 |
| --- | --- |
| 基线与架构 | freshness 通过；架构基线 0 violations / 0 baseline / 0 new；开工工作区干净 |
| Spec 与验收边界 | 已更新 usage spec 和工具端到端变更链路 |
| 回合错误计数 | 已修复；真实 executor 错误不在局部 events 数组中，汇总改为合并已接受终态的去重投影 |
| 首输出与审批 | 已完成；结果路径移除完成时间回填和审批 none，SQLite 按最早真实观测收敛配对字段；实库回归 9/9 通过 |
| 请求 / 工具关联 | 已实现并通过回归；真实 assistantMessageId 为 stepId，逻辑调用进入 adapter invocation context；同批流中 / 流后工具保留各自物理 requestId |
| 结算 / 下一轮准备计时 | 已实现并通过阻塞、失败、取消回归；单调时钟独立测量，不改旧 duration 边界 |
| 构建身份 | 已完成并通过回归；进程 UUID、CLI 版本 / 构建 commit、真实 CJS bundle SHA-256、schema version 统一进入启动和终态日志；未知为 null，OTel 省略未知字段；早期 enabled / disabled 默认遥测准备均不冻结权威身份 |
| 最终门禁 | 根 typecheck、根 lint、CLI lint、contracts/core/adapters/telemetry/bootstrap/cli 直接 typecheck、architecture 和 diff whitespace 已通过；CLI 总 typecheck 缺 turbo，format:check 被既有两份 graph fixture 的顶层 for-await 解析阻断 |

已执行：core 9 个定向文件 125/125 通过（统计 5、结算 12、流中工具身份 15、executor trace 49、恢复/续写/状态/错误/trace 兼容 44）；adapters 实库用量与日志继承 22/22 通过；CLI 构建回归 15/15 通过。

CLI 主入口原生 `node:test` 回归首轮 202/205，3 项子进程在进入业务断言前因 Windows 绝对路径 `--import` 触发 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。`HEAD` 中已有相同 loader 路径写法。使用仓库外临时 `registerHooks`（经 `NODE_OPTIONS` 传给子进程）规范化 Windows 绝对路径为 file URL，并将工作区同名 `debug` 定位到实际外部依赖后，205/205 通过；未修改依赖安装或测试源码。协议生命周期此前通过 11/11，同样使用临时 Vite alias 并内联 proxy-agent / agent-base。

Lint 实际结果：根 535 warnings / 0 errors；CLI 最终复跑 88 warnings / 0 errors，另接纳 3 项原样上游 max-lines 存量。本次涉及的长文件仍有既有 max-lines 与未改代码告警，不把告警数写成零。CLI 全量格式扫描仍退出 2；全部 33 个改动源码已通过已安装 oxfmt API 的逐文件稳定性复核。根 `fmt:check` 本轮未重跑，不声称全仓格式通过。

最终回归合计 392 项通过，按文件去重计数，不累加重复运行：

| 验证入口 / 范围 | 结果 |
| --- | --- |
| core 9 个定向文件（统计、结算、关联及兼容路径） | 125/125 |
| adapters `usage-query.test.ts`、`logging.test.ts` | 22/22 |
| CLI 原生 `tests/build.test.mjs` | 15/15 |
| CLI 原生 `tests/cli.unit.test.ts`（上述临时加载器） | 205/205 |
| telemetry `tests/bootstrap.test.ts`（含初始化顺序） | 10/10 |
| telemetry 实际 OTLP、bootstrap 身份、协议生命周期（上述临时 Vite 配置） | 15/15 |

contracts 与 telemetry 已重新 build，避免以旧 dist 验证；直接包级 typecheck 覆盖 contracts/core/adapters/telemetry/bootstrap/cli。`pnpm architecture:check --changed` 最终结果 0 violations / 0 baseline / 0 new。关联与计时链路另经只读复核，无待处理正确性问题；身份缓存初始化顺序问题已修复并补双路径回归。没有创建提交、推送或替换本机安装。

构建身份边界：官方启动先准备权威身份。更早调用低层 enabled telemetry 的自定义调用方只能得到当时可用的 Exporter 快照；后续权威初始化不会被空值缓存阻止，正常重建 Owner 后消费该真实身份。源码 / SEA / 不可读取 bundle 的哈希维持 null。未运行正式生产 bundle 构建启动验收。

环境：Windows x64，Node v24.22.1、pnpm 10.33.2；仓库要求 Node 24.14.0，本机当前版本较新，未切换环境。规格、实现及本轮总窗口未独立计时，不估算耗时。真实 provider 固定任务集 p50/p95、整体任务收益与 macOS/Linux 运行尚未测量。

## 2026-11-29：第二阶段受限 readyQueue 回归与候选对照

状态：受限实验实现、定向回归、最终候选性能采样及独立证据复核已完成；聚合验证仍有下列阻塞，不能标记为全部验证完成。默认保持 `batch`，项目配置不能激活实验，回滚为设置 `batch` 或删除 scheduling 配置。第一阶段及其他工作区改动均保留；没有提交、推送、安装依赖、修改权限配置或替换本机安装。

### 本轮回归暴露并修复的问题

先更新 [第二阶段规格](efficiency-optimization-plan.md#81-第二阶段受限-ready-queue-实验2026-11-29) 和 [工具变更链路](00-tool-change-chain.md)，再补失败回归及最小修复；既有 Scheduler 拥有依赖/安全屏障，Executor 拥有活跃/待执行集合，没有增加 session 队列或恢复 owner。

| 触发场景 | 根因证据 | 修复及最终回归 |
| --- | --- | --- |
| 默认 / 显式 batch 在晚到调度前已取消 | 对所有模式提前检查 abort，跳过旧 `batch_start`，断流恢复的 earlier part 从 running 变成 pending；参数化用例先出现 2 failed / 1 passed | 提前关闭 admission 仅用于 readyQueue；默认 / batch 保留原落盘边界。三模式恢复回归均通过，取消后 handler 均不执行 |
| grandchild、child、parent 逆序声明传递依赖 | 分组使用拓扑顺序，但安全区段按原声明顺序计算层级，导致 child / grandchild 被误合并；新增测试先失败 | descriptor 复用拓扑顺序，直接 / 传递依赖继续形成硬屏障；scheduler 13/13 通过 |
| metadata 安全，但 permission 要求审批或声明副作用 | registry 二次核对只读 metadata，新增两项冲突用例均先失败 | 同时核对有效 permission，未覆盖字段使用权限服务既有 `?? metadata` fallback；冲突回退 batch，缺省 permission 的安全 runtime fixture 仍可补槽 |

新增执行器回退矩阵覆盖 descriptor 缺失 / 错配、registry 缺失、未知或非只读、不支持安全并行、destructive、workspace 副作用、metadata / permission 审批及副作用冲突、turn-control、HookRunner；另以真实 executor 覆盖普通错误 / timeout 后继续 admission、槽位不泄漏。修复中曾过严要求 permission 显式存在，导致真实 runtime readyQueue 用例回退；最终已按既有权限 fallback 修正，未保留该中间实现。

### 最终定向验证与门禁

本轮规格、实现、门禁及总窗口未独立计时，不估算耗时；Vitest 报告的 suite duration 仅是测试耗时，不是产品收益。

| 范围 / 命令 | 实际结果 |
| --- | --- |
| core 最终 7 文件 | 143/143 通过；scheduler 13、executor trace 68、CLI core settlement contract 1、turn-tool-usage 5、runtime-trace 24、runtime-tool-result-settlement 15、streaming-tool-part-identity 17；suite duration 14.16 s |
| adapters `config.test.ts` | 83/83 通过 |
| bootstrap `runtime-config.test.ts` | 44/44 通过；配置字段合并、默认与 override 链路保留 |
| contracts build、core build | 通过；刷新 workspace 声明后 bootstrap 不再报 scheduling 不存在 |
| contracts / adapters / core / bootstrap 直接 typecheck | 通过；最终再跑 core / bootstrap 均通过 |
| 根 `pnpm typecheck` | 通过 |
| 根 `pnpm lint` | 通过，535 warnings / 0 errors |
| `pnpm --dir apps/zcode-cli lint` | 通过，88 warnings / 0 errors，另 3 项 pristine upstream line-count diagnostics |
| `pnpm architecture:check --changed` | 通过，0 violations / 0 baseline / 0 new；不将架构检查当 runtime 证明 |
| `git diff --check` | 通过，仅有 LF / CRLF 转换提示 |
| `node scripts/check-workspace-freshness.mjs` | 通过；当前分支无 upstream，相对 origin/main ahead 2 / behind 0 |
| `pnpm --dir apps/zcode-cli typecheck` | 未通过，缺少 `turbo`；直接包级检查不冒充聚合入口通过 |
| `pnpm --dir apps/zcode-cli test -- --run` | 未进入全量测试；pretest 构建提示 Node.js v24.14.0 未安装或找不到 |
| CLI `format:check` | 退出 2，被既有 `dynamic-workflow/tests/graphs/async-promise-for-await-of.ts:7`、`control-flow-for-await.ts:5` 顶层 `for await` 解析错误阻断 |
| 44 个 modified CLI `.ts` / `.mjs` / `.json` | 已用安装的 oxfmt API 只读比较格式输出，44/44 稳定；不等于全量格式检查通过 |
| 根 `fmt:check` | 本轮未重跑；不声称全仓格式通过 |

最终串行命令（全部退出 0）：

```text
pnpm --filter @zcode/core exec vitest run tests/scheduler.test.ts tests/tool-executor-trace.test.ts tests/runtime-tool-result-settlement.test.ts tests/runtime-streaming-tool-part-identity.test.ts tests/turn-tool-usage.test.ts tests/runtime-trace.test.ts tests/tool-result-settlement
pnpm --filter @zcode/core build
pnpm --filter @zcode/bootstrap typecheck
pnpm --filter @zcode/core typecheck
pnpm typecheck
pnpm lint
pnpm --dir apps/zcode-cli lint
pnpm architecture:check --changed
git diff --check
```

### 扩展兼容回归与隔离对照

扩展 13 文件：333 passed / 7 failed / 3 skipped（343 项），未写成全通过。失败为 `runtime-tool-loop.test.ts` 五项（Bash cwd 两项、cwd 后 message root、yolo + Plan 的 ExitPlanMode 拒绝预期、workspace rewind）和 `tool-executor-read-deny-probe.test.ts` relative rule 两项；其中路径差异与 Windows 路径规范化有关，未据此推断引入提交。

用仓库外 Vite load / transform 插件，仅将 scheduler 与 batch-runner 覆盖为 `git show HEAD` 源码，其他实现仍为当前工作区。针对这 7 项的当前实现和 HEAD 调度覆盖对照均为 7 failed / 1 passed / 178 skipped；`overlay-hooks.log` 确认两个模块的 load / transform 覆盖实际生效。因此排除了本轮这两份调度实现作为这 7 项失败的必要条件，但不能称整个干净 HEAD 已验证或扩展 suite 通过；没有修改这些范围外测试。

对照证据保存在 `D:/code/ai/ZCode-scratch-ready-queue-20261129/`：`vitest-head-overlay.config.mjs`、`baseline-current.log`、`head-overlay-verified.log`、`overlay-hooks.log`。最终门禁日志为本轮临时目录中的 `call_xGpLdNTPPkGCB29CfgJjIjY1-stdout.log`；与前文历史测试不累加去重总数。

### 最终候选的同输入调度对照

本轮对照基线是**当前候选源码中默认 / 显式 batch 的行为，不是修改前版本**。使用真实 `ToolScheduler.schedule` 和 `ToolExecutor.executeSchedule`，16 个显式安全的只读混合耗时调用；handler 为受控 timer fixture，不调用模型、网络或业务文件 IO。延迟输入为 `[160, 20, 10, 10, 140, 10, 20, 10, 120, 20, 10, 10, 100, 10, 10, 20]` ms。默认、batch、readyQueue 的上限同为 4，串行对照上限为 1；没有通过提高上限或缩减输出制造收益。

- 环境：Windows x64，OS release 10.0.26100，Intel Core i9-14900HX / 32 逻辑核，Node v24.22.1、tsx 4.21.0、pnpm 10.33.2。仓库固定 Node 24.14.0 与实际版本不一致，未更换依赖或配置。
- 采样窗口：UTC `2026-11-28T17:39:43.561Z` 至 `2026-11-28T17:41:26.654Z`，本地 Asia/Shanghai 为 2026-11-29 01:39:43.561 至 01:41:26.654；窗口含预热、样本落盘及末尾源码校验，不是实现耗时。
- 每模式 × 每预算预热 3 次、正式 21 次；合计 24 次预热、168 次正式运行。各变体在单进程内顺序运行，每轮轮换预算及模式顺序；本轮测试 / build / lint 和隔离对照均在采样前结束。
- 计时从真实 `scheduler.schedule` 前开始，到 `executeSchedule` generator drain 结束；包含 fixture trace / descriptor 断言和消费记账，排除 drain 后的结果核验、归一化 / hash 和文件写入。`summary.json` 中计时描述简写为排除 assertions，实际仅排除 drain 后的断言，以此处及脚本真实边界为准；保留原始产物不改写。
- p50 / p95 使用 nearest-rank；21 个排序样本分别取第 11 / 20 项。源码前后校验 1332 个源文件全部相同。

以下为局部调度至结果结算耗时，单位 ms；每行均为 21 个正式样本，每次 16/16 成功，累计 336/336。两类预算分别作用于每次调用的 inline / model 输出。

| 预算 / 截断 | 模式 | 上限 / 每次峰值 | p50 | p95 |
| --- | --- | --- | ---: | ---: |
| 64 KiB / 不截断 | 默认 | 4 / 4 | 549.67 | 567.74 |
| 64 KiB / 不截断 | batch | 4 / 4 | 555.92 | 563.03 |
| 64 KiB / 不截断 | readyQueue | 4 / 4 | 225.20 | 242.64 |
| 64 KiB / 不截断 | 串行 batch | 1 / 1 | 793.28 | 812.35 |
| 512 B / 截断 | 默认 | 4 / 4 | 549.43 | 560.12 |
| 512 B / 截断 | batch | 4 / 4 | 546.01 | 561.72 |
| 512 B / 截断 | readyQueue | 4 / 4 | 225.72 | 235.33 |
| 512 B / 截断 | 串行 batch | 1 / 1 | 791.88 | 817.37 |

readyQueue 相对显式 batch：64 KiB 场景 p50 / p95 分别下降 59.49% / 56.90%；512 B 场景分别下降 58.66% / 58.10%。默认与显式 batch 的全部样本仍保留首批屏障，readyQueue 的全部样本均在首批最慢调用结束前补入后续安全调用；另有 deferred gate 预检证明补槽次序，不仅依赖 timer 耗时推断。

### 原始证据与结果等价性

产物目录为 `D:/code/ai/zcode-scheduling-benchmark-wWRtDq/`，保留 `benchmark.mts`、`tsconfig.scratch.json`、`environment.preparation.json`、`current-baseline-source/`、`current-baseline-manifest.json`、`preflight.json`、`raw-samples/*.json`、`raw-samples-index.json`、`summary.json`、`verify.mjs` 和 `verification.json`。较早两轮准备目录未覆盖，未将其预检误记为正式样本。

| 证据 | SHA-256 |
| --- | --- |
| scheduler.ts | `8a75e66910d7e0200ba179d14126e002339964b2afc76ad4d4c6b60d89c70a11` |
| executor/batch-runner.ts（最终 permission fallback） | `1dcf12b9ae227f26f321568b2c8ec6339f4824384d37b33433bbd9c870cffb57` |
| baseline manifest entries | `eb52175f3cd9d35890a701865a6a556768281829984543cf537f9182aeb3ae9e` |
| 固定输入 | `cd8ac02eb31647409a1a88f320fcb6ec3854022f4bebfa2285aaf6d04617d86a` |
| benchmark.mts | `7c524e449fbe3168c5fc2835b56922ae4dd8bb3980b8ec4ff20c46570ade31d3` |
| summary.json | `1a744716f27a70389e2e47de36e93ef8aaf0c37bc692c388d298895966775a99` |
| raw-samples-index.json | `2aae8c0d75ecdbc8a1adbbe81556b65208310b044dabaa9db778a9fdd4005b8b` |

稳定结果 hash 仅去掉 `durationMs`、`startedAt`、`completedAt`、performance 中以 Ms 结尾的时间字段及 `serialization.artifactWriteMs`，保留结果身份、success、output、modelContent、字节和截断等语义字段。所有模式和所有重复在同一预算下完全一致：

| 每次 16 调用合计 | 64 KiB | 512 B |
| --- | ---: | ---: |
| 原始输出字节 | 28764 | 28764 |
| 返回字节 | 28764 | 8192 |
| 截断调用数 | 0 | 16 |
| 归一化结果 JSON 字节 | 121233 | 58333 |
| 归一化结果 SHA-256 | `8be40204c2ff1898985b43ad8a008de62fe0e1eef32016feae0edabe1660622f` | `da01745fb7d4b3766117856511c45dd6e40f35aa6b1d4f27fe3ecd7792c01bc5` |

正式运行 2688/2688 调用成功；所有调用 ID 配对、唯一性、原调度顺序、trace、终态数与字节预算断言通过，活跃 handler 最终均归零，网络 fetch 次数为 0。独立校验于 UTC `2026-11-28T17:42:28.140Z` 完成：1345 份源码 / 配置快照与 192 份原始 JSON（含预热）的文件 SHA-256、归一化结果、ID 顺序、字节 / 截断及分位数重算全部通过。校验脚本首次手写预期遗漏 `createToolCallId` 的 `tool_` 前缀，仅修正仓库外 verify 预期后通过；没有修改 benchmark / 原始样本或重新采样。

实际命令从仓库根运行：

```text
node D:/code/ai/ZCode/node_modules/tsx/dist/cli.mjs --tsconfig D:/code/ai/zcode-scheduling-benchmark-wWRtDq/tsconfig.scratch.json D:/code/ai/zcode-scheduling-benchmark-wWRtDq/benchmark.mts measure
node D:/code/ai/zcode-scheduling-benchmark-wWRtDq/verify.mjs
```

以上命令记录实际采样入口，不应在已有目录直接重跑：产物采用 `wx` 写入且不覆盖。复测须准备新的空目录与匹配的源码快照 / manifest，保留原样本；现有 `verify.mjs` 也不覆盖已有 verification 文件。

阶段结论：受控本地样本证明安全区段补槽有收益，配置继续默认 batch；没有启用实验作为全局默认。实现、定向回归及候选对照已完成，但 CLI 聚合 typecheck / test、全量格式和扩展 suite 的既有失败仍如上，第二阶段不标记为全部验证完成。真实 provider 固定任务总耗时 / 成功率 / 模型往返数、macOS / Linux 运行及桌面 / 手机完整恢复验收未测；本轮 runtime 恢复回归不能冒充这些平台验收，timer fixture 结果也不能冒充整体用户任务收益。