import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { activateLocale, i18n, LOCALES, type Locale } from "../i18n.ts";

// Language names are shown in their own language; they are still catalog entries so the
// catalogs stay complete.
const NAMES: Record<Locale, MessageDescriptor> = {
  en: msg`English`,
  es: msg`Español`,
};

/** Two segments, EN | ES. The choice is persisted in localStorage by `activateLocale`. */
export function LanguageSwitch({ className }: { className?: string } = {}) {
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
    <fieldset className={className ? `lang-switch ${className}` : "lang-switch"}>
      <legend className="ui-visually-hidden">{t`Language`}</legend>
      {LOCALES.map((locale) => (
        <button
          key={locale}
          type="button"
          className="lang-switch__btn"
          aria-pressed={locale === current}
          lang={locale}
          disabled={busy}
          onClick={() => void choose(locale)}
        >
          <span className="lang-switch__code" aria-hidden="true">
            {locale.toUpperCase()}
          </span>
          <span className="ui-visually-hidden">{t(NAMES[locale])}</span>
        </button>
      ))}
    </fieldset>
  );
}
