# request-compaction-policy

Workspace-scoped policy admission for native request-count compaction. The controller validates owner identity, activation epoch and monotonic revision before applying one policy to all active runtimes in the matching logical workspace.

- `set` is synchronous and idempotent for identical revision/payload. Null retires the current epoch. Old epochs and lower revisions cannot resurrect a cleared policy. New epochs replace prior epochs.
- `registerRuntime` is called at the central session materialization boundary, after recovery but before session use. It applies the latest accepted policy, including null when no owner is active.
- `status` is existing-only. Core runtime owns counts, matching, compaction and recovery; this module keeps no request counter and performs no polling.
- Runtime release is unregistered from the same central materialization owner. It does not delete the workspace policy.

Policy scope uses `workspaceKey` (identity preferred, path fallback). Multiple logical workspaces may share one CLI process, so an explicit workspace route is mandatory for writes.
