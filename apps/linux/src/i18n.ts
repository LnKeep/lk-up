import { i18n } from "@lingui/core";

export const LOCALES = ["en", "es"] as const;
export type Locale = (typeof LOCALES)[number];

/** The desktop's language when it is one the catalogs have, else English (CLAUDE.md → Language). */
export function preferredLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const tag = language.toLowerCase();
    if (tag === "es" || tag.startsWith("es-")) return "es";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return "en";
}

/** A saved language (`settings.json`, the Settings tab) when it is one the catalogs have, else the desktop's. */
export function chosenLocale(
  saved: string | null | undefined,
  languages: readonly string[],
): Locale {
  if (saved === "en" || saved === "es") return saved;
  return preferredLocale(languages);
}

/** The languages the desktop reports, for `chosenLocale`. */
export function desktopLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  return navigator.languages ?? [navigator.language];
}

/** Loads the compiled catalog for `locale` and activates it. */
export async function activateLocale(locale: Locale): Promise<void> {
  const { messages } = await import(`./locales/${locale}/messages.po`);
  i18n.loadAndActivate({ locale, messages });
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}

export { i18n };
