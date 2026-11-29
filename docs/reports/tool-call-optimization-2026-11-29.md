# 工具调用优化与验证报告

日期：2026-11-29。源码工作区：ZCode 4.0.4 基线。报告记录源码修复与受控验证；没有替换当前安装包、提交或推送。

## 交付结果

1. **耗时精度合同**：executor 内部诊断保留高精度，仅在构造终态 performance 时将受信任的有限非负耗时取整。严格整数 schema 不放宽，非法负数 / NaN / Infinity 仍拒绝。成功、失败、取消终态覆盖真实 V4 fact 发射；取消 fact 沿用现有映射，仅验证生命周期发射及无归一化错误，不声称其中包含 performance。
2. **减少无效模型往返**：microcompact 改写旧工具结果后，在 copy-on-write 投影中使覆盖该旧内容的后续 assistant usage 失效；保留清理前有效基线，复用既有失效函数。原始计费记录、缓存累计、工具配对、结果保留与调度规则不变。
3. **固定任务基准**：同版 harness、固定脚本 provider、模型标识、上下文、缓存、输出与调度预算；每侧 4 个场景 × 8 个正式完整任务，另有 4 个 warmup。正式对照共 64 个任务，修改前后均 32/32 成功。

## 确认的变化

- 主请求：64 → 64；摘要请求：8 → 0。
- 仅适用于显式开启 microcompact 且实际清理旧结果的路径；默认开关不变。临界场景稳定消除每任务一次多余摘要。控制 provider 声明的摘要输入 / 输出 token 合计减少 2,560 / 192；这些是固定 fixture 用量，不是实际账单，也没有换算货币。
- 32 对任务的最终输出 SHA-256、UTF-8 字节和工具数一致；80 对原始工具结果的哈希、字节及事件报告的截断状态一致，本次均为未截断。harness 检查工具结果 ID 唯一、在请求工具结果中出现，以及最终主请求仍含最近结果 ID；这不等于模型理解或最新正文哈希验收。最新正文保留、结果投影和预算另由 runtime-compact 等定向回归覆盖。缺失截断字段时 harness 会记录 `not_reported`，不伪造状态。
- 本地清理后仍超限的回归保留自动摘要；未清理路径保留原始基线。没有自动批量删除有效历史或扩大副作用并行。

## 受控耗时

P50 / P95 使用 nearest-rank，单位 ms。每场景 N=8，P95 等于该场景最大值。两侧 harness / task-contract 哈希完全相同。before-v2 在精度修复进行中采样，并非整棵未修改版本；最初源码指纹另存 source-before JSON。两侧测量源码同时包含 compact helper 与 call-runner 的联合差异，不是单文件隔离或完整版本 A/B。单次进程内本地对照受编译预热、GC、系统调度影响；最终采样的四场景 P50/P95 均高于修改前，本轮耗时未证实改善；保留中间采样，不选择较快结果替换最终值，也不用它推断真实 provider 或总体提速。固定 handler 含 2 ms 延迟，用于验证并行/保序，不能作为真实磁盘性能。

| 场景 | 每侧 N | 修改前 P50 / P95 | 修改后 P50 / P95 | 主请求 | 摘要请求 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 独立只读并行 | 8 | 18.722 / 27.051 | 21.503 / 30.155 | 16 → 16 | 0 → 0 |
| 保序调用 | 8 | 35.605 / 44.769 | 46.983 / 61.509 | 16 → 16 | 0 → 0 |
| 短上下文 | 8 | 5.165 / 6.147 | 6.390 / 8.359 | 8 → 8 | 0 → 0 |
| 本地清理与用量基线 | 8 | 32.620 / 41.828 | 42.703 / 55.419 | 24 → 24 | 8 → 0 |

## 请求规模与压缩代价

32 个正式任务合计；字节只计实际脚本端口收到的 messages JSON 和返回的 text/toolCalls JSON，不是 HTTP wire bytes。脚本声明用量固定，不能推断真实 tokenizer 或净费用。跳过摘要后保留的上下文可能更大，须同时看主请求输入规模，不能只看省掉的摘要。

| 类别 | 指标 | 修改前 | 修改后 |
| --- | --- | ---: | ---: |
| 主请求 | 消息 JSON 输入字节 | 397,120 | 396,232 |
| 主请求 | text/toolCalls JSON 输出字节 | 8,328 | 8,328 |
| 主请求 | 脚本声明输入 token | 84,768 | 84,768 |
| 主请求 | 脚本声明输出 token | 2,368 | 2,368 |
| 摘要请求 | 消息 JSON 输入字节 | 75,016 | 0 |
| 摘要请求 | text/toolCalls JSON 输出字节 | 600 | 0 |
| 摘要请求 | 脚本声明输入 token | 2,560 | 0 |
| 摘要请求 | 脚本声明输出 token | 192 | 0 |

