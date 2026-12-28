import { Trans } from "@lingui/react/macro";
import { Button, Lamp } from "@lkup/ui";
import { useState } from "react";
import { CopyRow } from "./CopyRow.tsx";
import { type HealthState, lampState } from "./health.ts";
import { InviteForm } from "./InviteForm.tsx";
import { useNow } from "./live.ts";
import type { AppPrefs, ServiceState, TrustReport } from "./os-trust.ts";
import {
  addressesOf,
  backupView,
  canOpenWebApp,
  copyWarning,
  journalText,
  problemsOf,
  setupCard,
  signedInText,
  stateLine,
  trustWarning,
  webAppCaption,
  webAppHelp,
} from "./overview.ts";
import {
  BackupFolder,
  ForgetServer,
  Line,
  ServiceControl,
  stepShortTitle,
  TrustAction,
} from "./SetupSteps.tsx";
import type { SessionState } from "./session.ts";
import type { ServerReadout, SetupReport } from "./setup-progress.ts";

// The window's first tab (contracts §129; the Mac's OverviewView.swift): the server's state and what
// is wrong with it, the setup progress while it is not finished, the web app, the server's journal,
// addresses and fingerprint, and the backups, with nothing folded away. The words and rules are in
// overview.ts; App reads what the shell says and hands it down.

interface OverviewTabProps {
  health: HealthState;
  session: SessionState;
  service: ServiceState;
  /** The system trust store accepts the server: true; refuses: false; no answer: null. */
  osTrust: boolean | null;
  /** The admin readout of the server; null without a session, a green lamp, or when it failed. */
  info: ServerReadout | null;
  prefs: AppPrefs | null;
  /** What the Setup tab last reported; null before it has. */
  setup: SetupReport | null;
  onSession: (session: SessionState) => void;
  onTrusted: (report: TrustReport) => void;
  openWebApp: () => void;
  /** Makes a backup and shows the result as the window's notice. */
  backupNow: () => Promise<void>;
  /** Reads the server's readout again, after the folder of the automatic copies changed. */
  refreshInfo: () => Promise<void>;
  continueSetup: () => void;
}

