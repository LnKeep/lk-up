import { defineConfig } from "vitest/config";
import { runTmp } from "../../tools/run-tmp.ts";

// Component tests run in jsdom on Node. JSX is compiled with the automatic runtime
// (tsconfig `jsx: react-jsx`); CSS imports are inert in tests.
export default defineConfig({
  plugins: [runTmp()],
  test: {
    name: "ui",
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test-setup.ts"],
  },
});
