import { t } from "@lingui/core/macro";
import type { HealthState, Lamp } from "./health.ts";

// The words for the Windows service, the OS trust store and the two settings of the window (contracts
// §129, W4): pure functions from what the Rust shell reports (src-tauri `service.rs`, `trust.rs`,
// `autostart.rs`) to a lamp, a title and a detail, so every outcome has a phrase and a test.

// ---- what the shell reports ----

/** The state of the Windows service `lkup`; `unknown` when Windows would not say. */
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
  | "failed"
  | "timed_out";

/** The answer of `start_service` (`sc start lkup`, elevated; `declined`: the person said No in UAC). */
export interface StartReport {
  outcome: StartOutcome;
  exit_code: number | null;
  service: ServiceState;
}

export type TrustOutcome =
  | "trusted"
  | "not_trusted_yet"
  | "added_unchecked"
  | "declined"
  | "failed"
  | "timed_out"
  | "mismatch"
  | "not_pinned"
  | "unreachable"
  | "write_failed";

/** The answer of `trust_in_os` (`certutil -addstore Root`, elevated). */
export interface TrustReport {
  outcome: TrustOutcome;
  /** Windows' certificate store accepts the server after the attempt; null when it could not be checked. */
  trusted_in_os: boolean | null;
  exit_code: number | null;
}

/** The answer of `app_prefs`, `set_port` and `set_autostart`. */
export interface AppPrefs {
  port: number;
  default_port: number;
  /** The actual state of the HKCU Run entry. */
  autostart: boolean;
  /** A development build: the switch is disabled. */
  autostart_locked: boolean;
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

/** The lamp is green and the pinned CA is the one the server names: what the elevated `certutil` adds. */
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
 * `certutil` adds the CA only after that check, so a mismatch is a warning without a button.
 */
export function certificateStatus(trusted: boolean | null, health: HealthState): CertificateStatus {
  if (trusted === true) {
    return {
      tone: "run",
      lit: true,
      title: t`Trusted: Windows accepts the server's certificate, so the browsers on this PC will not warn.`,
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
      ? t`The installer normally adds the certificate to Windows; here that did not work out. Adding it takes one Windows prompt.`
      : t`The installer normally adds the certificate to Windows; here that did not work out. The button appears once the server answers and its certificate is pinned.`,
    canTrust,
  };
}

/** One phrase per outcome of `trust_in_os`. */
export function trustOutcomeText(report: TrustReport): OutcomeText {
  switch (report.outcome) {
    case "trusted":
      return { tone: "ok", text: t`Done: this PC's browsers now trust the server's certificate.` };
    case "declined":
      return {
        tone: "calm",
        text: t`Not trusted yet, nothing changed. The Windows prompt was declined.`,
      };
    case "not_trusted_yet":
      return {
        tone: "error",
        text: t`The certificate was added, but Windows still does not accept the server's certificate. Check again in a moment.`,
      };
    case "added_unchecked":
      return {
        tone: "calm",
        text: t`The certificate was added, but the server stopped answering, so it could not be tested again. Check the lamp, then look at this step again.`,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`Windows could not add the certificate.` };
      }
      const code = exitCodeText(report.exit_code);
      return { tone: "error", text: t`Windows could not add the certificate (code ${code}).` };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`Windows did not finish adding the certificate in time. Check this step again before trying once more.`,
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
    case "write_failed":
      return {
        tone: "error",
        text: t`The certificate could not be saved to a file on this PC. Nothing was added.`,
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
}

/**
 * For this long after Windows starts, a stopped service is "about to start" rather than a problem:
 * the service starts with Windows, about 12 s after boot, and the Assistant itself autostarts about
 * 35-40 s after boot (contracts §133, §134).
 */
export const JUST_BOOTED_S = 180;

/** Windows started less than `JUST_BOOTED_S` seconds ago. An uptime that is not known counts as no. */
export function justBooted(uptimeSeconds: number | null): boolean {
  return uptimeSeconds !== null && uptimeSeconds >= 0 && uptimeSeconds < JUST_BOOTED_S;
}

/**
 * How long the PC still counts as just started, in ms, for an uptime read now; 0 when it no longer
 * does (or is not known). The window reads the uptime once at launch and lets this much time pass:
 * the uptime then is the one at launch plus the time since.
 */
export function justBootedForMs(uptimeSeconds: number | null): number {
  return justBooted(uptimeSeconds) ? (JUST_BOOTED_S - (uptimeSeconds ?? 0)) * 1000 : 0;
}

/**
 * The service line: the Windows service `lkup`, and, while it runs, what the lamp says about its
 * server. `justStarted`: Windows started a moment ago (`justBooted(uptime)`); a stopped service is
 * then explained as about to start, and still offers the Start button.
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
        };
      }
      // Green is all well; red is running too, and the lamp's own text says what is wrong.
      return {
        tone: "run",
        lit: true,
        title: t`Service “lkup”: running`,
        detail: null,
        canStart: false,
      };
    case "starting":
      return {
        tone: "warn",
        lit: true,
        title: t`Service “lkup”: starting…`,
        detail: null,
        canStart: false,
      };
    case "stopping":
      return {
        tone: "warn",
        lit: true,
        title: t`Service “lkup”: stopping…`,
        detail: null,
        canStart: false,
      };
    case "stopped":
      return {
        tone: "stop",
        lit: true,
        title: t`Service “lkup”: stopped`,
        detail: justStarted
          ? t`Windows started a moment ago. The server starts with Windows and is usually up within a minute; this window checks again by itself.`
          : t`Windows asks for permission once.`,
        canStart: true,
      };
    case "not_installed":
      return {
        tone: "stop",
        lit: true,
        title: t`Service “lkup”: not installed`,
        detail: t`Run the LineKeeper Up installer again.`,
        canStart: false,
      };
    case "unknown":
      return {
        tone: "warn",
        lit: false,
        title: t`Service “lkup”: state unknown`,
        detail: null,
        canStart: false,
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
        text: t`The service “lkup” is not installed. Run the LineKeeper Up installer again.`,
      };
    case "declined":
      return {
        tone: "calm",
        text: t`Not started, nothing changed. The Windows prompt was declined.`,
      };
    case "failed": {
      if (report.exit_code === null) {
        return { tone: "error", text: t`Windows could not start the service.` };
      }
      const code = exitCodeText(report.exit_code);
      return { tone: "error", text: t`Windows could not start the service (code ${code}).` };
    }
    case "timed_out":
      return {
        tone: "error",
        text: t`The service did not report running in time. Look at it in Services, or try again.`,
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
