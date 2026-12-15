import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// The assistant's UI strings, the same setup as apps/web (CLAUDE.md → Language). EN only until W6
// adds the ES catalog (contracts §129); `bun run i18n:extract` updates the catalogs from the macros.
export default defineConfig({
  sourceLocale: "en",
  locales: ["en", "es"],
  catalogs: [
    {
      path: "<rootDir>/src/locales/{locale}/messages",
      include: ["<rootDir>/src"],
      exclude: ["**/*.test.ts", "**/*.test.tsx", "**/node_modules/**"],
    },
  ],
  format: formatter({ lineNumbers: false }),
  orderBy: "messageId",
  compileNamespace: "es",
});
