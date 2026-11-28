# 会话统计底栏插件规格

状态：代码实现、本地市场登记与插件构建完成；桌面 E2E 受工作区 CLI 构建错误阻塞（2026-11-28）

## 1. 目标

为 ZCode Desktop 增加一个可安装的 `session-statistics-footer` 扩展，在当前对话底部显示会话统计。宿主负责底栏的布局、主题、可访问性和响应式样式；扩展进程负责读取会话投影、聚合指标并通过 `conversation.footer` 插槽推送动态文字。

Web 与手机远控没有本机扩展门面，因此不显示此插槽。插件未安装、未授权或扩展进程停止时，不改变对话输入和会话运行；只显示既有扩展停止/未授权状态。

## 2. 指标口径

| 指标       | 事实来源                         | 口径                                                                                                    |
| ---------- | -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 轮次       | v4 `turnHeader` 行               | 每个产品轮次一轮；重试不增加轮次                                                                        |
| 步数       | v4 `turnHeader` 与 `toolCall` 行 | `turnHeader` 数量 + 唯一 `toolCallId` 数量；表示模型轮次和工具执行单元                                  |
| 工具调用   | v4 `toolCall` 行                 | 按唯一 `toolCallId` 计数，包含运行中、成功、失败、取消                                                  |
| 总 Token   | `sessions.getTokenUsage`         | 优先显示运行时的 `totalTokens`；同时可展开 input/output/reasoning/cache 分项；读取失败显示 `—`          |
| 总耗时     | v4 `turnHeader` 行               | 优先累加 `activeMs`；旧行回退到 `endedAt - startedAt`；运行中的当前轮次用本地时钟动态补齐               |
| 生成速度   | `models.onDidGenerate`           | 当前主轮流式阶段为估算值，完成阶段替换为准确值；没有当前请求时保留最近一次准确值                        |
| 缓存命中   | Token usage                      | `cacheReadTokens / (inputTokens + cacheReadTokens)`；分母为 0 时显示 `—`                                |
| 上下文占用 | `context.get`                    | `providerContextTokens`，否则 `estimatedTokens`；按 `used/contextWindow` 显示百分比，窗口未知时显示 `—` |

底栏主文字保持紧凑，示例：

```text
↻ 12  ·  ≡ 31  ·  18.4k tok  ·  42 tok/s  ·  7 tools  ·  1m 08s  ·  86% ctx
```

完整 input/output/cache 分项、有效执行时间说明和指标来源放进 tooltip。插件不得把字符数估算冒充会话总 Token。

## 3. 所有权与事件顺序

```text
v4 rows / token usage / context revision / generation facts
        │
        ▼
extension process: session-statistics-footer
  - 每个 sessionId 一份聚合状态
  - 仅在当前运行会话启用 1 秒本地 elapsed timer
  - 会话切换、断开、deactivate 时清理订阅和旧值
        │ ctx.slots.update(session scope)
        ▼
Window Host contribution snapshot/delta
        │
        ▼
Renderer extension-slots selector
        │
        ▼
ConversationTimeline 全宽 bottomDockFooter
```

唯一可接受的统计状态 owner 是扩展进程。Renderer 只保存现有静态表、贡献快照和扩展状态，不复制指标聚合。`sessions.getTokenUsage` 是一次性事实读取，不建立第二份 Token 累计。

桌面实时链路使用已有 continuous extension-host 通道；会话行 reset/rows/stale 仍以 v4 rows 协议的 revision 为准。历史会话或扩展重启时，先用 rows reset 重建轮次、步数、工具和耗时，再读取 Token usage/context；旧 generation 的异步结果不得写回新 session 状态。

## 4. 宿主契约

### 4.1 `conversation.footer` 插槽

- 顶层清单位置：`slots.conversation.footer`。
- target：`command`，点击沿用当前会话 scope；插件只提供数据，不提供 HTML/CSS/SVG。
- scope：`session`，草稿使用已有预热 sessionId。
- 每插件最多 1 项。
- 只有动态值含 `text` 且 `visible !== false` 时渲染。
- 宽窗口显示整行；窄窗口单行截断，tooltip 保留完整内容。
- 插槽内容位于 composer 主列之后、bottom dock 最底端，使用宿主主题变量和 `tabular-nums`。

### 4.2 `sessions.getTokenUsage`

- 输入：`{ sessionId }`。
- 输出：现有 `ZCodeTaskTokenUsageResult` 的只读字段。
- 权限：`sessions.read`。
- 协议：`sessions` 当前版本；使用当前 Window Host 已解析的 workspace identity 和 sessionId。
- 不返回正文、凭据、provider URL 或工具输入。
- 会话不可用、远程来源不支持或运行时读取失败时，扩展保留其它指标并将 Token 记为未知。

## 5. 生命周期与降级

- 当前会话改变：先清除旧 session scope 的动态值，再订阅新会话；旧异步结果按 sessionId/generation 丢弃。
- rows 为 `reset`：替换完整行表；为 `rows`：按 rowId upsert；为 `stale`：调用 `readRows` 重建，不能用旧缓存继续宣称准确。
- context 变更只触发重新读取，不轮询上下文。
- 生成阶段更新最多按已有 generation pump 的频率推送；结束后保留准确值。
- 扩展进程重启：宿主静态条目可存在，但动态值从空开始，插件重新激活后从快照恢复。
- 无 Token/context 数据：主文字显示 `—`，tooltip 写明“当前版本/来源不提供”。
- `readOnly`、历史会话和子会话仍可显示；只读状态不改变统计口径。

## 6. 验收场景

1. 安装并授予 `sessions.read` 后，已有会话底部出现一行统计；未授权时输入区和会话仍可用，底栏不显示动态值。
2. 运行一轮含工具调用的提示词：轮次、步数、工具数、耗时在运行中变化；生成结束后 TPS 从估算值替换为准确值。
3. Token usage/context revision 到达后，总 Token、cache 命中和上下文百分比刷新，不需要重新打开会话。
4. 切换两个会话：每个会话显示自己的值，旧会话延迟事件不能污染新会话。
5. 关闭并恢复历史会话：从 rows reset 和 usage 读取恢复相同的累计值；缺失旧字段时按降级规则显示。
6. 窄窗口、Zai Light/Zai Dark、zh-CN/en-US：底栏不撑破布局，tooltip 可读，颜色和数字对比度符合 `DESIGN.md`。
7. 扩展重启/停止：静态入口不破坏 composer；动态值清空或恢复，不出现旧值复活。
8. Web 与手机远控：不渲染 `conversation.footer`，不新增本地 Host 或本地 Agent。
