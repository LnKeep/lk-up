import { t } from "@lingui/core/macro";
import type { HealthState, Lamp } from "./health.ts";

// The words for the systemd service (its state, a start, a stop, its log), the OS trust store and the
// settings of the window (contracts §129, W4; §197): pure functions from what the Rust shell reports
// (src-tauri `service.rs`, `trust.rs`, `autostart.rs`) to a lamp, a title and a detail, so every
// outcome has a phrase and a test.

// ---- what the shell reports ----

/** The state of the systemd service `lkup`; `unknown` when systemd would not say. */
export type ServiceState =
  | "running"
  | "starting"
  | "stopping"
  | "stopped"
  | "not_installed"
  | "unknown";

export type StartOutcome =
  | "started"
  | "already_running"
  | "not_installed"
  | "declined"
  | "not_authorized"
  | "failed"
  | "timed_out";

/** The answer of `start_service` (`systemctl start lkup` through pkexec; `declined`: the polkit prompt was dismissed; `not_authorized`: no authorization could be obtained, e.g. no polkit agent for this session). */
export interface StartReport {
  outcome: StartOutcome;
  exit_code: number | null;
  service: ServiceState;
}

export type StopOutcome =
  | "stopped"
  | "already_stopped"
  | "not_installed"
  | "declined"
  | "not_authorized"
  | "failed"
  | "timed_out";

/** The answer of `stop_service` (`systemctl stop lkup` through pkexec). */
export interface StopReport {
  outcome: StopOutcome;
  exit_code: number | null;
  service: ServiceState;
}

export type LogOutcome = "read" | "empty" | "declined" | "not_authorized" | "failed" | "timed_out";

/** The answer of `service_log` (`journalctl -u lkup`, as this account or through pkexec). */
export interface LogReport {
  outcome: LogOutcome;
  /** The journal's lines, newest last; empty unless `read`. */
  text: string;
  exit_code: number | null;
  /** Read through pkexec (true) or as this account (false). */
  elevated: boolean;
}

export type TrustOutcome =
  | "trusted"
  | "not_trusted_yet"
  | "added_unchecked"
  | "declined"
  | "not_authorized"
  | "failed"
  | "timed_out"
  | "mismatch"
  | "not_pinned"
  | "unreachable"
  | "not_installed";

/** The answer of `trust_in_os` (`lkup trust install` through pkexec). */
export interface TrustReport {
  outcome: TrustOutcome;
  /** The system trust store accepts the server after the attempt; null when it could not be checked. */
  trusted_in_os: boolean | null;
  exit_code: number | null;
  /** Chrome's own database (`lkup trust install --user`): true added, false not (no certutil), null not tried. */
  user_store: boolean | null;
}

/** The answer of `app_prefs`, `set_port`, `set_autostart` and `set_language`. */
export interface AppPrefs {
  port: number;
  default_port: number;
  /** The actual state of the XDG autostart entry. */
  autostart: boolean;
  /** A development build: the switch is disabled. */
  autostart_locked: boolean;
  /** The window's language, `en` or `es`; null is "same as the desktop". */
  language: string | null;
}

export type Tone = "run" | "warn" | "stop";

/** `ok`: it worked; `calm`: nothing changed and nothing is wrong; `error`: something to read. */
export type OutcomeTone = "ok" | "calm" | "error";

export interface OutcomeText {
  tone: OutcomeTone;
  text: string;
}

/** A process exit code the way it is looked up: small codes in decimal, an HRESULT as `0x80070005`. */
export function exitCodeText(code: number): string {
  return code < 0 || code > 0xffff ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code);
}

// ---- the certificate (step 2) ----

/** The lamp is green and the pinned CA is the one the server names: what the elevated `lkup trust install` adds. */
export function pinMatchesHealth(health: HealthState): boolean {
  return health.lamp === "green" && health.pinned !== null && health.fingerprint === health.pinned;
}

