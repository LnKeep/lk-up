import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

export default defineConfig({
  plugins: [runTmp()],
  test: {
    name: "db-client",
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
