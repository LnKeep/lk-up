import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// UI strings live in .po catalogs (plan 5.8: EN + ES). `bun run i18n:extract` updates them from
// the macros in src/; the Vite plugin compiles them at build time, so there is no `lingui compile`.
export default defineConfig({
  sourceLocale: "en",
  locales: ["en", "es"],
  catalogs: [
    {
      path: "<rootDir>/src/locales/{locale}/messages",
      include: ["<rootDir>/src"],
      exclude: ["**/*.test.tsx", "**/node_modules/**"],
    },
  ],
  format: formatter({ lineNumbers: false }),
  orderBy: "messageId",
  compileNamespace: "es",
});