export function OverviewTab({
  health,
  session,
  service,
  osTrust,
  info,
  prefs,
  setup,
  onSession,
  onTrusted,
  openWebApp,
  backupNow,
  refreshInfo,
  continueSetup,
}: OverviewTabProps) {
  const [backingUp, setBackingUp] = useState(false);
  const line = stateLine(health);
  const problems = problemsOf(service, health, session);
  const card = setupCard(setup);
  const warn = trustWarning(osTrust, health);
  const signedIn = signedInText(session);
  const caption = webAppCaption(session);
  const paired = session.phase === "paired";
  const addresses = addressesOf(info, paired, prefs?.port ?? null);
  const backups = backupView(info);
  const copyProblem = copyWarning(info);
  const version = __LKUP_VERSION__;
  const cardNext = card === null || card.next === null ? null : stepShortTitle(card.next);

  async function backup(): Promise<void> {
    setBackingUp(true);
    try {
      await backupNow();
    } finally {
      setBackingUp(false);
    }
  }

  return (
    <div className="win-overview">
      <header className="win-overview__head" data-lamp={health.lamp}>
        <Lamp
          className="win-overview__lamp"
          state={lampState(health.lamp)}
          lit={health.lamp !== "grey"}
        />
        <div className="win-overview__title" aria-live="polite">
          <h2 className="win-overview__name">LineKeeper Up</h2>
          <p className="win-overview__state">{line.title}</p>
          {line.detail !== null && <p className="win-overview__detail">{line.detail}</p>}
        </div>
        <p className="win-overview__version">
          <Trans>Assistant v{version}</Trans>
        </p>
      </header>

      {(problems.service ||
        problems.refusal !== null ||
        problems.invite ||
        problems.forget ||
        copyProblem !== null) && (
        <section className="win-overview__problems">
          {problems.forget && (
            <div className="win-card">
              <ForgetServer health={health} />
            </div>
          )}
          {problems.service && (
            <div className="win-card">
              <ServiceControl service={service} lamp={health.lamp} />
            </div>
          )}
          {problems.refusal !== null && (
            <p className="win-error" role="alert">
              {problems.refusal}
            </p>
          )}
          {copyProblem !== null && (
            <div className="win-card">
              <Line
                tone="warn"
                detail={
                  <Trans>
                    The snapshots are made, but the copy into the folder fails. Check the folder in
                    the web app under Settings → Server → Backup copies.
                  </Trans>
                }
              >
                {copyProblem}
              </Line>
            </div>
          )}
          {problems.invite && (
            <div className="win-prompt">
              <p className="win-prompt__text">
                <Trans>
                  This app is not connected as an administrator. Enter an administrator invite code
                  once.
                </Trans>
              </p>
              <InviteForm session={session} onSession={onSession} />
            </div>
          )}
        </section>
      )}

      {card !== null && (
        <section className="win-card win-setupcard">
          <div className="win-setupcard__head">
            <h3 className="win-setupcard__title">{card.title}</h3>
            <span className="win-setupcard__count">{card.count}</span>
          </div>
          <div
            className="win-bar"
            role="progressbar"
            aria-label={card.title}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={card.percent}
          >
            <div className="win-bar__fill" style={{ width: `${card.percent}%` }} />
          </div>
          {cardNext !== null && (
            <p className="win-muted">
              <Trans>Next: {cardNext}</Trans>
            </p>
          )}
          <div className="win-actions">
            <Button variant="primary" onClick={continueSetup}>
              {card.action}
            </Button>
          </div>
        </section>
      )}

      <section className="win-card">
        <h3 className="win-card__title">
          <Trans>Web app</Trans>
        </h3>
        {warn && (
          <p className="win-warn">
            <Trans>
              This PC's system store does not trust this server's certificate yet: browsers may warn
              until you trust it.
            </Trans>
          </p>
        )}
        <TrustAction canTrust={warn} onDone={onTrusted} />
        {signedIn !== null && <Line tone="run">{signedIn}</Line>}
        <div className="win-webapp">
          <p className="win-webapp__text">
            <Trans>Assets, requests, work orders and people live in the web app.</Trans>
          </p>
          <Button
            variant="primary"
            disabled={!canOpenWebApp(health)}
            title={webAppHelp(session)}
            onClick={openWebApp}
          >
            <Trans>Open web app</Trans>
          </Button>
        </div>
        {caption !== null && <p className="win-muted">{caption}</p>}
      </section>

      <section className="win-card">
        <h3 className="win-card__title">
          <Trans>Server</Trans>
        </h3>
        <JournalLine health={health} />
        {/* While the service is stopped its line, with the Start button, is the problem above. */}
        {!problems.service && <ServiceControl service={service} lamp={health.lamp} />}
        <p className="win-muted">
          <Trans>Stopping the service: sudo systemctl stop lkup.</Trans>
        </p>
        {(addresses.values.length > 0 || health.fingerprint !== null) && (
          <dl className="win-kv">
            {addresses.values.length > 0 && (
              <>
                <dt>
                  <Trans>Addresses</Trans>
                </dt>
                <dd>
                  {addresses.values.map((address) => (
                    <CopyRow key={address} value={address} />
                  ))}
                  {addresses.note !== null && <p className="win-muted">{addresses.note}</p>}
                </dd>
              </>
            )}
            {health.fingerprint !== null && (
              <>
                <dt>
                  <Trans>CA fingerprint</Trans>
                </dt>
                <dd>
                  <CopyRow value={health.fingerprint} />
                </dd>
              </>
            )}
          </dl>
        )}
      </section>

      <section className="win-card">
        <h3 className="win-card__title">
          <Trans>Backups</Trans>
        </h3>
        {backups !== null && (
          <>
            <Line tone={backups.hasSnapshot ? "run" : "warn"} lit={backups.hasSnapshot}>
              {backups.snapshot}
            </Line>
            <h4 className="win-card__title">
              <Trans>Automatic copies</Trans>
            </h4>
            <BackupFolder backups={info?.backups ?? null} onChanged={refreshInfo} />
          </>
        )}
        {!paired && (
          <p className="win-muted">
            <Trans>A backup needs an administrator session.</Trans>
          </p>
        )}
        <div className="win-actions">
          <Button
            variant="secondary"
            disabled={!paired || health.lamp !== "green" || backingUp}
            onClick={() => void backup()}
          >
            <Trans>Backup now</Trans>
          </Button>
        </div>
      </section>
    </div>
  );
}

/** The journal export in words, counting its seconds. */
function JournalLine({ health }: { health: HealthState }) {
  const now = useNow(1_000);
  const text = journalText(health, now);
  return text === null ? null : <p className="win-journal">{text}</p>;
}
