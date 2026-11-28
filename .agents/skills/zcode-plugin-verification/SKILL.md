---
name: zcode-plugin-verification
description: Verify ZCode plugin changes with plugin validate, marketplace consistency, and targeted root gates while recording pre-existing blockers.
tags: ["自习"]
---

# ZCode Plugin Verification Gate

Standard pre-handoff checklist for changes touching local plugins under `plugins/`, plugin manifests (`.zcode-plugin/plugin.json`), marketplace registration (`plugins/marketplace.json`), or extension host E2E fixtures: run plugin-specific validation, keep marketplace metadata in sync with the manifest, and use targeted root gates when repo-wide checks are blocked by pre-existing baseline debt.

What it does NOT do: it does not run the full Electron replay (that can be blocked by unrelated CLI build errors), it does not fix pre-existing `max-lines` or format debt in baseline directories, and it does not replace the desktop E2E typecheck gate.

## When to Use

Trigger phrases:
- "新增或修改 plugins/ 下的插件"
- "更新 .zcode-plugin/plugin.json 或 marketplace.json"
- "插件 build/validate 失败"
- "扩展插槽 E2E fixture 改动"
- "Desktop E2E 在 onPrepare 构建 @zcode/adapters 时失败"
- "根 pnpm lint 报 .tmp-native-diagnosis/baseline max-lines"

Don't use when:
- The change is confined to `packages/ui` sources with no plugin manifest or marketplace impact (use `zcode-change-verification-gate` instead).
- You are only reading plugin source without building or registering it.
- The task is an unreviewed plugin experiment that will not land.

## Procedure

1. Scope the diff first: `git status --short; git diff --stat`.
2. Validate the plugin package: `pnpm --dir plugins/<plugin-name> validate` — passing output contains `"action":"validated"`.
3. Confirm the manifest exists at `plugins/<plugin-name>/.zcode-plugin/plugin.json` and includes the `extension` block with `main`, `engines`, `grants`, and `slots`.
4. Confirm marketplace registration in `plugins/marketplace.json` matches the manifest: the entry needs `name`, `source`, `version`, `description`, `displayName`, `displayName_i18n`, `description_i18n`, `category`, `keywords`, `componentTypes`, and `extensionSummary` (with `engines` and `grants`). The built output `plugins/<plugin-name>/dist/extension.js` must exist.
5. Run root `pnpm typecheck` — passing is exit code 0. The `Unsupported engine` line for `zcode-cli` is benign environment noise.
6. If a desktop E2E spec or fixture changed: `pnpm --filter @zcode/desktop typecheck:e2e` — passing is exit code 0.
7. Format touched files only with `pnpm exec oxfmt <files>`, then verify with `pnpm exec oxfmt --check <files>` — passing prints `All matched files use the correct format.`
8. Targeted lint on touched files only: `pnpm exec oxlint <files>` — passing prints `Found 0 warnings and 0 errors.`
9. Architecture gate: `pnpm architecture:check --changed` — passing output contains `violations: 0`, `baseline: 0`, `new: 0`.
10. Whitespace gate: `git diff --check` — passing is exit 0. `LF will be replaced by CRLF` warnings on Windows are expected.
11. If the full Electron replay was not run, state that explicitly in the handoff instead of implying it passed.

## Pitfalls

- **`pnpm lint` can be blocked by unrelated baseline debt.** Root lint may fail on 3 pre-existing `max-lines` errors in `.tmp-native-diagnosis/baseline` before reaching your files. Do not "fix" baseline files; record the blocker and scope your lint claim to the targeted `oxlint` pass.
- **`pnpm fmt:check` is noisy repo-wide.** It lists thousands of pre-existing format problems. Use targeted `oxfmt --check` on your touched file list instead and do not reformat unrelated files.
- **Desktop E2E can fail in `onPrepare` before your spec runs.** An unrelated CLI build error in `apps/zcode-cli/packages/adapters/src/model/tool-search.ts:40` (e.g. `protocol` field type mismatch, TS2353/TS2339) can break the E2E runner before your assertions execute. Record the build failure verbatim and do not claim the spec passed.
- **PI-Desktop `PluginCheck` expects `manifest.json`.** The ZCode plugin layout uses `.zcode-plugin/plugin.json`; ignore the tool warning and verify with the plugin's own `build`/`validate` script.
- **Marketplace drift.** A manifest update without a matching `plugins/marketplace.json` entry (or vice versa) leaves the plugin unregistered; diff both files before handoff.
- **Silent E2E skip.** Claiming E2E coverage when only `typecheck:e2e` ran is misleading; the real replay needs a working renderer build and local Electron environment.

## Verification

All of the following must hold:
- `pnpm --dir plugins/<plugin-name> validate` exits 0 and prints `"action":"validated"`.
- `pnpm typecheck` exits 0.
- When E2E specs/fixtures changed: `pnpm --filter @zcode/desktop typecheck:e2e` exits 0.
- `pnpm exec oxfmt --check <touched files>` prints `All matched files use the correct format.`
- `pnpm exec oxlint <touched files>` prints `Found 0 warnings and 0 errors.`
- `pnpm architecture:check --changed` reports `violations: 0` and `new: 0`.
- `git diff --check` exits 0 (LF/CRLF warnings acceptable).
- Marketplace entry in `plugins/marketplace.json` matches `.zcode-plugin/plugin.json` metadata.
