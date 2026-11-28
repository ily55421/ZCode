---
name: zcode-windows-local-install
description: 用户授权在本机 Windows 构建并替换安装 ZCode 客户端时，保持产品身份，验证原生资源，生成安装器并核验真实安装结果。
tags: ["自习"]
---

# Windows 本地构建和覆盖安装

## When to Use

- 用户明确要求构建并替换当前 Windows ZCode 安装。
- UI 修复已验证，需要确认已安装程序确实包含新代码。

不用于发布、上传、签名服务配置、删除用户数据或切换生产/测试身份。这些操作不能从本机覆盖安装请求中推断授权。

## Procedure

1. 从仓库根核对现有改动和当前安装进程：

```powershell
git status --short
node scripts/check-workspace-freshness.mjs --no-fetch
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'zcodex.exe' } | Select-Object ProcessId,ParentProcessId,ExecutablePath
Get-Command pnpm -All
```

核对当前 app.asar 的 productName；正式 `zcodex` 与 `zcodex Preview` 身份不同，不用已有 Preview 测试安装包覆盖正式版。读取元数据不等于修改安装。

2. 所有构建临时文件和下载缓存放项目 Temp 或 PI scratch。正式身份使用 `ZCODE_ENV=production`、`ZCODE_PREVIEW_IDENTITY=0`。当前正式打包入口：

```powershell
$env:TEMP = $env:PI_SCRATCH_DIR
$env:TMP = $env:PI_SCRATCH_DIR
$env:TMPDIR = $env:PI_SCRATCH_DIR
$env:ELECTRON_BUILDER_CACHE = Join-Path (Get-Location) 'Temp\cache\electron-builder'
$env:ELECTRON_CACHE = Join-Path (Get-Location) 'Temp\cache\electron'
$env:ZCODE_DESKTOP_DIST_DIR = Join-Path (Get-Location) 'Temp\out\windows-full-process-install'
$env:ZCODE_ENV = 'production'
$env:ZCODE_PREVIEW_IDENTITY = '0'
pnpm bundle:desktop -- --os win --arch x64
```

不自动切换身份；以上生产身份只用于已经确认是正式安装的目标。

3. `pnpm.cmd` 缺失而 `pnpm.exe` 存在时，按 Get-Command 的实际路径在 scratch 创建转发 cmd，只给构建子进程加 PATH，先验证 `pnpm.cmd --version`。不安装第二套全局 pnpm。CMake 报 `CMake Error at CMakeLists.txt:2 (project): Generator Visual Studio 17 2022 could not find any instance of Visual Studio.` 时，用 `vswhere -all -products * -format json` 与 `cmake --help` 确认本机实际工具链；`scripts/build-windows-runtime-host.mjs` 的 win32 分支只传 `-G/-A` 并读 `process.env.CMAKE_GENERATOR`，因此本机只有 VS 2026 时设 `CMAKE_GENERATOR='Visual Studio 18 2026'` 即可单独跑通（约 5 秒），不必为此重跑整个 agent bundle。

4. UI 改动不要求重编未改动的原生资源。Agent 重新编译并 stage 完成后，先运行正式资源校验：

```powershell
node packages/desktop/scripts/ensure-local-runtime-assets.mjs
node packages/desktop/scripts/build-windows-preinstalled-entry-shim.mjs --check --arch x64
```

`isRuntimeHostReady` 检查源码摘要、PE 架构、host 与 installer helper 的哈希。只有这些校验通过且 Agent 资源齐备，才可复用原生资源并执行：

```powershell
pnpm --filter @zcode/desktop build:no-runtime-assets
pnpm bundle:desktop -- --os win --arch x64 --skip-prepare --skip-build
```

保留官方打包后的运行时闭包验证与体积检查。不能只因 exe 已存在就跳过准备。若上一轮完整打包的 `prepare:runtime-assets` 与 desktop build 均已成功、仅 electron-builder 阶段失败，且两项正式资源校验都通过，可把 `ZCODE_DESKTOP_DIST_DIR` 指向一个新目录后只重跑 `pnpm bundle:desktop -- --os win --arch x64 --skip-prepare --skip-build`；不要为规避失败阶段重复约 100 秒的 agent bundle 编译。