export interface CertificateStatus {
  tone: Tone;
  lit: boolean;
  title: string;
  detail: string | null;
  /** The button "Trust in this PC's browsers" is offered. */
  canTrust: boolean;
}

/**
 * The state line of step 2. `trusted` is `trusted_in_os` of the last refresh (null while the server
 * does not answer). The button needs the pinned fingerprint to equal the server's: the elevated
 * `lkup trust install` adds the CA only after that check, so a mismatch is a warning without a button.
 */
export function certificateStatus(trusted: boolean | null, health: HealthState): CertificateStatus {
  if (trusted === true) {
    return {
      tone: "run",
      lit: true,
      title: t`Trusted: this PC's system store accepts the server's certificate (Firefox through its policy, Chrome through your own database).`,
      detail: null,
      canTrust: false,
    };
  }
  if (trusted === null) {
    return {
      tone: "warn",
      lit: false,
      title: t`Not checked: the server does not answer, so the certificate cannot be tested.`,
      detail: null,
      canTrust: false,
    };
  }
  const differs =
    health.pinned !== null && health.fingerprint !== null && health.fingerprint !== health.pinned;
  if (differs) {
    return {
      tone: "stop",
      lit: true,
      title: t`The certificate the server hands out does not match its fingerprint. Do not trust it; nothing was installed.`,
      detail: null,
      canTrust: false,
    };
  }
  const canTrust = pinMatchesHealth(health);
  return {
    tone: "warn",
    lit: true,
    title: t`Not trusted yet: the browsers on this PC will warn about the server's certificate.`,
    detail: canTrust
      ? t`The lkup-server package normally adds the certificate to this PC's stores; here that did not work out. Adding it takes one system prompt.`
      : t`The lkup-server package normally adds the certificate to this PC's stores; here that did not work out. The button appears once the server answers and its certificate is pinned.`,
    canTrust,
  };
}

/** One phrase per outcome of `trust_in_os`. */
export function trustOutcomeText(report: TrustReport): OutcomeText {
  switch (report.outcome) {
    case "trusted":
      return report.user_store === false
        ? {
            tone: "ok",
            text: t`Done: this PC's system store and Firefox now trust the server's certificate. Chrome keeps its own database: install libnss3-tools and run lkup trust install --user.`,
          }
        : { tone: "ok", text: t`Done: this PC's browsers now trust the server's certificate.` };
    case "declined":
      return {
        tone: "calm",
        text: t`Not trusted yet, nothing changed. The system prompt was declined.`,
      };
    case "not_authorized":
      return {
        tone: "error",
        text: t`Not trusted yet: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again.`,
      };
    case "not_trusted_yet":
      return {
        tone: "error",
        text: t`The certificate was added, but the system store still does not accept the server's certificate. Check again in a moment.`,
      };
    case "added_unchecked":
      return {
        tone: "calm",
        text: t`The certificate was added, but the server stopped answering, so it could not be tested again. Check the lamp, then look at this step again.`,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`The certificate could not be added.` };
      }
      const code = exitCodeText(report.exit_code);
      return { tone: "error", text: t`The certificate could not be added (code ${code}).` };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`Adding the certificate did not finish in time. Check this step again before trying once more.`,
      };
    case "mismatch":
      return {
        tone: "error",
        text: t`The certificate the server hands out is not the one this assistant pinned. Nothing was added.`,
      };
    case "not_pinned":
      return {
        tone: "error",
        text: t`This assistant has not pinned the server's certificate yet, so it cannot tell which one to add. Wait for the lamp to turn green and try again.`,
      };
    case "unreachable":
      return {
        tone: "error",
        text: t`The server did not answer, so its certificate could not be fetched. Check the lamp and try again.`,
      };
    case "not_installed":
      return {
        tone: "error",
        text: t`The lkup program was not found on this PC (/opt/lkup/lkup): install the lkup-server package.`,
      };
  }
}

// ---- the service ----

