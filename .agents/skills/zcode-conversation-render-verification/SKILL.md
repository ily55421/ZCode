---
name: zcode-conversation-render-verification
description: ZCode 主对话出现耗时缺失、思考或工具显示不全时，确认渲染入口、时间事实与折叠过滤，并用真实组件浏览器验收。
tags: ["自习"]
---

# ZCode 对话过程显示验收

## When to Use

- 用户反馈主对话没有耗时、思考不完整或工具调用不可见。
- 主聊天与模型调用轨迹都有类似字段，容易修错入口。
- 需要验证完整过程在思考/Todo 设置关闭、长内容及窄屏下的行为。

不用于会话索引、归档、删除、跨 Host 路由或 Provider 内部未返回的推理。这些问题需要各自的规格与证据。

## Procedure

1. 用 `bash` 从仓库根确认工作区及现有改动：

```powershell
git status --short
node scripts/check-workspace-freshness.mjs
pnpm architecture:check --changed
```

远端 TLS 失败时保留错误，可用 `node scripts/check-workspace-freshness.mjs --no-fetch` 核对本地已保存引用；不把它描述成成功 fetch。

2. 先认定用户截图所属入口。用 `grep` 或以下代码搜索定位：

```powershell
rg -n 'ReasoningRowView|AssistantHistoryStatus|messageStreamShowReasoning|messageStreamShowTodos' packages/ui/src/v4 -g '*.ts' -g '*.tsx'
rg -n 'CallMetadata|durationMs' packages/ui/src -g 'ModelTrajectory*.tsx'
```

主对话由 `ConversationTurnGroup.tsx`、`ConversationRowView.tsx` 和 `conversationTurnWorkSegments.ts` 负责；轨迹面板由 `ModelTrajectoryPaneParts.tsx` 负责。一个入口的修复不能证明另一个入口已修复。

3. 用 `read` 逐层核对：原始 projection rows → 可见性过滤 → 外层历史折叠 → 连续摘要组 → ReasoningContent 内部限高。按原始行计数，检查工具分发和 ToolCallBlock 是否还有 Todo 第二层过滤。完整模式必须贯穿全部相关过滤，保留原始 rowId 与 toolCallId 顺序。

4. 追踪时间事实生产者：`TurnHeader.activeMs/endedAt` 与 `ReasoningRow.durationMs` 是不同层级。整轮时长不能冒充单段思考时间。`durationMs` 只是 schema 可选字段时，继续查 projector 是否真正写入；不能根据类型存在就声称有数据。缺失历史事实显示未记录，不能用当前时钟让历史耗时继续增长。

5. 修改前维护相邻规格与浏览器回归。工具夹具必须填协议要求的 `inputText`，即使已经有结构化 `input`；遗漏它会在 `resolveToolInputPreview` 读取 `.length` 时崩溃。重用真实组件，不只检查静态字符串。显式测试常规思考与 Todo 关闭后的完整模式、长思考首尾内容、所有工具原序、无横向溢出，以及收起/重挂载后耗时稳定。

6. 对大型 ConversationTurnGroup 闭包使用测试内的 Vite `build` + `preview`，参考 `packages/ui/test/browser/manual-review/pending/conversation-full-process.test.mjs`。Windows 开发服务器可能逐个加载大量模块；不要把这种超时当成功能断言失败，也不要仅增大超时掩盖 pageerror。记录 `pageerror.stack`。运行：

```powershell
$env:TEMP = $env:PI_SCRATCH_DIR
$env:TMP = $env:PI_SCRATCH_DIR
$env:TMPDIR = $env:PI_SCRATCH_DIR
node --test --test-reporter=tap packages/ui/test/browser/manual-review/pending/conversation-full-process.test.mjs
```

如本机 Chrome 无法自动发现，先确认可执行文件实际存在，再设置 `CHROME_EXECUTABLE_PATH`；不猜路径或下载到系统临时目录。

7. 最终验证：

```powershell
pnpm typecheck
pnpm lint
pnpm architecture:check --changed
git diff --check
```

按 `docs/testing/react-hooks-lint.md` 给被根配置忽略的基础组件补做 Hooks 专项扫描。复核改动附近告警，不机械把整个对象加入依赖。格式化仅覆盖任务相关文件。

## Pitfalls

- 只改轨迹面板统计，用户仍在主聊天查看，自然看不到变化。
- DOM 中存在全文不代表用户可读；限高、mask、嵌套折叠都可能隐藏内容。
- 原始工具计数正确也不代表每条工具可见；Todo 可能在两处被过滤。
- 用完整模式把非受控 Reasoning 临时改成受控组件，会产生状态切换警告。保持原状态来源，以展示开关派生实际可见状态。
- 浏览器夹具未经类型或 schema 校验时，必填字段遗漏会伪装成产品崩溃。优先修夹具，不给业务代码加兜底。
- 基础组件浏览器验收不证明 Electron、真实手机远控、冷持久化或已安装应用已更新。

## Verification

- `conversation-full-process.test.mjs` 八个场景通过，准确耗时来自记录，缺失值显示未记录。
- 关闭常规思考/Todo 后，完整模式仍出现全部思考全文与工具原始顺序。
- `pnpm typecheck`、`pnpm lint`、架构和差异检查通过；已有告警单列。
- 覆盖矩阵写真实运行证据。未跑 Electron 或手机链路就保持 partial，不标 formal covered。
- 交付时明确源码修复与已安装应用更新之间的区别。
