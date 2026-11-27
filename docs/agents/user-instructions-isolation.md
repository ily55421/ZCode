# 用户级 Agent 指令路径隔离

用户级 `AGENTS.md` 必须在设置编辑、Claude 指令导入与 CLI context 读取之间使用相同路径，避免 zcodex 与官方 ZCode 共存时读写官方个性化指令。

## 路径合同

- `ZCODE_HOME` 去除首尾空白后非空时，唯一用户级指令文件为 `{ZCODE_HOME}/AGENTS.md`。它本身已经是 `.zcode` 工具根目录，不能重复追加 `.zcode`。
- 未配置或仅有空白时保留官方默认行为：依次取非空 `HOME`、`USERPROFILE`、Node `homedir()`，再拼接 `.zcode/AGENTS.md`。
- 已配置的文件不存在时，视为没有用户级指令；不得回读官方默认文件。
- Desktop Main 负责装配目录环境；现有 `desktopRuntimeEnv.ts` 已向 Host 显式下发 `ZCODE_HOME = {dataBaseDir}/.zcode`，Agent 继承该环境。服务路径函数与 CLI adapter 消费同一环境合同，不另行依据产品名或 `ZCODE_DESKTOP_HOME_DIR` 推导。
- 设置服务与 Claude 导入目标均复用 `getAgentUserInstructionsFilePath()`；CLI context adapter 独立消费相同合同，避免引入 CLI 对 App 服务实现的依赖。
- Claude 导入源仍从真实用户目录读取 `.claude/CLAUDE.md`；工作区指令查找、优先文件列表、读取诊断与用户级/工作区内容合并规则保持既有语义。

## 验收场景

1. 真实 home 和隔离 `ZCODE_HOME` 各有内容不同的 `AGENTS.md` 时，设置目标、导入目标与 CLI 的用户级来源均定位隔离文件；CLI 合并隔离指令与工作区指令。
2. 隔离文件删除后，不读取真实 home 中的官方指令；工作区指令仍有效。
3. 未设置 `ZCODE_HOME` 时，保留 `HOME` 与 Windows `USERPROFILE` 默认路径；空白 `ZCODE_HOME` 等同未配置。
4. 非 `AGENTS.md` 的自定义优先文件列表不启用用户级默认指令。

回归入口：`apps/zcode-cli/packages/adapters/tests/fs-context.test.ts` 的用户指令场景；服务解析与导入路径通过可重复运行时检查验证，不新增 App 业务单测。