export interface ServiceText {
  tone: Tone;
  lit: boolean;
  title: string;
  detail: string | null;
  /** The button "Start the service" is offered. */
  canStart: boolean;
  /** The button "Stop the service" may be offered (Settings only; the Mac's "Stop server"). */
  canStop: boolean;
}

/**
 * For this long after the computer starts, a stopped service is "about to start" rather than a
 * problem: the unit starts with the system, and the Assistant itself autostarts a little later at
 * sign-in (contracts §134, §199).
 */
export const JUST_BOOTED_S = 180;

/** The computer started less than `JUST_BOOTED_S` seconds ago. An uptime that is not known counts as no. */
export function justBooted(uptimeSeconds: number | null): boolean {
  return uptimeSeconds !== null && uptimeSeconds >= 0 && uptimeSeconds < JUST_BOOTED_S;
}

/**
 * How long the computer still counts as just started, in ms, for an uptime read now; 0 when it no
 * longer does (or is not known). The window reads the uptime once at launch and lets this much time
 * pass: the uptime then is the one at launch plus the time since.
 */
export function justBootedForMs(uptimeSeconds: number | null): number {
  return justBooted(uptimeSeconds) ? (JUST_BOOTED_S - (uptimeSeconds ?? 0)) * 1000 : 0;
}

/**
 * The service line: the systemd service `lkup`, and, while it runs, what the lamp says about its
 * server. `justStarted`: the computer started a moment ago (`justBooted(uptime)`); a stopped service
 * is then explained as about to start, and still offers the Start button.
 */
export function serviceText(service: ServiceState, lamp: Lamp, justStarted = false): ServiceText {
  switch (service) {
    case "running":
      if (lamp === "grey") {
        return {
          tone: "warn",
          lit: true,
          title: t`Service “lkup”: starting…`,
          detail: t`The service is running, but the server has not answered yet. That takes a few seconds after a start.`,
          canStart: false,
          canStop: true,
        };
      }
      // Green is all well; red is running too, and the lamp's own text says what is wrong.
      return {
        tone: "run",
        lit: true,
        title: t`Service “lkup”: running`,
        detail: null,
        canStart: false,
        canStop: true,
      };
    case "starting":
      return {
        tone: "warn",
        lit: true,
        title: t`Service “lkup”: starting…`,
        detail: null,
        canStart: false,
        canStop: false,
      };
    case "stopping":
      return {
        tone: "warn",
        lit: true,
        title: t`Service “lkup”: stopping…`,
        detail: null,
        canStart: false,
        canStop: false,
      };
    case "stopped":
      return {
        tone: "stop",
        lit: true,
        title: t`Service “lkup”: stopped`,
        detail: justStarted
          ? t`The computer started a moment ago. The server starts with the computer and is usually up within a minute; this window checks again by itself.`
          : t`The system asks for your password once.`,
        canStart: true,
        canStop: false,
      };
    case "not_installed":
      return {
        tone: "stop",
        lit: true,
        title: t`Service “lkup”: not installed`,
        detail: t`Install the lkup-server package again.`,
        canStart: false,
        canStop: false,
      };
    case "unknown":
      return {
        tone: "warn",
        lit: false,
        title: t`Service “lkup”: state unknown`,
        detail: null,
        canStart: false,
        canStop: false,
      };
  }
}

/** One phrase per outcome of `start_service`. */
export function startOutcomeText(report: StartReport): OutcomeText {
  switch (report.outcome) {
    case "started":
      return { tone: "ok", text: t`Start requested; waiting for the server…` };
    case "already_running":
      return { tone: "calm", text: t`The service is already running.` };
    case "not_installed":
      return {
        tone: "error",
        text: t`The service “lkup” is not installed. Install the lkup-server package again.`,
      };
    case "declined":
      return {
        tone: "calm",
        text: t`Not started, nothing changed. The system prompt was declined.`,
      };
    case "not_authorized":
      return {
        tone: "error",
        text: t`Not started: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again, or run sudo systemctl start lkup in a terminal.`,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`systemd could not start the service.` };
      }
      const code = exitCodeText(report.exit_code);
      return { tone: "error", text: t`systemd could not start the service (code ${code}).` };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`The service did not report running in time. Look at it with systemctl status lkup, or try again.`,
      };
  }
}