## 回归与工程门禁

以下记录最后一次同名检查；完整尝试历史、UTC 时间、实际命令耗时与测试计数保存在 verification JSON。工程命令耗时不是产品延迟。扩展回归共 879 个：858 通过、21 失败；整组未全绿，基线复核另列。非零检查：cli-typecheck, cli-format, core-regressions, bootstrap-regressions, cli-format-final, bootstrap-fresh-build-regressions。

| 检查 | 命令 | 退出码 | 通过测试 |
| --- | --- | ---: | ---: |
| root-typecheck | `pnpm typecheck` | 0 | — |
| root-lint | `pnpm lint` | 0 | — |
| architecture | `pnpm architecture:check --changed` | 0 | — |
| diff-check | `git diff --check` | 0 | — |
| cli-lint | `pnpm --dir apps/zcode-cli lint` | 0 | — |
| cli-typecheck | `pnpm --dir apps/zcode-cli typecheck` | 1 | — |
| contracts-build | `pnpm --filter @zcode/contracts build` | 0 | — |
| contracts-typecheck | `pnpm --filter @zcode/contracts typecheck` | 0 | — |
| core-typecheck | `pnpm --filter @zcode/core typecheck` | 0 | — |
| bootstrap-typecheck | `pnpm --filter @zcode/bootstrap typecheck` | 0 | — |
| cli-format | `pnpm --dir apps/zcode-cli format:check` | 2 | — |
| core-regressions | `pnpm --filter @zcode/core exec vitest run tests/tool-agent-telemetry.test.ts tests/tool-executor-error.test.ts tests/tool-executor-trace.test.ts tests/microcompact.test.ts tests/runtime-compact.test.ts tests/compact-policy.test.ts tests/compact-summary-model-request.test.ts tests/runtime-compact-telemetry.test.ts tests/runtime-output-token-continuation-compact.test.ts tests/deferred-call-history.test.ts tests/session-history-rewind.test.ts tests/scheduler.test.ts tests/runtime-background-bash-output.test.ts tests/background-task-control.test.ts tests/background-notifications.test.ts tests/workflow-terminal-notification.test.ts tests/runtime-task-notification-usage.test.ts tests/context-builder.test.ts tests/runtime-context-announcements.test.ts tests/result-content-projection.test.ts tests/tool-search-result-budget.test.ts --reporter=json --outputFile=C:/Users/dds/AppData/Local/Temp/zcode-benchmark-20261129-1620/optimization-verification/core-regressions.json` | 1 | 581 |
| bootstrap-regressions | `pnpm --filter @zcode/bootstrap exec vitest run tests/v4-gateway.test.ts tests/v4-cold-resume.test.ts tests/v4-physical-delivery.test.ts tests/v4-background-bash-output.test.ts --reporter=json --outputFile=C:/Users/dds/AppData/Local/Temp/zcode-benchmark-20261129-1620/optimization-verification/bootstrap-regressions.json` | 1 | 236 |
| mcp-regressions | `pnpm --filter @zcode/adapters exec vitest run tests/mcp-remote-recovery.test.ts tests/mcp-connection-pool.test.ts --reporter=json --outputFile=C:/Users/dds/AppData/Local/Temp/zcode-benchmark-20261129-1620/optimization-verification/mcp-regressions.json` | 0 | 37 |
| contracts-regressions | `pnpm --filter @zcode/contracts exec vitest run tests/tool-execution-telemetry.test.ts --reporter=json --outputFile=C:/Users/dds/AppData/Local/Temp/zcode-benchmark-20261129-1620/optimization-verification/contracts-regressions.json` | 0 | 4 |
| cli-format-final | `pnpm --dir apps/zcode-cli format:check` | 2 | — |
| cli-lint-final | `pnpm --dir apps/zcode-cli lint` | 0 | — |
| diff-check-final | `git diff --check` | 0 | — |
| core-build-final | `pnpm --filter @zcode/core build` | 0 | — |
| bootstrap-fresh-build-regressions | `pnpm --filter @zcode/bootstrap exec vitest run tests/v4-gateway.test.ts tests/v4-cold-resume.test.ts tests/v4-physical-delivery.test.ts tests/v4-background-bash-output.test.ts --reporter=json --outputFile=C:/Users/dds/AppData/Local/Temp/zcode-benchmark-20261129-1620/optimization-verification/bootstrap-fresh-build-regressions.json` | 1 | 231 |
| scoped-format-final | `pnpm --dir apps/zcode-cli exec oxfmt --check packages/core/src/tool/executor/call-runner.ts packages/core/src/runtime/helpers/compact.ts packages/core/tests/tool-agent-telemetry.test.ts packages/core/tests/microcompact.test.ts packages/core/tests/runtime-compact.test.ts packages/core/tests/runtime-efficiency-benchmark.test.ts packages/bootstrap/tests/v4-gateway.test.ts` | 0 | — |

