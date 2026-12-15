import { i18n } from "@lingui/core";

export const LOCALES = ["en", "es"] as const;
export type Locale = (typeof LOCALES)[number];

const STORAGE_KEY = "lkup.locale";

export function isLocale(value: string | null | undefined): value is Locale {
  return value === "en" || value === "es";
}

/** Locale from localStorage, else the browser language, else English. */
export function detectLocale(): Locale {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // Storage can be blocked (private mode, iframe); fall through to the browser language.
  }
  const languages = globalThis.navigator?.languages ?? [globalThis.navigator?.language ?? "en"];
  for (const tag of languages) {
    const base = tag.toLowerCase().split("-")[0];
    if (isLocale(base)) return base;
  }
  return "en";
}

/**
 * Loads the compiled catalog for `locale` and activates it. Persists the choice, unless `persist` is
 * false: the wall board takes its site's language without overwriting the device's own (contracts §160.5).
 */
export async function activateLocale(
  locale: Locale,
  opts: { persist?: boolean } = {},
): Promise<void> {
  const { messages } = await import(`./locales/${locale}/messages.po`);
  i18n.loadAndActivate({ locale, messages });
  if (opts.persist !== false) {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, locale);
    } catch {
      // Not persisted; the choice still applies for this session.
    }
  }
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}

export { i18n };
