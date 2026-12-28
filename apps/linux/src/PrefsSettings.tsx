import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Button, Field, Input, Select } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, useEffect, useState } from "react";
import { activateLocale, chosenLocale, desktopLanguages } from "./i18n.ts";
import { type AppPrefs, parsePort, portProblem, portProblemText } from "./os-trust.ts";
import { ErrorText, useAction } from "./SetupSteps.tsx";
import { setupErrorText } from "./setup-progress.ts";

// The settings of the window (contracts §129, W4; §197): whether the assistant starts at sign-in
// (the XDG autostart entry), the port the service listens on (`settings.json`, because the app cannot
// read the service's `config.json`) and the window's language (the Mac's "Same as macOS / English /
// Español"). The shell is the source of all three; the window shows what it says. Settings draws
// them; the Overview reads the port for this PC's address.

/** The shell's prefs, read once; `setPrefs` takes what `set_port` and `set_autostart` answer. */
export function useAppPrefs(): {
  prefs: AppPrefs | null;
  setPrefs: (prefs: AppPrefs) => void;
  loadError: string | null;
} {
  const [prefs, setPrefs] = useState<AppPrefs | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    invoke<AppPrefs>("app_prefs").then(
      (next) => {
        if (live) setPrefs(next);
      },
      (failure: unknown) => {
        if (live) setLoadError(setupErrorText(String(failure)));
      },
    );
    return () => {
      live = false;
    };
  }, []);

  return { prefs, setPrefs, loadError };
}

/** The switch "Start the assistant when I sign in" with its note. */
export function AutostartSwitch({
  prefs,
  onPrefs,
}: {
  prefs: AppPrefs;
  onPrefs: (prefs: AppPrefs) => void;
}) {
  const autostart = useAction();
  const locked = prefs.autostart_locked;

  async function toggleAutostart(enabled: boolean): Promise<void> {
    await autostart.run(async () => {
      onPrefs(await invoke<AppPrefs>("set_autostart", { enabled }));
    });
  }

  return (
    <>
      <label className="win-switch">
        <input
          type="checkbox"
          checked={prefs.autostart}
          disabled={locked || autostart.busy}
          onChange={(e) => void toggleAutostart(e.target.checked)}
        />
        <span>
          <Trans>Start the assistant when I sign in</Trans>
        </span>
      </label>
      <p className="win-muted">
        {locked ? (
          <Trans>Not available in a development build.</Trans>
        ) : (
          <Trans>The assistant waits in the tray; its lamp shows whether the server answers.</Trans>
        )}
      </p>
      <ErrorText text={autostart.error} />
    </>
  );
}

/** The field for the port the service listens on, with Apply and "Use 8420". */
export function PortField({
  prefs,
  onPrefs,
}: {
  prefs: AppPrefs;
  onPrefs: (prefs: AppPrefs) => void;
}) {
  const [port, setPort] = useState(String(prefs.port));
  const [applied, setApplied] = useState<number | null>(null);
  const portAction = useAction();
  const defaultPort = prefs.default_port;
  const unchanged = port.trim() === String(prefs.port);

  async function applyPort(value: number): Promise<void> {
    setApplied(null);
    await portAction.run(async () => {
      const next = await invoke<AppPrefs>("set_port", { port: value });
      onPrefs(next);
      setPort(String(next.port));
      setApplied(next.port);
    });
  }

  function submitPort(event: FormEvent): void {
    event.preventDefault();
    const value = parsePort(port);
    if (value === null) {
      // `portProblem` is null only for a text `parsePort` takes, so the fallback is never shown.
      portAction.setError(portProblemText(portProblem(port) ?? "out_of_range"));
      return;
    }
    void applyPort(value);
  }

  return (
    <>
      <form onSubmit={submitPort}>
        <Field
          label={<Trans>Server port</Trans>}
          htmlFor="settings-port"
          hint={
            <Trans>
              Change this only if the service listens on another port; the default is {defaultPort}.
            </Trans>
          }
        >
          <div className="win-port">
            <Input
              id="settings-port"
              value={port}
              onChange={(e) => {
                setPort(e.target.value);
                setApplied(null);
                portAction.setError(null);
              }}
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              disabled={portAction.busy}
            />
            <Button type="submit" variant="secondary" disabled={portAction.busy || unchanged}>
              <Trans>Apply</Trans>
            </Button>
            {prefs.port !== defaultPort && (
              <Button
                variant="secondary"
                disabled={portAction.busy}
                onClick={() => void applyPort(defaultPort)}
              >
                <Trans>Use {defaultPort}</Trans>
              </Button>
            )}
          </div>
        </Field>
      </form>
      {applied !== null && (
        <p className="win-muted" role="status">
          <Trans>The assistant now asks the server on port {applied}.</Trans>
        </p>
      )}
      <ErrorText text={portAction.error} />
    </>
  );
}

/** The value of the select for "same as the desktop". */
const SYSTEM_LANGUAGE = "system";

/** The language picker: the catalog switches at once, the setting is kept for the next start. */
export function LanguageSelect({
  prefs,
  onPrefs,
}: {
  prefs: AppPrefs;
  onPrefs: (prefs: AppPrefs) => void;
}) {
  const action = useAction();
  const value = prefs.language ?? SYSTEM_LANGUAGE;

  async function choose(next: string): Promise<void> {
    const language = next === SYSTEM_LANGUAGE ? null : next;
    await action.run(async () => {
      const saved = await invoke<AppPrefs>("set_language", { language });
      onPrefs(saved);
      await activateLocale(chosenLocale(saved.language, desktopLanguages()));
    });
  }

  return (
    <>
      <Field
        label={<Trans>Language</Trans>}
        htmlFor="settings-language"
        hint={<Trans>The web app and the phones have their own language setting.</Trans>}
      >
        <Select
          id="settings-language"
          value={value}
          disabled={action.busy}
          onChange={(e) => void choose(e.target.value)}
        >
          <option value={SYSTEM_LANGUAGE}>{t`Same as the desktop`}</option>
          <option value="en">English</option>
          <option value="es">Español</option>
        </Select>
      </Field>
      <ErrorText text={action.error} />
    </>
  );
}
