import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { CopyRow } from "./CopyRow.tsx";
import { type HealthState, trustText } from "./health.ts";
import { InviteForm } from "./InviteForm.tsx";
import { LanguageSwitch } from "./LanguageSwitch.tsx";
import {
  type AppPrefs,
  certificateStatus,
  type ServiceState,
  type TrustReport,
} from "./os-trust.ts";
import { canOpenWebApp } from "./overview.ts";
import { AutostartSwitch, PortField } from "./PrefsSettings.tsx";
import { ErrorText, ForgetServer, Line, ServiceControl, TrustAction } from "./SetupSteps.tsx";
import { type SessionState, sessionText } from "./session.ts";
import type { ServerReadout } from "./setup-progress.ts";

// The Settings tab (contracts §129; the Mac's SettingsView.swift): the service and its port, how
// this PC is paired, the certificate, whether the assistant starts with Windows, and where things
// are. What used to be the Status tab, regrouped.

/** The service's logs: a folder only an administrator can open. */
const SERVER_LOGS = "C:\\ProgramData\\LineKeeper Up\\logs";
/** What this app keeps for itself: the pin, the settings, the session. */
const APP_FILES = "%LOCALAPPDATA%\\LineKeeper Up";

interface SettingsTabProps {
  health: HealthState;
  session: SessionState;
  service: ServiceState;
  /** Windows' certificate store accepts the server: true; refuses: false; no answer: null. */
  osTrust: boolean | null;
  /** The admin readout of the server; null without a session, a green lamp, or when it failed. */
  info: ServerReadout | null;
  prefs: AppPrefs | null;
  prefsError: string | null;
  onPrefs: (prefs: AppPrefs) => void;
  onSession: (session: SessionState) => void;
  onTrusted: (report: TrustReport) => void;
  openWebApp: () => void;
}

export function SettingsTab({
  health,
  session,
  service,
  osTrust,
  info,
  prefs,
  prefsError,
  onPrefs,
  onSession,
  onTrusted,
  openWebApp,
}: SettingsTabProps) {
  const who = sessionText(session);
  const status = certificateStatus(osTrust, health);
  const trust = trustText(health);
  const asking = session.phase === "needs_invite" || session.phase === "pairing";
  return (
    <div className="win-settings">
      <section className="win-session">
        <h2 className="win-card__title">
          <Trans>Server</Trans>
        </h2>
        <ServiceControl service={service} lamp={health.lamp} />
        {prefs !== null ? (
          <PortField prefs={prefs} onPrefs={onPrefs} />
        ) : (
          <ErrorText text={prefsError} />
        )}
      </section>

      <section className="win-session" data-phase={session.phase}>
        <h2 className="win-card__title">
          <Trans>This PC</Trans>
        </h2>
        <p className="win-session__title">{who.title}</p>
        {session.phase === "paired" && who.detail !== null && (
          <p className="win-session__detail">{who.detail}</p>
        )}
        {asking && <InviteForm session={session} onSession={onSession} />}
        <div className="win-actions">
          <Button variant="primary" disabled={!canOpenWebApp(health)} onClick={openWebApp}>
            <Trans>Open web app</Trans>
          </Button>
        </div>
      </section>

      <section className="win-session win-trust" data-tone={trust.tone}>
        <h2 className="win-card__title">
          <Trans>Certificate</Trans>
        </h2>
        <Line tone={status.tone} lit={status.lit} detail={status.detail}>
          {status.title}
        </Line>
        <TrustAction canTrust={status.canTrust} onDone={onTrusted} />
        <p className="win-trust__label">{trust.label}</p>
        <dl className="win-trust__fps">
          <dt>
            {trust.tone === "pinned" || trust.observed !== null ? (
              <Trans>Pinned</Trans>
            ) : (
              <Trans>Server</Trans>
            )}
          </dt>
          <dd className="ui-mono">{trust.fingerprint ?? "—"}</dd>
          {trust.observed !== null && (
            <>
              <dt>
                <Trans>Server now</Trans>
              </dt>
              <dd className="ui-mono">{trust.observed}</dd>
            </>
          )}
        </dl>
        <ForgetServer health={health} />
      </section>

      <section className="win-session">
        <h2 className="win-card__title">
          <Trans>This app</Trans>
        </h2>
        {prefs !== null ? (
          <AutostartSwitch prefs={prefs} onPrefs={onPrefs} />
        ) : (
          <ErrorText text={prefsError} />
        )}
        <LanguageSwitch />
      </section>

      <section className="win-session">
        <h2 className="win-card__title">
          <Trans>Where things are</Trans>
        </h2>
        <dl className="win-kv">
          <dt>
            <Trans>Data folder</Trans>
          </dt>
          <dd>
            <span className="win-path ui-mono">{info?.data_dir ?? "—"}</span>
            <p className="win-muted">
              <Trans>on the server PC</Trans>
            </p>
          </dd>
          <dt>
            <Trans>Server logs</Trans>
          </dt>
          <dd>
            <span className="win-path ui-mono">{SERVER_LOGS}</span>
            <p className="win-muted">
              <Trans>open it as an administrator</Trans>
            </p>
          </dd>
          <dt>
            <Trans>This app's files</Trans>
          </dt>
          <dd>
            <span className="win-path ui-mono">{APP_FILES}</span>
          </dd>
          <dt>
            <Trans>This app's node</Trans>
          </dt>
          <dd>{session.node_id === null ? "—" : <CopyRow value={session.node_id} />}</dd>
        </dl>
      </section>
    </div>
  );
}
