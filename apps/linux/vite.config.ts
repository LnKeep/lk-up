import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import linguiMacro from "@lingui/babel-plugin-lingui-macro";
import { getConfig } from "@lingui/conf";
import { lingui } from "@lingui/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The webview half of the Linux assistant (contracts §197; the same setup as apps/windows): Vite 7 + React 19, lingui through the
// Babel macro plugin and .po catalogs compiled on import, the same way apps/web does it. Tauri's
// `beforeDevCommand` starts this server and the Rust shell loads `devUrl` (src-tauri/tauri.conf.json).
const linguiConfigPath = resolve(import.meta.dirname, "lingui.config.ts");
const linguiConfig = getConfig({ configPath: linguiConfigPath });

// The repo VERSION file is the single source of the version (CLAUDE.md); the window's footer shows it.
const version = readFileSync(resolve(import.meta.dirname, "../../VERSION"), "utf8").trim();

export default defineConfig({
  // Tauri expects a fixed port and fails on a different one (strictPort).
  clearScreen: false,
  define: {
    __LKUP_VERSION__: JSON.stringify(version),
  },
  plugins: [
    react({
      babel: {
        plugins: [[linguiMacro, { linguiConfig }]],
      },
    }),
    lingui({ configPath: linguiConfigPath, failOnCompileError: true }),
  ],
  server: {
    port: 5175,
    strictPort: true,
    // The Rust side watches src-tauri itself; a change there must not restart Vite.
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
