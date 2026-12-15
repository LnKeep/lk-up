import { Trans } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import { type FormEvent, useEffect, useState } from "react";
import { type AppPrefs, parsePort, portProblem, portProblemText } from "./os-trust.ts";
import { ErrorText, useAction } from "./SetupSteps.tsx";
import { setupErrorText } from "./setup-progress.ts";

// The two settings of the window (contracts §129, W4): whether the assistant starts with Windows
// (the HKCU Run entry) and the port the service listens on (`settings.json`, because the app cannot
// read the service's `config.json`). The shell is the source of both; the window shows what it says.
// Settings draws them; the Overview reads the port for this PC's address.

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

/** The switch "Start the assistant when I sign in to Windows" with its note. */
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
          <Trans>Start the assistant when I sign in to Windows</Trans>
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
