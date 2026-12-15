// `/settings/appearance` (everyone): how the app looks on this device. A theme (Light — the
// default andon wall, Auto, Dark, High contrast) and the color-blind lamps; each choice applies at
// once and is kept in this device's storage (lib/theme.ts). Reset returns to the default. The
// themes change surfaces only: green, red and amber keep their meaning in every one of them.

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, PageHeader, StatusBadge } from "@lkup/ui";
import { useId } from "react";
import {
  DEFAULT_APPEARANCE,
  isDefaultAppearance,
  THEMES,
  type Theme,
  useAppearance,
} from "../../lib/theme.ts";

export const THEME_NAMES: Record<Theme, MessageDescriptor> = {
  light: msg`Light`,
  auto: msg`Auto`,
  dark: msg`Dark`,
  contrast: msg`High contrast`,
};

const THEME_NOTES: Record<Theme, MessageDescriptor> = {
  light: msg`The andon wall: light gray, dark top bar. The default.`,
  auto: msg`Light or dark, following this phone or computer's own setting.`,
  dark: msg`A graphite wall for night shifts and dark halls.`,
  contrast: msg`White and black with heavy lines, for bright sunlight and weaker eyes.`,
};

export function AppearancePage() {
  const { t } = useLingui();
  const [appearance, setAppearance] = useAppearance();
  const lampsId = useId();

  return (
    <>
      <PageHeader
        title={t`Appearance`}
        description={t`How LineKeeper Up looks on this device. Other devices and people keep their own choice.`}
      />

      <section className="settings__section" aria-labelledby="appearance-theme-title">
        <h2 id="appearance-theme-title" className="settings__title">
          <Trans>Theme</Trans>
        </h2>
        <fieldset className="appearance__themes">
          <legend className="ui-visually-hidden">{t`Theme`}</legend>
          {THEMES.map((theme) => (
            <label key={theme} className="appearance__theme" data-testid={`theme-${theme}`}>
              <input
                type="radio"
                name="appearance-theme"
                value={theme}
                checked={appearance.theme === theme}
                onChange={() => setAppearance({ ...appearance, theme })}
              />
              <span className="appearance__theme-name">{t(THEME_NAMES[theme])}</span>
              <span className="appearance__theme-note">{t(THEME_NOTES[theme])}</span>
            </label>
          ))}
        </fieldset>
      </section>

      <section className="settings__section" aria-labelledby="appearance-lamps-title">
        <h2 id="appearance-lamps-title" className="settings__title">
          <Trans>Lamps</Trans>
        </h2>
        <label className="settings__check" htmlFor={lampsId}>
          <input
            id={lampsId}
            type="checkbox"
            checked={appearance.lamps === "cvd"}
            onChange={(e) =>
              setAppearance({ ...appearance, lamps: e.target.checked ? "cvd" : "standard" })
            }
            data-testid="lamps-cvd"
          />
          <Trans>Color-blind friendly lamps</Trans>
        </label>
        <p className="ui-muted settings__note">
          <Trans>
            Green becomes blue and red becomes orange-red, so running and stopped stay apart for
            red–green color blindness. Amber stays. The words next to the lamps do not change.
          </Trans>
        </p>
        <div className="appearance__sample" data-testid="appearance-sample">
          <StatusBadge tone="run">{t`Running`}</StatusBadge>
          <StatusBadge tone="warn">{t`On hold`}</StatusBadge>
          <StatusBadge tone="stop">{t`Stopped`}</StatusBadge>
        </div>
      </section>

      <div className="settings__form-actions">
        <Button
          variant="secondary"
          disabled={isDefaultAppearance(appearance)}
          onClick={() => setAppearance(DEFAULT_APPEARANCE)}
          data-testid="appearance-reset"
        >
          {t`Reset to default`}
        </Button>
      </div>
    </>
  );
}