`prepare:runtime-assets` 后期原生步骤失败时同样不必从头重跑。实例：`prepare:agent-bundle` 已 stage 完成（约 129 秒），随后 `prepare:windows-runtime-host` 因默认生成器不可用而失败。此时先单独修好失败步骤（设 `CMAKE_GENERATOR` 后 `node scripts/build-windows-runtime-host.mjs`，约 5 秒），再依次执行 `node packages/desktop/scripts/ensure-local-runtime-assets.mjs` 与 `node packages/desktop/scripts/build-windows-preinstalled-entry-shim.mjs --check --arch x64`，然后 `pnpm --filter @zcode/desktop build:no-runtime-assets` 与 `pnpm bundle:desktop -- --os win --arch x64 --skip-prepare --skip-build`。保留同一 `ZCODE_DESKTOP_DIST_DIR` 即可续写产物，官方闭包与体积校验仍在 bundle.mjs 末尾执行。

5. 安装前检查新 app.asar 的 productName、构建时间及任务相关修复标记。Windows asar 嵌套路径使用 `listPackage` 返回的路径分隔符并移除开头分隔符。用本次生成的 NSIS 安装器执行 `/S /currentuser /LOG=<scratch 日志> /D=<已确认安装目录>`；`/D` 放最后。安装器负责精确关闭旧进程与清理程序文件，不删除用户会话和配置。

6. 检查安装器退出码 0、日志 `install-completed`，比较安装后 `resources/app.asar` 与本次 `win-unpacked/resources/app.asar` 的 SHA-256。版本号相同不代表构建相同，必须同时检查时间与代码标记。

7. 需要界面验收时临时启用 loopback CDP，只切换已有任务，不发送模型消息。启动恢复为空草稿时，没有过程按钮不代表修复失败，应先打开已有会话。工具调用为 0 时如实记录。验收后关闭调试实例，再以普通模式启动；用独立查询确认窗口可见、Responding 为 true、调试端口关闭。

## Pitfalls

