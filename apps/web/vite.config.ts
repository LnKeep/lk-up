import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import linguiMacro from "@lingui/babel-plugin-lingui-macro";
import { getConfig } from "@lingui/conf";
import { lingui } from "@lingui/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Vite 7 + React 19. Lingui macros are transformed by the Babel macro plugin through
// @vitejs/plugin-react (the SWC plugin is pinned to specific swc_core versions and breaks more
// often); .po catalogs are compiled on import by @lingui/vite-plugin.
// The lingui config is resolved here explicitly, and the Babel plugin is passed as a module rather
// than by name, so the setup also works when Vite is driven from the repository root (vitest
// projects): there process.cwd() is not apps/web and Bun's isolated node_modules hide the package.
const linguiConfigPath = resolve(import.meta.dirname, "lingui.config.ts");
const linguiConfig = getConfig({ configPath: linguiConfigPath });

// The repo VERSION file is the single source of the version (CLAUDE.md); `CLIENT_VERSION` in
// src/lib/version.ts reads it through this define (tails §7). vitest merges this config, so tests
// see the same value.
const version = readFileSync(resolve(import.meta.dirname, "../../VERSION"), "utf8").trim();

// The server `vite dev` proxies to; `LKUP_DEV_API` points it at another port (a demo server beside
// the default one on 8420).
const devApi = process.env.LKUP_DEV_API ?? "https://127.0.0.1:8420";

export default defineConfig({
  define: {
    __LKUP_VERSION__: JSON.stringify(version),
  },
  plugins: [
    react({
      babel: {
        plugins: [[linguiMacro, { linguiConfig }]],
      },
    }),
    // A message that is not valid ICU is left out of the compiled catalog and the UI shows its id,
    // so a compile error fails the build instead of printing a warning.
    lingui({ configPath: linguiConfigPath, failOnCompileError: true }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // The local server speaks HTTPS with its own CA; `secure: false` accepts it in dev.
      // `/sync` carries the WebSocket hint as well (`ws: true`), `/blobs` the attachments.
      "/api": {
        target: devApi,
        changeOrigin: true,
        secure: false,
      },
      "^/sync/": {
        target: devApi,
        changeOrigin: true,
        secure: false,
        ws: true,
      },
      "/blobs": {
        target: devApi,
        changeOrigin: true,
        secure: false,
      },
    },
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
    target: "es2022",
  },
});
