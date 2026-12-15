// The site form's field **Plant Wi-Fi networks** (contracts §177.2): the names of the Wi-Fi
// networks the plant's phones use, as a chip list with a text box and **Add**. The rules are the
// schema's (`ssidProblem`: 1–32 characters, no repeat, ten at most). `useSiteWifi` holds the list
// and the typed name; `settle()` is what Save calls — a name typed but not added is added then, a bad
// one stops the save with its message.

import { useLingui } from "@lingui/react/macro";
import {
  SITE_WIFI_SSID_MAX,
  SITE_WIFI_SSIDS_MAX,
  type SsidProblem,
  ssidProblem,
} from "@lkup/schema";
import { Button, Field, Input } from "@lkup/ui";
import { type KeyboardEvent, useId, useState } from "react";

export interface SiteWifi {
  names: string[];
  /** The text box. */
  draft: string;
  error: string | null;
  setDraft(value: string): void;
  /** Adds the typed name (the button, Enter). */
  add(): void;
  remove(name: string): void;
  /** The final list for Save: the typed name added; null when it is not a good one (the error says why). */
  settle(): string[] | null;
}

export function useSiteWifi(initial: readonly string[]): SiteWifi {
  const { t } = useLingui();
  const [names, setNames] = useState<string[]>([...initial]);
  const [draft, setDraftState] = useState("");
  const [error, setError] = useState<string | null>(null);

  const chars = SITE_WIFI_SSID_MAX;
  const most = SITE_WIFI_SSIDS_MAX;
  const words = (problem: SsidProblem): string => {
    switch (problem) {
      case "empty":
        return t`Type the name of a network first.`;
      case "too_long":
        return t`A network name is at most ${chars} characters and ${chars} bytes.`;
      case "duplicate":
        return t`That network is already in the list.`;
      case "full":
        return t`A site names at most ${most} networks.`;
    }
  };

  return {
    names,
    draft,
    error,
    setDraft(value) {
      setDraftState(value);
      setError(null);
    },
    add() {
      const problem = ssidProblem(draft, names);
      if (problem) return setError(words(problem));
      setNames([...names, draft.trim()]);
      setDraftState("");
      setError(null);
    },
    remove(name) {
      setNames(names.filter((n) => n !== name));
      setError(null);
    },
    settle() {
      if (draft.trim() === "") return names;
      const problem = ssidProblem(draft, names);
      if (problem) {
        setError(words(problem));
        return null;
      }
      const next = [...names, draft.trim()];
      setNames(next);
      setDraftState("");
      return next;
    },
  };
}

export function SiteWifiField({ wifi, disabled = false }: { wifi: SiteWifi; disabled?: boolean }) {
  const { t } = useLingui();
  const id = useId();

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== "Enter") return;
    // Enter adds the name; it must not save the whole form.
    event.preventDefault();
    wifi.add();
  }

  return (
    <Field
      label={t`Plant Wi-Fi networks`}
      htmlFor={id}
      optional={t`optional`}
      hint={t`The Wi-Fi networks the phones use in this plant, as a phone shows them: capitals and spaces count. Phones use them to receive notifications without internet.`}
      error={wifi.error ?? undefined}
    >
      <div className="settings__ssids" data-testid="site-wifi">
        {wifi.names.length > 0 ? (
          <ul className="settings__chips" aria-label={t`Networks named for this site`}>
            {wifi.names.map((name) => (
              <li key={name} className="settings__chip" data-testid="site-wifi-chip">
                <span className="ui-mono">{name}</span>
                <button
                  type="button"
                  className="settings__chip-remove"
                  aria-label={t`Remove ${name}`}
                  disabled={disabled}
                  onClick={() => wifi.remove(name)}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="settings__ssid-add">
          <Input
            id={id}
            value={wifi.draft}
            onChange={(e) => wifi.setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            maxLength={64}
            placeholder={t`Network name`}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
            invalid={wifi.error !== null}
          />
          <Button onClick={wifi.add} disabled={disabled}>
            {t`Add network`}
          </Button>
        </div>
      </div>
    </Field>
  );
}
