---
name: zcode-change-verification-gate
description: Run the ZCode monorepo verification gate and sync i18n/docs/e2e after UI or locale changes.
tags: ["自习"]
---

# ZCode Change Verification Gate

Standard pre-handoff checklist for changes touching `packages/ui` sources, i18n locale files, docs, or desktop E2E specs: run the repo gate commands in the right order, keep all five locales in sync, and assert new UI through stable `data-*` hooks.

What it does NOT do: it does not replace the full Electron E2E replay (that needs an isolated environment and 240s-class timeouts), and it does not decide product behavior or fix pre-existing repo warnings outside your diff.

## When to Use

Trigger phrases:
- "改完 packages/ui 代码，跑一下门禁"
- "新增 UI 文案 / i18n key"
- "改模型轨迹查看器 / CallMetadata / CallCard"
- "提交前检查 typecheck / lint / fmt"
- "加了 E2E 断言，验证一下"
- "确认没有引入新的架构违规"

Don't use when:
- The change is confined to `apps/zcode-cli` scripts with no UI, locale, docs, or E2E surface.
- The edit is an unreviewed experiment that will not land.
- You are only reading code (use read/grep instead).

## Procedure

1. Scope the diff first: `git status --short; git diff --stat`.
2. If any UI string was added or renamed, update ALL FIVE locale files under `packages/ui/src/i18n/locales/`: `zh-CN.ts`, `en-US.ts`, `ja-JP.ts`, `ko-KR.ts`, `ru-RU.ts`. Verify with a grep over the key prefix, e.g. `rg -n "modelTrajectory\.stat\." packages/ui/src/i18n/locales/*.ts` — 6 keys × 5 locales = 30 matches.
3. Fix compile errors before formatting. A `TS1128: Declaration or statement expected` pointing at a stray `}` usually means a duplicated closing brace from an edit — read the file tail and compare against `lineCount` in the Read result.
4. After re-adding an import, re-run typecheck: `TS2304: Cannot find name 'X'` often means a sibling import was reordered or dropped in the same hunk.
5. Format touched files with `pnpm exec oxfmt <files>` (write mode), then verify with `pnpm exec oxfmt --check <files>`.
6. Targeted lint on touched files only: `pnpm exec oxlint <files>` — passing output is `Found 0 warnings and 0 errors.`
7. Root typecheck: `pnpm typecheck` — passing is exit code 0. The line `apps/zcode-cli | WARN Unsupported engine: wanted: {"node":"24.14.0"} (current: {"node":"v24.22.1"...})` is benign environment noise, not a failure.
8. Full lint: `pnpm lint` (runs `oxlint && node scripts/architecture/session-control-boundary.mjs && node scripts/check-document-libreoffice.mjs && node scripts/check-document-python.mjs`). The bar is EXIT CODE 0; the `eslint-plugin-react-hooks(exhaustive-deps)` and `eslint(no-control-regex)` warnings in untouched files are pre-existing repo debt — do not "fix" files outside your diff.
9. Architecture gate: `pnpm architecture:check --changed` — passing output contains `violations: 0`, `baseline: 0`, `new: 0`.
10. Whitespace gate: `git diff --check` — passing is exit 0. On Windows, `warning: ... LF will be replaced by CRLF the next time Git touches it` lines are expected and are NOT whitespace errors.
11. If a desktop E2E spec changed: `pnpm --filter @zcode/desktop typecheck:e2e` (this also builds `@zcode/e2e-report`). Add assertions against stable hooks, e.g. `[data-trajectory-call-stat-row=""]` with children `[data-trajectory-call-stat]` exposing `dataset.trajectoryCallStat`, plus localized text such as `"工具调用 1"` and `"模型交互 1"`.
12. If the full Electron replay was not run, state that explicitly in the handoff instead of implying it passed.

## Pitfalls

- **`pnpm lint` noise is not failure.** It exits 0 while printing dozens of pre-existing `exhaustive-deps` warnings. Only treat a NON-ZERO exit, or a warning in a file you touched, as a real problem.
- **`oxfmt --check` fails broadly after hand edits.** Docs, locale files, and sources will all be flagged; run `oxfmt` in write mode on the touched file list rather than hand-formatting.
- **Stray brace at end of file.** `TS1128` at the last line with a duplicated `}` is a leftover closing brace, not a missing one — delete the extra line.
- **Import restore is incomplete.** Fixing one `TS2304` can expose the next; re-read the import hunk and confirm every original named import survived reordering.
- **Locale grep count mismatch.** Fewer than expected matches means a locale was skipped; the grep step is the cheapest guard.
- **CRLF warnings.** `git diff --check` stderr full of `LF will be replaced by CRLF` still exits 0 — check the exit code, not stderr.
- **Architecture gate can fail on unrelated files in the same workspace.** `pnpm architecture:check --changed` compares against `merge-base upstream origin/main` and reports the whole diff closure; a file you did not touch (e.g. `packages/services/src/extensions/windowHostExtensions.ts: 文件 827 行，超过上限 800 行`) still fails the gate. Record it as a repo-wide blocker, do not refactor unrelated files, and scope your pass claim to touched files.
- **Desktop E2E can fail in onPrepare before your spec runs.** An unrelated change can break the renderer build with `[MISSING_EXPORT] Error: "RequestCompactionPolicySchema" is not exported by "../shared/src/zcode-protocol-v4/index.ts".`; the runner exits 1 during `pnpm --filter @zcode/desktop build:no-runtime-assets` and your E2E assertions never execute. Record the build failure verbatim and do not claim the spec passed.
- **Silent E2E skip.** Claiming E2E coverage when only `typecheck:e2e` ran is misleading; the real replay needs a local Electron/E2E environment.

## Verification

All of the following must hold:
- `pnpm typecheck` exits 0.
- `pnpm exec oxlint <touched files>` prints `Found 0 warnings and 0 errors.`
- `pnpm exec oxfmt --check <touched files>` prints `All matched files use the correct format.`
- `pnpm architecture:check --changed` reports `violations: 0` and `new: 0`, OR the only violations are in files outside your touched set and are explicitly recorded as repo-wide blockers.
- `git diff --check` exits 0 (LF/CRLF warnings acceptable).
- When E2E specs changed: `pnpm --filter @zcode/desktop typecheck:e2e` exits 0.
