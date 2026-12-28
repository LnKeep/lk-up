import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { CHECKING, type HealthState } from "./health.ts";
import { JustBootedContext, useJustBooted, useLive } from "./live.ts";
import { Notice, type NoticeState } from "./Notice.tsx";
import { OverviewTab } from "./OverviewTab.tsx";
import {
  type ServiceState,
  type StopReport,
  stopOutcomeText,
  type TrustReport,
} from "./os-trust.ts";
import { PeopleTab } from "./PeopleTab.tsx";
import { PlantQrTab } from "./PlantQrTab.tsx";
import { useAppPrefs } from "./PrefsSettings.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { SetupTab } from "./SetupTab.tsx";
import { type SessionState, WAITING } from "./session.ts";
import {
  type ServerReadout,
  type SetupReport,
  type Snapshot,
  setupErrorText,
} from "./setup-progress.ts";
import { UpdatesTab } from "./UpdatesTab.tsx";

// The assistant's one window (contracts §129), made like the Mac app's window: six tabs, Overview
// first. Overview is the lamp, what is wrong, the web app, the server and the backups; Setup the eight
// steps; People the people with their devices; Plant QR the poster; Settings the service, the port, the
// pairing, the certificate and the autostart; Updates the versions. What the tray or a button did (open
// the web app, make a backup) comes back as one notice at the top of whichever tab is shown.

/** The shell's events (src-tauri/src/lib.rs). */
const HEALTH_EVENT = "health";
const SESSION_EVENT = "session";
const SERVICE_EVENT = "service";
/** The app forgot the old server by itself (contracts §134, §199). */
const FORGOT_EVENT = "server_forgotten";
/** What the tray menu asked the window to do: `web`, `qr`, `setup`, `backup`, `stop`, `people` or `settings`. */
const ACTION_EVENT = "action";

/** The tabs, in the order the tab list shows them. */
const TABS = ["overview", "setup", "people", "qr", "settings", "updates"] as const;

type Tab = (typeof TABS)[number];

function tabTitle(tab: Tab): string {
  switch (tab) {
    case "overview":
      return t`Overview`;
    case "setup":
      return t`Setup`;
    case "people":
      return t`People`;
    case "qr":
      return t`Plant QR`;
    case "settings":
      return t`Settings`;
    case "updates":
      return t`Updates`;
  }
}

