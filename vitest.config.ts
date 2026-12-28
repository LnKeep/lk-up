import { defineConfig } from "vitest/config";
import { runTmp } from "./tools/run-tmp.ts";

// Root vitest config: every workspace package is a vitest project.
// Packages without tests are fine (passWithNoTests). Playwright (e2e/) is not a vitest project.
// `runTmp` gives the run a temp directory of its own, removed when it ends (tools/run-tmp.ts); every
// package's config lists it too, for a run started inside the package.
export default defineConfig({
  plugins: [runTmp()],
  test: {
    projects: [
      "packages/*",
      "apps/server",
      "apps/cloud",
      "apps/web",
      "apps/mobile",
      "apps/windows",
      "apps/linux",
      "tools/cli",
    ],
    passWithNoTests: true,
  },
});
