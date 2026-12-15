/// <reference types="vite/client" />

// Lingui catalogs: compiled on import by @lingui/vite-plugin.
declare module "*.po" {
  import type { Messages } from "@lingui/core";
  export const messages: Messages;
}

/** The repo `VERSION`, injected by the Vite `define` in vite.config.ts (tails §7). */
declare const __LKUP_VERSION__: string;
