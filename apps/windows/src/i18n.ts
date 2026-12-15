import { i18n } from "@lingui/core";

// The assistant's two languages (contracts §129, W6), chosen the way the web app chooses
// (apps/web/src/i18n.ts): the person's own choice first, else the language Windows shows the
// webview in, else English. The tray menu is the Rust shell's and stays English.

export const LOCALES = ["en", "es"] as const;
export type Locale = (typeof LOCALES)[number];

const STORAGE_KEY = "lkup.locale";

export function isLocale(value: string | null | undefined): value is Locale {
  return value === "en" || value === "es";
}

/** Locale from localStorage, else the webview's language (Windows' display language), else English. */
export function detectLocale(): Locale {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // Storage can be unavailable; fall through to the webview language.
  }
  const languages = globalThis.navigator?.languages ?? [globalThis.navigator?.language ?? "en"];
  for (const tag of languages) {
    const base = tag.toLowerCase().split("-")[0];
    if (isLocale(base)) return base;
  }
  return "en";
}

/** Loads the compiled catalog for `locale` and activates it. Persists the choice. */
export async function activateLocale(locale: Locale): Promise<void> {
  const { messages } = await import(`./locales/${locale}/messages.po`);
  i18n.loadAndActivate({ locale, messages });
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, locale);
  } catch {
    // Not persisted; the choice still applies until the window closes.
  }
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}

export { i18n };
