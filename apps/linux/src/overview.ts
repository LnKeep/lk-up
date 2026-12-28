import { plural, t } from "@lingui/core/macro";
import { canForgetServer, type HealthState, type StatusText, statusText } from "./health.ts";
import { pinMatchesHealth, type ServiceState } from "./os-trust.ts";
import { refusalText, type SessionState } from "./session.ts";
import type { ServerReadout, SetupReport, SetupStep } from "./setup-progress.ts";

// The words and rules of the Overview tab (contracts §129; the Mac's OverviewView.swift and
// Components.swift): the state line, the journal, which problems show, what the web-app section says,
// the setup card, the addresses and the backups. Pure functions from what the shell and the server
// report, so every outcome has a phrase and a test; the tab only draws what they say.

/** A moment as the window shows it everywhere: in the PC's own date and time format. */
export function stamp(ms: number): string {
  return new Date(ms).toLocaleString();
}

// ---- the header ----

/**
 * The line under "LineKeeper Up": a running server says its version and journal position (the Mac's
 * StateText); anything else is the lamp's own title, with its detail under it.
 */
export function stateLine(health: HealthState): StatusText {
  if (health.lamp !== "green") return statusText(health);
  const version = health.version ?? "?";
  if (health.seq_high === null) return { title: t`Running · v${version}`, detail: null };
  const seq = health.seq_high;
  return { title: t`Running · v${version} · #${seq}`, detail: null };
}

/**
 * The journal export in words (the Mac's JournalText), `now` in unix ms: how far it got and how long
 * ago, or how many operations wait while it never ran; null while the server has not said.
 */
export function journalText(health: HealthState, now: number): string | null {
  const exportedAt = health.journal_exported_at;
  if (exportedAt !== null) {
    const seq = health.journal_exported_seq === null ? "?" : String(health.journal_exported_seq);
    const seconds = Math.max(0, Math.floor((now - exportedAt) / 1000));
    return t`Journal exported up to #${seq}, ${seconds} s ago`;
  }
  if (health.seq_high !== null && health.journal_exported_seq !== null) {
    const waiting = plural(Math.max(0, health.seq_high - health.journal_exported_seq), {
      one: "# op waiting",
      other: "# ops waiting",
    });
    return t`Journal not exported yet (${waiting})`;
  }
  return null;
}

// ---- what is wrong ----

export interface Problems {
  /** The service is stopped or not installed: its line shows with the Start button. */
  service: boolean;
  /** The server runs and this app is no administrator yet: the invite field shows. */
  invite: boolean;
  /** The server's refusal of the stored session in words, while the invite field is not there to carry it. */
  refusal: string | null;
  /** The server answering is not the one this app was set up with: "Forget this server…" shows. */
  forget: boolean;
}

/** The problems the Overview shows above everything else; the lamp's own words sit under the state line. */
export function problemsOf(
  service: ServiceState,
  health: HealthState,
  session: SessionState,
): Problems {
  const invite =
    health.lamp === "green" && (session.phase === "needs_invite" || session.phase === "pairing");
  return {
    service: service === "stopped" || service === "not_installed",
    invite,
    refusal: invite || session.phase === "paired" ? null : refusalText(session.refused),
    forget: canForgetServer(health),
  };
}

// ---- the web app ----

/** The amber warning: the server answers but the system store does not trust its certificate (and the button can fix it). */
export function trustWarning(osTrust: boolean | null, health: HealthState): boolean {
  return osTrust === false && pinMatchesHealth(health);
}

/** "Signed in as" the administrator this PC is paired as; null while it is not paired. */
export function signedInText(session: SessionState): string | null {
  if (session.phase !== "paired") return null;
  const label = session.label;
  return label === ""
    ? t`Signed in as an administrator on this PC`
    : t`Signed in as an administrator on this PC (${label})`;
}

/** The web app opens only while the server answers. */
export function canOpenWebApp(health: HealthState): boolean {
  return health.lamp === "green";
}

/** What the "Open web app" button does: signs in when this PC is paired, else opens the plain page. */
export function webAppHelp(session: SessionState): string {
  return session.phase === "paired"
    ? t`Opens the web app in your browser and signs you in as the administrator.`
    : t`Opens the web app in your browser, without signing in.`;
}

/** The line under the button while this PC is not paired; null once it is. */
export function webAppCaption(session: SessionState): string | null {
  return session.phase === "paired"
    ? null
    : t`Not signed in: connect this app as an administrator (above) to open it signed in.`;
}

// ---- the setup card ----

export interface SetupCard {
  title: string;
  /** "N of 8". */
  count: string;
  /** 0 to 100, for the bar. */
  percent: number;
  /** The first step still open, for the "Next:" line. */
  next: SetupStep | null;
  action: string;
}

/** The card shown while the setup is unfinished; null before the Setup tab has reported, and once it is finished. */
export function setupCard(report: SetupReport | null): SetupCard | null {
  if (report === null || report.finished) return null;
  const { done, total } = report;
  return {
    title: t`Set up your plant`,
    count: t`${done} of ${total}`,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
    next: report.firstIncomplete,
    action: done === 0 ? t`Start setup` : t`Continue setup`,
  };
}

// ---- the server ----

export interface Addresses {
  values: string[];
  /** Why the list is short, else null. */
  note: string | null;
}

/**
 * The addresses to copy: the server's own list for an administrator session; without one only this
 * PC's address (from the port in the settings), with a note that the others need the session.
 */
export function addressesOf(
  readout: ServerReadout | null,
  paired: boolean,
  port: number | null,
): Addresses {
  if (paired) return { values: readout?.addresses ?? [], note: null };
  if (port === null) return { values: [], note: null };
  return {
    values: [`https://127.0.0.1:${port}/`],
    note: t`The addresses on the plant network need an administrator session.`,
  };
}

// ---- the backups ----

export interface BackupView {
  hasSnapshot: boolean;
  /** The newest snapshot's time in words, or "No backup yet". */
  snapshot: string;
}

/** The copy line: the server copies the snapshots into the folder by itself (contracts §31). */
export function copyLine(
  backups: ServerReadout["backups"],
): { tone: "run" | "warn"; text: string } | null {
  if (backups === null || backups.target === null) return null;
  if (backups.last_copy_error !== null) {
    const error = backups.last_copy_error;
    return { tone: "warn", text: t`The last copy failed: ${error}` };
  }
  if (backups.last_copy_at === null) return { tone: "warn", text: t`No copy yet` };
  const at = stamp(backups.last_copy_at);
  return { tone: "run", text: t`Last copy ${at}` };
}

/** The amber warning of the Overview's problems: the copies into the folder fail (the Mac's amber menu). */
export function copyWarning(readout: ServerReadout | null): string | null {
  const line = copyLine(readout?.backups ?? null);
  return line !== null && readout?.backups?.last_copy_error != null ? line.text : null;
}

/**
 * The backups line of the Overview; null while the server's readout is not there. The folder of the
 * automatic copies under it is the Assistant's own pane (`BackupFolder`, `backup-folder.ts`).
 */
export function backupView(readout: ServerReadout | null): BackupView | null {
  if (readout === null) return null;
  const at = readout.backups?.last_snapshot_at ?? null;
  const snapshotText = at === null ? "" : stamp(at);
  return {
    hasSnapshot: at !== null,
    snapshot: at === null ? t`No backup yet` : t`The newest snapshot is from ${snapshotText}`,
  };
}