本次新增/变更的 15 项用例全部通过，已从原始测试 JSON 逐项提取。适配器 MCP 冷连接 / 共享热连接 / 丢失订阅恢复 37/37 通过；遥测合同 4/4 通过。后台通知、桌面 continuous、手机 replayable 冷恢复及物理投递纳入独立协议回归，但整组非全绿；不将其等同于 32 个 runtime 工作负载中的真实外部服务压测。

### 失败复核与环境限制
核心原 14 项失败（后台任务 3、context fixture 3、compact 恢复 8）在临时 Vite 配置下，将本次两份生产模块替换为 HEAD 内容后逐项复现：失败首行和断言位置 14/14 相同。当前测试与其余工作区保持原样；这不是整棵干净 HEAD 的全量验证。

协议原 7 项失败的隔离配对中，6 项 cold-resume 两边均通过、原失败未复现，原始错误另含 Windows EBUSY 文件锁；oversize model event 两边均报 STACK_TRACE_ERROR。未修改默认超时或断言，不能把小范围通过覆盖原批量失败，也不据此断定未复现项的根因。

发现协议公开入口当时加载陈旧 core dist：两份产物与 HEAD 转译字节相同，与当前源码不同。该轮关闭替换仅代表旧 dist；随后已执行 pnpm --filter @zcode/core build 成功，并记录新产物哈希，补做当前构建协议回归。

当前 core 构建后的协议补充回归：231/243 通过、12 失败（exit 1）；新增三项 gateway 终态 fact 用例仍 3/3 通过。具体失败逐项保存在 verification JSON，原 879 项统计不改写。

补充批量中新出现的 5 项 cold-resume 失败已另作 HEAD / 当前 fresh dist 精确配对，两侧均 5/5 通过、原失败未复现。原 5 项错误均含 EBUSY，但不能据此确定它是首因还是失败后的清理错误；环境 / 批量差异仍未归因，不将这次小范围通过写成整组修复完成。

根 pnpm typecheck、pnpm lint、架构检查均 exit 0；根 lint 有 535 warnings。CLI lint 最终 exit 0。CLI aggregate typecheck exit 1，实际阻断为 turbo 命令不可用；contracts build 与 contracts/core/bootstrap 直接 typecheck 均 exit 0，替代检查不等于 aggregate 通过。

CLI 全目录 format:check 最终 exit 2：未改动 dynamic-workflow/tests/graphs/async-promise-for-await-of.ts:7、control-flow-for-await.ts:5 的 for-await 夹具解析失败。本次七份 TypeScript 变更文件单独 oxfmt --check 全部通过；git diff --check 通过。

环境：Node v24.22.1，项目固定 v24.14.0；pnpm 10.33.2。未在固定 Node 版本复测。补充构建后验证单独计数，不与原 879 项相加，也不覆盖原始失败。

## 复现

在仓库根目录运行（输出文件须不存在，避免覆盖证据）：

```bash
ZCODE_TOOL_EFFICIENCY_BENCHMARK_LABEL=local-check \
ZCODE_TOOL_EFFICIENCY_BENCHMARK_OUTPUT=docs/reports/runtime-efficiency-local-check.json \
pnpm --filter @zcode/core exec vitest run tests/runtime-efficiency-benchmark.test.ts
```

未设置输出环境变量时该基准跳过，不写文件。真实 AgentRuntime 运行到最终响应，provider 为进程内固定端口，不访问网络或付费模型。模型标识、seed、缓存字段、并发预算、warmup、源码指纹、输入输出体量、每次请求与每个任务的耗时均见原始 JSON。

## 边界

- 原 117.460 秒真实流量任务仍是单个观测样本，不能与此固定任务直接计算版本提升率。
- 真实模型行为、网络 P50/P95、货币费用、外部 MCP 启动耗时、UI 帧率与多进程容量未重新实测。
- 未修复或回填历史已丢失遥测；源码修复不等于已安装客户端生效。
- 原始用户日志、数据库和安装文件没有改写。合成测试不包含真实提示、文件内容、凭据或内部端点。

## 证据文件

- `runtime-efficiency-before-2026-11-29-v2.json`
- `runtime-efficiency-after-final-2026-11-29.json`
- `tool-call-optimization-2026-11-29.source-before.json`
- `tool-call-optimization-2026-11-29.comparison.json`
- `tool-call-optimization-2026-11-29.verification.json`
- `tool-call-optimization-2026-11-29.baseline.json`
