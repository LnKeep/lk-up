import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// The assistant's UI strings, the same setup as apps/web (CLAUDE.md → Language): EN and ES, every
// string through lingui; `bun run i18n:extract` updates the catalogs from the macros (never edit
// messages.po by hand except the Spanish msgstr lines).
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
