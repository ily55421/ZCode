---
name: zcode-cli-verification-gate
description: Verify apps/zcode-cli package changes with root gates and direct package typecheck when CLI aggregate commands hit pre-existing blockers.
tags: ["自习"]
---

# ZCode CLI Verification Gate

Standard pre-handoff checklist for changes touching `apps/zcode-cli` packages (`contracts`, `core`), CLI agent specs, or tool runtime behavior: run root gate commands, use direct package typecheck when the CLI aggregate entry is blocked by missing `turbo`, and confirm formatting through the CLI-wide scan rather than per-file `oxfmt` arguments.

What it does NOT do: it does not fix pre-existing repo-wide format debt, it does not make `node scripts/check-workspace-freshness.mjs` succeed over a broken network, and it does not estimate stage durations for timing logs without actual Stopwatch evidence.

## When to Use

Trigger phrases:
- "改完 apps/zcode-cli 的 contracts/core 代码，跑一下门禁"
- "CLI package typecheck 失败：找不到 turbo"
- "oxfmt 报 Expected at least one target file"
- "根 pnpm fmt:check 报几千个格式问题"
- "CLI format:check 被 dynamic-workflow graph fixture 挡住"
- "工具执行 telemetry / scheduler / result-serialization 改完要验证"

Don't use when:
- The change is confined to `packages/ui` sources or desktop E2E (use `zcode-change-verification-gate` instead).
- You are only reading code or running an unreviewed experiment.
- The task is a pure refactor with no runtime behavior, schema, or CLI spec impact.

## Procedure

1. Scope the diff first: `git status --short; git diff --stat`.
2. Run root gates in order:
   - `pnpm typecheck` — passing is exit code 0. The `Unsupported engine` line for `zcode-cli` is benign environment noise.
   - `pnpm lint` — passing is exit code 0. Pre-existing `exhaustive-deps` warnings in untouched files are repo debt; only treat a non-zero exit or a warning in your diff as failure.
   - `pnpm architecture:check --changed` — passing output contains `violations: 0`, `baseline: 0`, `new: 0`.
   - `git diff --check` — passing is exit 0. `LF will be replaced by CRLF` warnings on Windows are expected and are NOT whitespace errors.
3. Run CLI-specific lint: `pnpm --dir apps/zcode-cli lint` — passing is exit 0.
4. If the CLI aggregate typecheck is blocked, use direct package typecheck instead:
   - `pnpm --filter @zcode/contracts build` (refresh workspace declarations first).
   - `pnpm --filter @zcode/contracts typecheck`
   - `pnpm --filter @zcode/core typecheck`
   Do not claim the aggregate `pnpm --dir apps/zcode-cli typecheck` passed when it failed with `找不到 turbo`; record the failure and the direct fallback honestly.
   Before running core tests after any `contracts` source change, run `pnpm --filter @zcode/contracts build` first: `@zcode/core` imports `@zcode/contracts` through its built `dist` entry (`main: ./dist/index.js`), so a stale build produces misleading failures such as `Test timed out in 5000ms`.
5. For formatting, do NOT pass individual files to `pnpm exec oxfmt` or `pnpm fmt:check <file>` on Windows PowerShell; the pnpm script wrapper rejects them with `Expected at least one target file`. Instead:
   - Run the CLI-wide scan: `pnpm --dir apps/zcode-cli format:check` and redirect to scratch if needed.
   - Grep the output for each touched file path; if a touched file is absent from the `formatting differences` list, it was covered and is not the blocker.
   - If the scan aborts before reaching your files (e.g. `await is only allowed within async functions` in `packages/dynamic-workflow/tests/graphs/*.ts` fixtures), verify touched files with a scratch copy instead: copy each file into a scratch dir, record SHA-256, run `& .\node_modules\.bin\oxfmt.CMD <scratch-dir>`, re-hash, and compare. `stable=True` means format-clean. For `.md` files, compare via `git --no-pager diff --no-index -- <orig> <copy>` because CRLF/LF normalization can flip the hash while content is identical.
   - Do NOT run root `pnpm fmt:check` to "fix" formatting; it reports thousands of pre-existing problems (e.g. `9672` files) and fails broadly. Leave unrelated files alone.
6. If `node scripts/check-workspace-freshness.mjs` fails on `git fetch origin --prune` with `TLS handshake failure`, record it as not completed. Do not describe it as a pass and do not treat it as a local code error. Use `--no-fetch` only to verify local saved refs, and say so.
7. For timing or execution logs, record only actual Stopwatch / UTC wall-clock evidence. Compute total window from a recorded start and end timestamp (e.g. `Get-Date -AsUTC -Format o`); mark sub-phases `未独立计时` when no independent stopwatch was used. Never estimate stage durations from progress.
8. If a spec or design doc changed, update its status line to reflect the real delivered state (e.g. "首轮优化已完成" only if code landed), and keep claims about unmeasured product metrics (p50/p95, success rate) as `未测`.

不改动。 is a wrapper limitation, not a format pass.** `pnpm exec oxfmt <file>` exits 2 with `Expected at least one target file`. Falling back to the CLI-wide scan and confirming the file is not in the differences list is the only honest verification.
- **Root `pnpm fmt:check` noise is not failure, but it is also not a gate you can pass.** Thousands of pre-existing format problems mean you must not "fix" unrelated files. State the count and scope your formatting claim to touched files only.
- **CLI aggregate typecheck missing `turbo` is an environment blocker, not a code error.** Record it as blocked and use `contracts` build + direct `contracts`/`core` typecheck as the substitute evidence.
- **Workspace freshness TLS failure is a network issue, not a diff problem.** Keep the error text; do not label the check complete.
- **Estimated timing evidence is worse than no timing.** If a phase was not independently timed, write `未独立计时` rather than a plausible-looking number.
- **Do not confuse repo check wall-clock with product performance.** Code/test durations (e.g. `typecheck 25412 ms`) are verification evidence, not runtime p50/p95 baselines.

- **A 5000ms test timeout after a `contracts` edit is usually a stale build, not a real hang.** `@zcode/core` resolves `@zcode/contracts` via `dist/index.js`, so tests exercise the previously built declarations. Run `pnpm --filter @zcode/contracts build`, then re-run the core vitest command. Do not "fix" a product hang that is only a build artifact.
- **Do not confuse repo check wall-clock with product performance.** Code/test durations (e.g. `typecheck 25412 ms`) are verification evidence, not runtime p50/p95 baselines.

## Verification

All of the following must hold for a CLI change handoff:
- Root `pnpm typecheck` exits 0.
- Root `pnpm lint` exits 0.
- `pnpm --dir apps/zcode-cli lint` exits 0.
- `pnpm architecture:check --changed` reports `violations: 0` and `new: 0`.
- `git diff --check` exits 0 (LF/CRLF warnings acceptable).
- When CLI aggregate `typecheck` is blocked by missing `turbo`: `pnpm --filter @zcode/contracts build`, `@zcode/contracts typecheck`, and `@zcode/core typecheck` all exit 0, and the blocker is recorded explicitly.
- Touched source files are confirmed absent from the CLI `format:check` differences output; unrelated pre-existing format debt is not modified.
- Any timing log records only actual UTC start/end and Stopwatch command durations; untimed phases are marked `未独立计时`.
- For performance work: pre-change baseline JSON and source SHA-256 are preserved, before/after samples use identical inputs, budgets, warmup and sample counts, and result SHA-256/byte counts/truncation state match; product-level metrics are marked `未测`.
    