/** One phrase per outcome of `stop_service`. */
export function stopOutcomeText(report: StopReport): OutcomeText {
  switch (report.outcome) {
    case "stopped":
      return {
        tone: "ok",
        text: t`The service is stopped. The phones cannot sync until it runs again; it starts by itself at the next boot.`,
      };
    case "already_stopped":
      return { tone: "calm", text: t`The service is already stopped.` };
    case "not_installed":
      return {
        tone: "error",
        text: t`The service “lkup” is not installed. Install the lkup-server package again.`,
      };
    case "declined":
      return {
        tone: "calm",
        text: t`Not stopped, nothing changed. The system prompt was declined.`,
      };
    case "not_authorized":
      return {
        tone: "error",
        text: t`Not stopped: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again, or run sudo systemctl stop lkup in a terminal.`,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`systemd could not stop the service.` };
      }
      const code = exitCodeText(report.exit_code);
      return { tone: "error", text: t`systemd could not stop the service (code ${code}).` };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`The service did not stop in time. Look at it with systemctl status lkup, or try again.`,
      };
  }
}

/** What the log box says instead of lines; null when there are lines to show. */
export interface LogText {
  tone: OutcomeTone;
  text: string;
  /** The elevated read is offered: the journal answered with nothing as this account. */
  offerElevated: boolean;
}

/** One phrase per outcome of `service_log` without lines; null for `read`. */
export function logOutcomeText(report: LogReport): LogText | null {
  switch (report.outcome) {
    case "read":
      return null;
    case "empty":
      return report.elevated
        ? {
            tone: "calm",
            text: t`The journal has no lines for the service “lkup”: it has not run since the journal began.`,
            offerElevated: false,
          }
        : {
            tone: "calm",
            text: t`The journal shows no lines to this account. Read it with the system prompt, or add yourself to the systemd-journal group.`,
            offerElevated: true,
          };
    case "declined":
      return {
        tone: "calm",
        text: t`Nothing read: the system prompt was declined.`,
        offerElevated: true,
      };
    case "not_authorized":
      return {
        tone: "error",
        text: t`Nothing read: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again, or run sudo journalctl -u lkup in a terminal.`,
        offerElevated: false,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`journalctl could not read the log.`, offerElevated: false };
      }
      const code = exitCodeText(report.exit_code);
      return {
        tone: "error",
        text: t`journalctl could not read the log (code ${code}).`,
        offerElevated: false,
      };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`journalctl did not answer in time. Run sudo journalctl -u lkup in a terminal.`,
        offerElevated: false,
      };
  }
}

// ---- the port ----

export const MIN_PORT = 1;
export const MAX_PORT = 65535;

export type PortProblem = "empty" | "not_a_number" | "out_of_range";

/** What is wrong with the text of the port field; null when it is a port. */
export function portProblem(text: string): PortProblem | null {
  const value = text.trim();
  if (value === "") return "empty";
  if (!/^\d+$/.test(value)) return "not_a_number";
  const port = Number(value);
  return port < MIN_PORT || port > MAX_PORT ? "out_of_range" : null;
}

/** The port in the field: a whole number from 1 to 65535, else null. */
export function parsePort(text: string): number | null {
  return portProblem(text) === null ? Number(text.trim()) : null;
}

export function portProblemText(problem: PortProblem): string {
  switch (problem) {
    case "empty":
      return t`Enter the port the service listens on.`;
    case "not_a_number":
      return t`The port is a whole number: digits only.`;
    case "out_of_range":
      return t`The port must be from ${MIN_PORT} to ${MAX_PORT}.`;
  }
}
