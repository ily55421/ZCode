# zcodex 独立桌面发行版

## 目标与范围

本分支桌面应用命名为小写 `zcodex`，可与官方 ZCode 并排安装、同时运行。当前交付目标为 Windows x64 NSIS 安装包。保留现有 `@zcode/*` workspace 包名、IPC/Agent 协议和工作区 `.zcode` 配置格式，不做全仓库文本替换。

本规格覆盖本分支的桌面身份与隔离规则；上游 Preview 文档中共享业务数据和 `zcode://` 的规则不适用于本发行版。

## 产品规则

| 项目                  | 本分支规则                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 正式应用              | `zcodex`，appId / Windows AUMID 为 `dev.zcodex.app`                                                                        |
| Preview 应用          | `zcodex Preview`，appId 为 `dev.zcodex.app.preview`                                                                        |
| 可执行文件            | 正式版 `zcodex.exe`，Preview 使用自己的产品名；Linux 对应 `zcodex` / `zcodex-preview`                                      |
| 安装与卸载            | 复用 electron-builder 由独立 appId 生成的 NSIS GUID；安装目录、快捷方式、卸载记录不得覆盖官方 ZCode                        |
| Electron 数据与实例锁 | `appData/zcodex` 或 `appData/zcodex Preview`，session 位于各自目录内；开发态使用 `zcodex Dev`                              |
| 默认业务根            | `<home>/.zcodex` 作为既有 dataBaseDir；业务文件继续按兼容格式位于 `<home>/.zcodex/.zcode/v2`，Agent 存储位于该独立数据根内 |
| 自定义数据目录        | 只读取本发行版默认根内的设置；保留现有显式目录覆盖，不读取或自动迁移官方 `~/.zcode/v2/setting.json`                        |
| 系统协议              | 只注册 `zcodex://`，不注册或删除官方 `zcode://`；显式传给应用的旧链接可继续兼容解析                                        |
| 账号与登录            | 本桌面发行版编译时关闭官方账号能力；空凭据、无模型、失效账号标记均不得阻断进入工作区，不恢复、轮询或兑换官方 OAuth 会话    |
| 更新                  | 本发行版禁用官方自动更新及强制更新，避免被官方安装包替换；后续更新由重新打包安装提供                                       |
| 官方数据              | 不自动复制、迁移或删除官方目录，不变更官方安装记录                                                                         |

## 免登录与模型配置

- `ZCODE_OFFICIAL_ACCOUNT_ENABLED` 是共享层只读构建能力；未注入时保留上游行为，桌面 Main、Host、renderer 均注入 `false`，不由用户凭据或 UI 状态决定。
- Root 仍是启动与设置导航的所有者。免登录启动不伪造 `UserInfo`、JWT 或付费权益；完成本地配置加载后按既有流程恢复或创建工作区。
- 侧栏展示 `zcodex`，不显示官方登录、退出、套餐、奖励和手机云端配对入口。请求登录的本地 Provider 交互统一转到模型供应商设置。
- 模型供应商页只展示本地 Personal Provider 和 API Key 模板；官方 Start/Coding/Team Plan 不作为本发行版可选来源。第三方 API Key、MCP OAuth、SSH/Server 连接认证仍按各自协议执行。
- 本地任务、设置、凭据继续由既有 services/Host 管理，不新增会话存储。Web 构建、远程服务鉴权及上游付费接口不改变授权规则。

```text
桌面构建：官方账号能力=false
  → Root 结束账号恢复等待 → 读取本地配置 → 恢复/创建工作区
  → 本地连接请求 → 既有设置导航 → Personal Provider → 用户自己的 API
```

## 状态所有者与启动顺序

- 构建身份：`packages/desktop/scripts/desktop-product-identity.mjs` 是安装名、appId、Linux 包名及 Windows AUMID 的来源。
- 启动数据根：Desktop early bootstrap 在日志、崩溃捕获、Host 创建前通过既有 `setDataBaseDir()` 确定独立数据根。
- 持久化路径：继续由 services 路径接口推导；Host/Agent 使用 Main 下发的 `ZCODE_DATA_BASE_DIR` 和独立 CLI storage，不新增第二套任务状态。
- 协议注册：electron-builder 安装阶段和 Main 运行阶段均只声明 `zcodex`。

```text
构建产品身份 → 安装器 appId / 快捷方式 / 独立可执行文件
                  ↓
Desktop early bootstrap → 独立 dataBaseDir → services 路径
                  ↓                         ↓
Electron userData / 单实例锁              Host → Agent
```

## 验收

