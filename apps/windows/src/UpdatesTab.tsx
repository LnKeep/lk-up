import { Trans } from "@lingui/react/macro";
import type { HealthState } from "./health.ts";

// The Updates tab (contracts §129; the Mac's UpdatesView in SettingsView.swift): a placeholder that
// shows the versions and says how a new one arrives. Signed automatic updates are a separate task.

export function UpdatesTab({ health }: { health: HealthState }) {
  const version = __LKUP_VERSION__;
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
      </section>
    </div>
  );
}
