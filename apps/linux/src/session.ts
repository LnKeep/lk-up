import { t } from "@lingui/core/macro";

// The session as the Rust shell reports it (src-tauri/src/lib.rs `SessionState`), through the
// `session_state` command and the `session` event, and the words the window puts to it
// (contracts §129, "Pairing and session"; §197).

export type SessionPhase = "waiting" | "needs_invite" | "pairing" | "paired";

export interface SessionState {
  phase: SessionPhase;
  person_id: string | null;
  role: string | null;
  node_id: string | null;
  /** "Linux PC · <hostname>", what the server shows for this node. */
  label: string;
  /** Why the last pairing failed (`invite_invalid`, `transport: …`), else null. */
  error: string | null;
  /** The server's refusal of the stored token (`node_revoked`, `unauthorized`…), else null. */
  refused: string | null;
}

export const WAITING: SessionState = {
  phase: "waiting",
  person_id: null,
  role: null,
  node_id: null,
  label: "",
  error: null,
  refused: null,
};

/** An invite code: eight base32 characters, written `XXXX-XXXX` (contracts §2.1). */
const INVITE_CODE = /^[A-Z2-7]{8}$/;

/**
 * `XXXX-XXXX` from what a person typed (spaces dropped, upper case, the dash optional on input),
 * or null when it is not an invite code — the phone's `normalizeInviteCode`.
 */
export function normalizeInviteCode(text: string | null | undefined): string | null {
  const compact = (text ?? "").replace(/[\s-]+/g, "").toUpperCase();
  if (!INVITE_CODE.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

export interface SessionText {
  title: string;
  detail: string | null;
}

/** The session line: paired as whom, or why the invite field shows. */
export function sessionText(state: SessionState): SessionText {
  switch (state.phase) {
    case "waiting":
      return { title: t`Waiting for the server`, detail: null };
    case "pairing":
      return { title: t`Pairing…`, detail: null };
    case "paired": {
      const role = state.role ?? "?";
      return {
        title: t`Paired as ${role}`,
        detail: t`This PC is the node “${state.label}” of the plant.`,
      };
    }
    case "needs_invite":
      return {
        title: t`Not paired`,
        detail: refusalText(state.refused) ?? errorText(state.error),
      };
  }
}

/** Why the server refused the stored session, in words; null without a refusal. */
export function refusalText(refused: string | null): string | null {
  if (refused === null) return null;
  const code = refused.split(":")[0];
  switch (code) {
    case "node_revoked":
      return t`The server revoked this PC's access. Enter a new invite to pair again with a fresh key.`;
    case "node_forgotten":
      return t`The server forgot this PC. Enter a new invite to pair again with a fresh key.`;
    case "node_key_mismatch":
      return t`The server knows this node under another key. Enter a new invite to pair again with a fresh key.`;
    default:
      return t`The server no longer accepts this PC's session (${refused}). Enter a new invite to pair again.`;
  }
}

/** Why the last pairing failed, in words; null without a failure. */
export function errorText(error: string | null): string | null {
  if (error === null) return null;
  const code = error.split(":")[0];
  switch (code) {
    case "invite_malformed":
      return t`That is not an invite code: eight letters or digits, as XXXX-XXXX.`;
    case "invite_invalid":
      return t`The invite is not valid any more: it was used, expired or mistyped. Ask for a new one.`;
    case "client_too_old":
      return t`The server wants a newer Assistant. Update the Assistant and try again.`;
    case "transport":
      return t`The server could not be reached. Check the lamp and try again.`;
    // "Read the first invite" (contracts §197).
    case "declined":
      return t`Nothing changed: the system prompt was declined.`;
    case "not_authorized":
      return t`Nothing changed: the system did not ask for a password or did not accept it. This happens when no password prompt can be shown to this app, for example when the Assistant was not started from the desktop. Quit the Assistant, start it again from the applications menu and try again.`;
    case "no_invite":
      return t`No unused first invite on this PC: the administrator already signed in. Ask for an invite under Settings → People in the web app.`;
    case "timed_out":
      return t`The system prompt did not finish in time. Try again.`;
    case "busy":
      return t`Another system prompt is still open. Answer it first.`;
    default:
      return t`Pairing failed (${error}).`;
  }
}
