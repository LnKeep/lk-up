import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

// Unit tests run on Node (root `vitest run` lists apps/cloud as a project); the relay's own process is
// started under Bun by the round-trip test in apps/server (sync/push-relay-cloud.test.ts).
export default defineConfig({
  plugins: [runTmp()],
  test: {
    name: "cloud",
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
