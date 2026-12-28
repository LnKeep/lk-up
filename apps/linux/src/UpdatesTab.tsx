import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { invoke } from "@tauri-apps/api/core";
import type { HealthState } from "./health.ts";
import { ErrorText, useAction } from "./SetupSteps.tsx";

// The Updates tab (contracts §129, §197; the Mac's UpdatesView in SettingsView.swift): a placeholder
// that shows the versions, says how a new one arrives and opens the download page on the site
// (the source repository's releases page is private). Signed automatic updates are a separate task.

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
            Automatic updates are not available yet. A new version is a newer lkup-server package
            and a newer lkup-assistant package: install them with apt (or the newer tarball with
            install.sh). The service is restarted by itself and keeps your data; open this app again
            afterwards.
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
