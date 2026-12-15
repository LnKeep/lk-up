import { defineConfig, mergeConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";
import viteConfig from "./vite.config.ts";

// Reuses the Vite plugins so lingui macros and .po imports work in tests (as apps/web does).
// The tests cover the pure TypeScript of src/ (status text, later setup-progress.ts); nothing here
// needs Tauri or cargo, so the Mac gate and GitHub's ubuntu job run them too (contracts §129).
export default mergeConfig(
  viteConfig,
  defineConfig({
    plugins: [runTmp()],
    test: {
      name: "windows",
      environment: "node",
      include: ["src/**/*.test.{ts,tsx}"],
    },
  }),
);
