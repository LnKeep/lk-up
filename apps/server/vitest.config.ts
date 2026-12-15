import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

// Unit tests run on Node (root `vitest run` lists apps/server as a project); bun:sqlite is therefore
// unavailable here and the better-sqlite3 driver is exercised instead.
export default defineConfig({
  plugins: [runTmp()],
  test: {
    name: "server",
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
