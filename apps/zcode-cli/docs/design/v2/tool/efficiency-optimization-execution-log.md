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
