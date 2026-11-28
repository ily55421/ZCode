# ZCode Push-Ready Isolation

Use when unrelated in-flight changes, untracked diagnostic directories, or local scan output block pushing a finished commit. This does not fix product code, pre-existing repo debt, or unrelated branch work.

## Isolation Order

1. Confirm the ready commit and branch:
   - `git rev-parse --abbrev-ref HEAD`
   - `git rev-parse HEAD`
2. Inventory unrelated work before touching anything:
   - `git status --porcelain=v1`
   - `git stash list --format='%gd %s'`
3. If an untracked diagnostic/scan directory is the blocker, move it outside the repo before any stash/push attempt. Record the exact source and destination:
   - `Move-Item -LiteralPath D:\code\ai\ZCode\.tmp-native-diagnosis -Destination D:\code\ai\ZCode\Temp\tmp-native-diagnosis-preserved-<timestamp>`
4. Only if unrelated tracked modifications still block the push, use stash as a last resort:
   - `git stash push --include-untracked -m 'temporary-preserve-unrelated-before-push'`
   - Verify the entry exists with `git stash list --format='%gd %s'` and require the exact message.
5. Require a clean tree before pushing:
   - `git status --porcelain=v1` must print nothing.
6. Push:
   - `git push origin main`
7. Restore whatever was isolated:
   - `git stash pop` if a stash was created.
   - `Move-Item` the diagnostic directory back to its original path.
8. Record final exit/restore evidence in a state file or log: `pushExit`, `restoreExit`, `diagRestoreExit`, `startedAt`, `endedAt`.

## Verification

All of the following must hold:
- `git rev-parse HEAD` equals `git rev-parse origin/main`.
- `git diff --name-only --diff-filter=D` returns no paths.
- `git stash list --format='%gd %s'` is empty.
- The moved diagnostic directory exists again at its original path.

## Honest Gate Claims

A successful pre-push may still report skipped engineering tests. Do not upgrade that to “engineering tests passed”. If output says `[engineering:affected] Vitest 官方选择了整个工程套件（182 个规格），已跳过工程测试（未执行测试），不因此阻止 Push`, report it verbatim as skipped by selector, not as executed evidence.

Successful push evidence can be recorded with the real push line, e.g. `4b57b542..1c7445d0  main -> main`, plus architecture output containing `violations: 0`, `baseline: 0`, `new: 0`.