1. 身份解析工程测试覆盖 production / test / Preview，确认应用名、appId、Linux 包名和 AUMID 不与官方相同。
2. 执行 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`，如实记录已有失败。
3. 构建 Windows x64 NSIS，检查安装包名、未打包程序名、有效配置和 app.asar 元数据。
4. 使用隔离测试目录做启动 smoke，核查主进程能启动且不命中官方实例锁；无真实双安装验收时明确记录限制。
5. 官方安装/数据不得在构建或 smoke 中被写入；不为验收执行真实登录、支付或覆盖系统协议注册。
6. 免登录运行场景：空凭据且无 Provider 冷启动到工作区；侧栏没有官方登录菜单；模型设置可新增自定义 Provider、没有官方套餐项；触发登录请求仍留在本地模型配置；重启后保持免登录且未写官方账号凭据。
7. 使用过期重启标记与失效 JWT 广播验证不会回到登录页；以真实打包产物做隔离 smoke，验收证据与未覆盖限制记录在本规格中。

## Windows 原生构建

- 原生运行时、预装工具入口 shim 与本地搜索工具允许通过 `CMAKE_GENERATOR` 显式选择已安装的 Visual Studio 生成器；未设置或只有空白时继续使用 `Visual Studio 17 2022`。
- 仅更换生成器，不更改 x64/ARM64 目标参数、MSVC 安全编译选项、PE 架构和产物哈希校验。使用 Visual Studio 2026 时配置 `CMAKE_GENERATOR=Visual Studio 18 2026`，`CMAKE` 指向支持该生成器的 CMake。
- 工程回归覆盖默认生成器、显式 2026 覆盖、空白回退和架构参数；实际交付必须以本机工具链完成原生构建，不伪造产物清单。

### 本机 Windows x64 构建

在设置好项目或会话临时目录、`pnpm` 命令及 CMake 路径后，从仓库根执行：

```powershell
$env:ZCODE_ENV = 'production'
$env:ZCODE_PREVIEW_IDENTITY = '0'
$env:CMAKE_GENERATOR = 'Visual Studio 18 2026'
$env:ZCODE_DESKTOP_DIST_DIR = 'dist-zcodex'
pnpm --filter @zcode/desktop build
node packages/desktop/scripts/bundle.mjs --os win --arch x64 --skip-prepare --skip-build
```

必须在源码编译、Agent 资源准备和最终打包三阶段保持相同的产品环境；仅设置 `NODE_ENV=production` 不会选择正式产品身份。最终程序名应为 `zcodex.exe`，正式安装包不得带 `Preview` 或 `_TEST`。

## 2026-11-27 Windows x64 交付证据

- 安装包：`packages/desktop/dist-zcodex/zcodex-4.0.0-win-x64.exe`，202,961,903 字节（约 193.6 MiB），未签名；SHA256 为 `6b6d3ff1a9329e8269d4b9adfac7b938590153f0e3af80475851f8e886b71c3b`，同目录提供 `.sha256` 文件。
- 实际包内程序：`win-unpacked/zcodex.exe`；版本资源为 `zcodex 4.0.0`，app.asar 产品名为 `zcodex`、版本为 `4.0.0`。配置 appId 为 `dev.zcodex.app`，仅声明 `zcodex` 协议，Node Inspector 参数 fuse 保持关闭。
- 已完成 VS 2026 原生运行时和预装入口编译；搜索工具使用仓库固定版本归档。生产环境下重新生成 Desktop 和内置 Agent 资源，安装包通过依赖闭包、原生资源与体积审计。
- 最终全量 `pnpm typecheck`、`pnpm lint` 和 `pnpm architecture:check --changed` 通过；Lint 报告 535 条仓库告警、0 错误，本次相关 OAuth effect 的缺失服务依赖已修正。任务范围格式检查和 `git diff --check` 通过；未格式化已有的三个无关 OAuth 配置文件。
- 工程回归：Windows runtime host 4/4；Desktop 产品身份、搜索工具与入口 shim 合计 52/52。CLI 用户指令路径定向回归 4 项通过，另已执行服务设置保存、读取、Claude 导入及官方指令保持不变的运行时检查。
- 打包 smoke：`Temp/out/zcodex-packaged-smoke-1/report.json` 中 ZCX-01～04、ZCX-05 的运行路径和隔离检查全部通过；同目录保留 5 张截图、两次启动日志、验收脚本、构建和检查日志及 `metadata.json`。
- 完整重启后自定义 Provider 的本地地址和合成 API Key 保留，官方账号状态仍为空；过期标记已消费，登录请求仍转到模型设置。官方协议/菜单以及 `AGENTS.md`、设置和凭据文件的前后比对一致，测试期间本发行版注册项已还原。
- 验证边界：运行的是实际打包目录中的程序，没有执行系统级双安装、升级或卸载，也没有调用真实模型、真实 OAuth 或套餐服务。构建 Node 为 24.22.1，与 `mise.toml` 固定的 24.14.0 不同；包管理器为固定的 pnpm 10.33.2，本轮编译、检查及打包均成功。