export function App() {
  const [state, setState] = useState<HealthState>(CHECKING);
  const [session, setSession] = useState<SessionState>(WAITING);
  const [service, setService] = useState<ServiceState>("unknown");
  const [tab, setTab] = useState<Tab>("overview");
  const [resumeSignal, setResumeSignal] = useState(0);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [setupReport, setSetupReport] = useState<SetupReport | null>(null);
  const { prefs, setPrefs, loadError: prefsError } = useAppPrefs();
  // The computer started a moment ago: a stopped service reads as about to start (contracts §134, §199).
  const justBooted = useJustBooted();

  const paired = session.phase === "paired";
  const green = state.lamp === "green";
  // The Overview and Settings read the shell now and then, while one of them is on screen.
  const watching = tab === "overview" || tab === "settings";
  const trust = useLive<boolean>("os_trust_state", green, watching);
  const info = useLive<ServerReadout>("server_info", green && paired, watching);
  const setOsTrust = trust.set;
  const refreshInfo = info.refresh;

  // The tray's listeners are set once; they read the pairing through a ref.
  const pairedRef = useRef(paired);
  useEffect(() => {
    pairedRef.current = paired;
  }, [paired]);

  /** The web app: signed in as the administrator when this PC is paired, else the plain page. */
  const openWebApp = useCallback(async (): Promise<void> => {
    try {
      const webUrl = await invoke<string>(pairedRef.current ? "open_web_app" : "open_web_plain");
      setNotice({ kind: "info", text: t`Opened in the browser: ${webUrl}` });
    } catch (error) {
      const webError = String(error);
      setNotice({ kind: "failure", text: t`Could not open the web app: ${webError}` });
    }
  }, []);

  const runBackup = useCallback(async (): Promise<void> => {
    try {
      const backupFile = (await invoke<Snapshot>("backup_now")).file;
      setNotice({ kind: "success", text: t`Backup saved: ${backupFile}` });
    } catch (error) {
      const backupError = setupErrorText(String(error));
      setNotice({ kind: "failure", text: t`Could not make the backup: ${backupError}` });
    }
  }, []);

  /** Backup now on the Overview: the new snapshot shows in the readout without waiting for the next ask. */
  const backupAndRefresh = useCallback(async (): Promise<void> => {
    await runBackup();
    await refreshInfo();
  }, [runBackup, refreshInfo]);

  /** The tray's "Stop server…" (the Mac's menu item): one prompt, the outcome as the notice. */
  const runStop = useCallback(async (): Promise<void> => {
    // The prompt can take up to half a minute; say so until the outcome replaces this.
    setNotice({
      kind: "info",
      text: t`Waiting for the system prompt; this can take up to half a minute.`,
    });
    try {
      const outcome = stopOutcomeText(await invoke<StopReport>("stop_service"));
      setNotice({ kind: outcome.tone === "error" ? "failure" : "info", text: outcome.text });
    } catch (error) {
      const stopError = setupErrorText(String(error));
      setNotice({ kind: "failure", text: t`Could not stop the service: ${stopError}` });
    }
  }, []);

  /** The Setup tab at the first open step. */
  const resumeSetup = useCallback((): void => {
    setTab("setup");
    setResumeSignal((n) => n + 1);
  }, []);

  /** The system store accepts the certificate now: the Overview and Settings say so without waiting for the next ask. */
  const onTrusted = useCallback(
    (report: TrustReport): void => {
      if (report.trusted_in_os !== null) setOsTrust(report.trusted_in_os);
    },
    [setOsTrust],
  );

  useEffect(() => {
    let live = true;
    void invoke<HealthState>("health_state").then((s) => {
      if (live) setState(s);
    });
    void invoke<SessionState>("session_state").then((s) => {
      if (live) setSession(s);
    });
    void invoke<ServiceState>("service_state").then((s) => {
      if (live) setService(s);
    });
    // The shell forgot the old server by itself (the app was started with `--invite` and the server
    // is a new one): said once, whether the window was already listening or opened after it.
    const sayForgotten = (): void => {
      void invoke<boolean>("take_new_server_notice")
        .then((forgot) => {
          if (live && forgot) {
            setNotice({
              kind: "info",
              text: t`This is a new server. The Assistant forgot the old one.`,
            });
          }
        })
        .catch(() => undefined);
    };
    sayForgotten();
    const offs = [
      listen(FORGOT_EVENT, sayForgotten),
      listen<HealthState>(HEALTH_EVENT, (event) => {
        if (live) setState(event.payload);
      }),
      listen<SessionState>(SESSION_EVENT, (event) => {
        if (live) setSession(event.payload);
      }),
      listen<ServiceState>(SERVICE_EVENT, (event) => {
        if (live) setService(event.payload);
      }),
      listen<string>(ACTION_EVENT, (event) => {
        if (!live) return;
        switch (event.payload) {
          case "web":
            void openWebApp();
            break;
          case "qr":
            setTab("qr");
            break;
          case "setup":
            resumeSetup();
            break;
          case "backup":
            // The result is the notice, whichever tab is shown.
            void runBackup();
            break;
          case "stop":
            void runStop();
            break;
          case "people":
            setTab("people");
            break;
          case "settings":
            setTab("settings");
            break;
        }
      }),
    ];
    return () => {
      live = false;
      for (const off of offs) void off.then((f) => f());
    };
  }, [openWebApp, runBackup, runStop, resumeSetup]);

  const version = __LKUP_VERSION__;

  return (
    <JustBootedContext.Provider value={justBooted}>
      <main className="win-main">
        <header className="win-header win-header--row win-noprint">
          <h1>
            <Trans>LineKeeper Up Assistant</Trans>
          </h1>
          <div className="win-tabs" role="tablist" aria-label={t`Assistant views`}>
            {TABS.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                className="win-tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
              >
                {tabTitle(id)}
              </button>
            ))}
          </div>
        </header>
        {notice !== null && <Notice notice={notice} onDismiss={() => setNotice(null)} />}
        {tab === "overview" && (
          <div className="win-view">
            <OverviewTab
              health={state}
              session={session}
              service={service}
              osTrust={trust.value}
              info={info.value}
              prefs={prefs}
              setup={paired ? setupReport : null}
              onSession={setSession}
              onTrusted={onTrusted}
              openWebApp={() => void openWebApp()}
              backupNow={backupAndRefresh}
              refreshInfo={refreshInfo}
              continueSetup={resumeSetup}
            />
          </div>
        )}
        {/* The tab stays mounted under the other views: the tray's progress line keeps following the server. */}
        <div className="win-view" hidden={tab !== "setup"}>
          <SetupTab
            health={state}
            session={session}
            service={service}
            active={tab === "setup"}
            resumeSignal={resumeSignal}
            onProgress={setSetupReport}
            onGoOverview={() => setTab("overview")}
            openWebApp={() => void openWebApp()}
            showQr={() => setTab("qr")}
          />
        </div>
        {/* The list is read again whenever the tab is shown; an invite on screen stays while another tab is. */}
        <div className="win-view" hidden={tab !== "people"}>
          <PeopleTab
            session={session}
            health={state}
            active={tab === "people"}
            onGoOverview={() => setTab("overview")}
          />
        </div>
        {tab === "qr" && (
          <div className="win-view">
            <PlantQrTab session={session} onGoOverview={() => setTab("overview")} />
          </div>
        )}
        {tab === "settings" && (
          <div className="win-view">
            <SettingsTab
              health={state}
              session={session}
              service={service}
              osTrust={trust.value}
              info={info.value}
              prefs={prefs}
              prefsError={prefsError}
              onPrefs={setPrefs}
              onSession={setSession}
              onTrusted={onTrusted}
              openWebApp={() => void openWebApp()}
            />
          </div>
        )}
        {tab === "updates" && (
          <div className="win-view">
            <UpdatesTab health={state} />
          </div>
        )}
        <footer className="win-footer win-noprint">
          <Trans>Assistant {version} · the server runs as the systemd service “lkup”.</Trans>
        </footer>
      </main>
    </JustBootedContext.Provider>
  );
}
