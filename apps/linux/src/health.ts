import { t } from "@lingui/core/macro";

// The lamp state the Rust shell derives from `GET /api/health` (src-tauri/src/health.rs) and hands
// to the window through the `health_state` command and the `health` event. The lamp itself lives in
// the tray; this module only puts words to it (contracts §129, Tray and "Trust for the app's own
// calls").

/** green: answers with the expected instance and the pinned CA; grey: no answer; red: TLS, another instance or CA. */
export type Lamp = "green" | "grey" | "red";

export type HealthReason =
  | "checking"
  | "ok"
  | "unreachable"
  | "tls"
  | "instance_changed"
  | "bad_response"
  | "pin_mismatch"
  | "fingerprint_changed";

export interface HealthState {
  lamp: Lamp;
  reason: HealthReason;
  /** The server's version from the last good answer, else null. */
  version: string | null;
  /** The instance id from the last good answer, else null. */
  instance_id: string | null;
  /** The CA fingerprint the server names (`/api/health`), else null. */
  fingerprint: string | null;
  /** The CA fingerprint the app pinned on its first run, null until then. */
  pinned: string | null;
  /** The error text for the person, else null. */
  detail: string | null;
  /** Unix ms of the last check, null before the first one. */
  checked_at: number | null;
  /** The journal's high-water mark from the last good answer, else null. */
  seq_high: number | null;
  /** How far the journal has been exported, else null. */
  journal_exported_seq: number | null;
  /** Unix ms of the last journal export; null = never exported, or not known yet. */
  journal_exported_at: number | null;
}

/** The state before the shell has answered: a grey lamp, nothing known. */
export const CHECKING: HealthState = {
  lamp: "grey",
  reason: "checking",
  version: null,
  instance_id: null,
  fingerprint: null,
  pinned: null,
  detail: null,
  checked_at: null,
  seq_high: null,
  journal_exported_seq: null,
  journal_exported_at: null,
};

export interface StatusText {
  title: string;
  detail: string | null;
}

/** The `@lkup/ui` lamp for a tray lamp: green runs, red stops, grey waits. */
export function lampState(lamp: Lamp): "run" | "stop" | "warn" {
  return lamp === "green" ? "run" : lamp === "red" ? "stop" : "warn";
}

/** The two lines under the lamp in the window. */
export function statusText(state: HealthState): StatusText {
  switch (state.reason) {
    case "checking":
      return { title: t`Checking the server…`, detail: null };
    case "ok": {
      const version = state.version ?? "?";
      const instance = shortId(state.instance_id);
      return {
        title: t`Server: running`,
        detail: t`LineKeeper Up ${version} · instance ${instance}`,
      };
    }
    case "unreachable":
      return {
        title: t`Server: not answering`,
        detail: t`The LineKeeper Up service is not running or does not answer on its port.`,
      };
    case "tls":
      return {
        title: t`Server: certificate not trusted`,
        detail: t`The server's certificate is not signed by the CA this app pinned on its first run. If you reinstalled LineKeeper Up on this PC on purpose, use “Forget this server…” below.`,
      };
    case "instance_changed": {
      const instance = shortId(state.instance_id);
      return {
        title: t`Server: a different instance`,
        detail: t`The server answering is not the one this PC was set up with (instance ${instance}). If you reinstalled LineKeeper Up on this PC on purpose, use “Forget this server…” below.`,
      };
    }
    case "bad_response":
      return {
        title: t`Server: unexpected answer`,
        detail: state.detail ?? t`The server answered, but not like LineKeeper Up.`,
      };
    case "pin_mismatch":
      return {
        title: t`Server: certificate does not match`,
        detail: t`The certificate the server hands out is not the one its fingerprint names. Nothing was pinned; the server may not be LineKeeper Up.`,
      };
    case "fingerprint_changed":
      return {
        title: t`Server: certificate changed`,
        detail: t`The server names a CA other than the one this app pinned. The pin was kept. If you reinstalled LineKeeper Up on this PC on purpose, use “Forget this server…” below.`,
      };
  }
}

/**
 * "Forget this server…" is offered when the server answering is not the one this app was set up
 * with: its certificate is not signed by the pinned CA, its instance id is another, or it names
 * another CA (contracts §134, §199). In every other state there is nothing to forget. The same three
 * reasons let the shell forget by itself when the app is started with `--invite` (`forget.rs`).
 */
export function canForgetServer(state: Pick<HealthState, "reason">): boolean {
  return (
    state.reason === "tls" ||
    state.reason === "instance_changed" ||
    state.reason === "fingerprint_changed"
  );
}

export type TrustTone = "pinned" | "pending" | "mismatch";

export interface TrustText {
  tone: TrustTone;
  /** The pinned fingerprint, or the one the server names while nothing is pinned yet. */
  fingerprint: string | null;
  /** The server's fingerprint when it differs from the pinned one, else null. */
  observed: string | null;
  label: string;
}

/** The trust line: what the app pinned and whether the server still matches it. */
export function trustText(state: HealthState): TrustText {
  if (state.pinned === null) {
    return {
      tone: state.reason === "pin_mismatch" ? "mismatch" : "pending",
      fingerprint: state.fingerprint,
      observed: null,
      label:
        state.reason === "pin_mismatch"
          ? t`Not pinned: the server's certificate and its fingerprint disagree`
          : t`Not pinned yet: waiting for the server's certificate`,
    };
  }
  if (state.fingerprint !== null && state.fingerprint !== state.pinned) {
    return {
      tone: "mismatch",
      fingerprint: state.pinned,
      observed: state.fingerprint,
      label: t`The server names another CA`,
    };
  }
  return {
    tone: "pinned",
    fingerprint: state.pinned,
    observed: null,
    label: t`Pinned on the first run; only this CA is trusted`,
  };
}

/** The first eight characters of an instance id, enough to tell two apart on a screen. */
export function shortId(id: string | null): string {
  return id === null ? "?" : id.slice(0, 8);
}
