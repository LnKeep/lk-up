import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

// Package-level config so `bun run --filter @lkup/mobile test` works; the root vitest.config.ts
// picks it up automatically once "apps/mobile" is added to its `projects` list.
export default defineConfig({
  plugins: [runTmp()],
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