- 只修改源码或生成安装包，没有覆盖安装，用户看到的仍是旧程序。
- **`Get-CimInstance Win32_Process` 可能不返回 `ExecutablePath`。** 权限、WMI 仓库或非管理员上下文都会让该列为空，仅看到进程名无法判断它来自 `Programs\zcodex` 还是 `Programs\ZCode`。改用 `Get-Process -Name zcodex | Select-Object Id,ProcessName,Path,MainWindowTitle,Responding,StartTime` 获取真实可执行路径，并对照 `$env:LOCALAPPDATA\Programs\zcodex`、`$env:LOCALAPPDATA\Programs\ZCode` 等候选目录及 app.asar 的 productName；不要凭进程名或窗口标题下结论。
- **electron-builder 可能以 `EBUSY: resource busy or locked, unlink '...\win-unpacked\resources\app.asar'` 失败。** 该文件被本机扫描/索引类句柄占用，`Remove-Item` 连整个 `win-unpacked` 都删不掉，且 `Win32_Process` 命令行里查不到占用者。不要在同一目录反复重试，直接把 `ZCODE_DESKTOP_DIST_DIR` 换成一个新目录（确认磁盘余量足够，D 盘约 84.7 GB 可用），旧目录保持原状并在交付时明确写为未清理。
- **压缩后的 agent bundle 搜不到新常量，不等于修复没进包。** `resources/glm/zcode.cjs` 经过 minify，`UTF16_BOUNDARY_LOOKAHEAD`、`maxCandidateChars` 这类标识符会被改名（如常量变 `e3a=1`）。先核对 `apps/zcode-cli/packages/core/dist/...` 的 LastWriteTime 属于本次构建，再在 bundle 内按函数结构核对（例如 `let o=Math.floor(t)+e3a` 之后接 `Array.from(i)`）。asar 内也不会出现 `result-content-projection.js` 这类源文件名，因为 core 已打成 bundle；不要据此宣称产物是旧的。
- **在 scratch 里跑 asar 校验脚本会报 `ERR_MODULE_NOT_FOUND: Cannot find package '@electron/asar'`。** ESM 按脚本自身位置解析依赖；改为绝对路径导入 `file:///<repo>/node_modules/@electron/asar/lib/asar.js`，并用 `asarModule.default ?? asarModule` 解构 `listPackage`/`extractFile`。
- 默认打包环境可能生成 Preview，必须与现有身份核对。
- 不同安装目录等于不同产品身份。`C:\Users\<user>\AppData\Local\Programs\zcodex`（productName `zcodex`，用户数据目录 `~/.zcodex/.zcode`）与 `Programs\ZCode`（productName `ZCode`，用户数据目录 `~/.zcode`）是两个独立安装。覆盖安装后若仍在运行旧目录的 `ZCode.exe`，用户看到的仍是旧代码；验收必须核对目标安装目录下的 `zcodex.exe`、其 `resources/app.asar` SHA-256 与 `resources/glm/zcode.cjs` 修复标记，而不是凭进程名或窗口标题下结论。
- Start-Process 返回 PID 不能证明应用持续运行。需要用户继续使用的应用通过 bash 的 runInBackground 启动，并在后台作业内写 `$p = Start-Process -FilePath <exe> -PassThru; $p.WaitForExit()`；仅 `& <exe>` 或未挂起的 Start-Process 会在约 488ms 内退出，后续查询会看到进程消失。验收必须独立确认 `MainWindowTitle`、`Responding=True`、无调试端口监听，并确认日志时间仍在推进。
- 调试连接断开不能直接当作应用崩溃，保留真实退出码和日志，最后用普通模式验证。
- **产物是否包含新功能不能只看版本号与打包退出码。** 用 `@electron/asar` 的 `asar.listPackage` / `extractFile` 做标记核对：Renderer 侧搜稳定 `data-*` 钩子（实例 `data-app-usage-details-level`、`data-app-usage-day`、`data-app-usage-range`、`data-app-usage-legend`），agent bundle 侧搜协议与 SQL 字符串（实例 `v4/usage/details`、`app_usage_project_key`、`invalid_app_usage_cursor`、`order by key asc limit ?`）。Vite chunk 名每次构建都变（实例标记落在 `out/renderer/assets/styles-oVzkxjL1.js` 与 `AppUsageDailyModelTrendChart-TJsLt1ei.js`），只能断言标记存在，不能假定文件名。`listPackage` 在 Windows 返回反斜杠路径，`extractFile` 前先去掉开头分隔符。
- **`latest.yml` 的哈希是 base64 SHA-512，不是十六进制。** 用 `crypto.createHash('sha512').update(fs.readFileSync(installer)).digest('base64')` 与 `yaml.parse` 后 `files[].sha512`（`url` 需 `decodeURIComponent`）比对，并核对 `manifest.version` 与 app.asar `package.json` 的 `version`。
- **打包期间源码可能被并行改动。** 打包前对任务相关源文件记录 SHA-256，打包后复核；不一致就重新核对产物，不能把旧标记当作新代码已入包。
- **PE 架构核对用同一套偏移。** `MZ` 在 0，PE 头偏移在 `0x3c`（`readUInt32LE`），`PE\0\0` 在偏移处，机器类型 `readUInt16LE(peOffset + 4)`，x64 为 `0x8664`、arm64 为 `0xaa64`。
- 不把 scratch 中的一次性校验脚本当成仓库长期命令。

## Verification

- 官方打包退出 0，`bundle:verify-runtime-dependencies` 与 `bundle:audit-bundle-size` 均通过（实例：`Size: 193.6 MiB` / `Limit: 500 MiB`）。
- 仅打包未安装时：安装器文件与 `.blockmap`、`latest.yml` 存在，`win-unpacked/resources/app.asar` 的 SHA-256 与 mtime 已记录，产物内确认包含本轮修复标记，并在交付中明确未执行覆盖安装。
- 安装器退出 0，日志完成，安装后 app.asar 哈希与新构建一致。
- 已安装代码包含本次修复标记；实际历史会话出现耗时与完整过程入口，能展开已记录思考。
- 仅打包未安装时：`latest.yml` 的 `files[].sha512`（base64）与安装器实际 SHA-512 一致，app.asar `package.json` 的 productName/version 与目标身份一致，Renderer 与 agent bundle 中均检索到本次功能标记，且打包前后任务源码 SHA-256 未变化。
- 普通模式窗口在独立后续查询仍可见并正常响应，临时调试端口关闭。
- 最终报告安装位置、实际验收及尚存阻断；不把组件夹具测试冒充真实客户端测试。
