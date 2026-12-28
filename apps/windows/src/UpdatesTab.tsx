import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import type { HealthState } from "./health.ts";
import { ErrorText, useAction } from "./SetupSteps.tsx";

// The Updates tab (contracts §129; the Mac's UpdatesView in SettingsView.swift): a placeholder that
// shows the versions, says how a new one arrives and opens the download page on the site. Signed
// automatic updates are a separate task.

export function UpdatesTab({ health }: { health: HealthState }) {
  const version = __LKUP_VERSION__;
  const releases = useAction();
  return (
    <div className="win-settings">
      <section className="win-session">
        <dl className="win-kv">
          <dt>
            <Trans>App version</Trans>
          </dt>
          <dd className="ui-mono">{version}</dd>
          <dt>
            <Trans>Running server version</Trans>
          </dt>
          <dd className="ui-mono">{health.version ?? "—"}</dd>
        </dl>
      </section>
      <section className="win-session">
        <p className="win-session__detail">
          <Trans>
            Automatic updates are not available yet. A new version is a new
            lkup-setup-&lt;version&gt;.exe: run it. It closes this app, replaces the program,
            restarts the service by itself and keeps your data.
          </Trans>
        </p>
        <div className="win-actions">
          <Button
            variant="secondary"
            disabled={releases.busy}
            onClick={() => void releases.run(() => invoke("open_releases"))}
          >
            <Trans>Open the download page</Trans>
          </Button>
        </div>
        <ErrorText text={releases.error} />
      </section>
    </div>
  );
}
