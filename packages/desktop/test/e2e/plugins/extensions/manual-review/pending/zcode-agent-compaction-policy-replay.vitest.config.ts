import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const repoRoot = fileURLToPath(new URL("../../../../../../../../", import.meta.url));

export default defineConfig({
  root: repoRoot,
  test: {
    include: [
      "packages/desktop/test/e2e/plugins/extensions/manual-review/pending/zcode-agent-compaction-policy-replay.test.ts",
    ],
    setupFiles: ["./vitest.setup.ts"],
    pool: "forks",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    silent: "passed-only",
  },
});
