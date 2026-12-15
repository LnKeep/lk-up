import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { activateLocale, i18n, LOCALES, type Locale } from "./i18n.ts";

// The web app's language switch (apps/web/src/shell/LanguageSwitch.tsx), in the Settings tab under
// "This app" (contracts §129, W6). Language names are shown in their own language; they are still
// catalog entries so the catalogs stay complete.
const NAMES: Record<Locale, MessageDescriptor> = {
  en: msg`English`,
  es: msg`Español`,
};

/** Two segments, EN | ES. The choice is persisted in localStorage by `activateLocale`. */
export function LanguageSwitch() {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const current = i18n.locale;

  async function choose(locale: Locale): Promise<void> {
    if (locale === current || busy) return;
    setBusy(true);
    try {
      await activateLocale(locale);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="win-lang">
      <legend className="win-lang__legend">{t`Language`}</legend>
      <div className="win-lang__segments">
        {LOCALES.map((locale) => (
          <button
            key={locale}
            type="button"
            className="win-lang__btn"
            aria-pressed={locale === current}
            lang={locale}
            disabled={busy}
            onClick={() => void choose(locale)}
          >
            <span className="win-lang__code" aria-hidden="true">
              {locale.toUpperCase()}
            </span>
            <span className="ui-visually-hidden">{t(NAMES[locale])}</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}
