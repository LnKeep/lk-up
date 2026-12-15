import { resolve } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";
import viteConfig from "./vite.config.ts";

// Reuses the Vite plugins so lingui macros and .po imports work in tests.
export default mergeConfig(
  viteConfig,
  defineConfig({
    plugins: [runTmp()],
    resolve: {
      alias: {
        // Contracts §49: the golden report test feeds the server's demo plan (pure TypeScript)
        // through the web rig. Tests only: the alias exists here, not in the app's build, and
        // `src/__tests__/demo-plan.d.ts` declares the module so the web typecheck never walks
        // the server's type graph (which needs Bun's types).
        "lkup-demo-plan": resolve(import.meta.dirname, "../server/src/demo/plan.ts"),
        // Contracts §75.2: the load plant (10 000 work orders) for the report blocks' budgets, the
        // same generator the server's export budget reads; declared in `load-plant.d.ts`.
        "lkup-load-plant": resolve(import.meta.dirname, "../server/src/demo/load-plant.ts"),
      },
    },
    test: {
      name: "web",
      environment: "jsdom",
      include: ["src/**/*.test.{ts,tsx}"],
      setupFiles: ["./src/test-setup.ts"],
      // Room for several 4 s waits (test-setup.ts) in one test under load.
      testTimeout: 20_000,
    },
  }),
);
