import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

// The defaults, as before this file existed; it is here for the run's own temp directory
// (tools/run-tmp.ts), so a run started in this package cleans up as one from the root does.
export default defineConfig({
  plugins: [runTmp()],
});
