// The iPhone's registration with the push relay, from the app's side (contracts §180.4, Next J.7d). After
// sign-in on the iPhone the plugin registers with APNs and hands the app a token; this file sends it to
// the plant server (`POST /api/session/push-device`, §179.2) once per launch and session, again when the
// token or the session changes, and takes it back at sign-out (`DELETE`). React-free and injectable; the
// shell component that calls it is `shell/NotifyService.tsx`. Nothing is posted when the build cannot
// register (`registerPush()` resolves `null` — every build until switch P) and nothing is shown either:
// the one line about it is in Settings → My notifications.

import {
  ensureLocalNotificationPermission,
  hasPushRegistration,
  type PushRegistration,
  registerPush,
} from "@lkup/mobile";
import { fetchWithTimeout, REQUEST_TIMEOUT_MS } from "../sync/transport.ts";
import { fetchHealth } from "./health.ts";
import { apiUrl } from "./server.ts";
import { authHeaders, getSessionToken } from "./session.ts";

export const PUSH_DEVICE_PATH = "/api/session/push-device";

/** The sign-out waits this long for the server to forget the registration, and then goes on. */
export const UNREGISTER_WAIT_MS = 2_000;

export type PostResult =
  | { kind: "ok" }
  /** The server said no: 404 an older server, 403 a station, 409 no membership, 429 too many, 400. */
  | { kind: "refused"; status: number }
  /** No answer: no network, a timeout. */
  | { kind: "offline" };

/** `POST /api/session/push-device { platform: "ios", token, environment }` → `204` (§179.2). */
export async function postPushDevice(
  reg: PushRegistration,
  fetchFn: typeof fetch = fetch,
): Promise<PostResult> {
  try {
    const res = await fetchWithTimeout(
      fetchFn,
      apiUrl(PUSH_DEVICE_PATH),
      {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "ios", token: reg.token, environment: reg.environment }),
        cache: "no-store",
      },
      REQUEST_TIMEOUT_MS,
    );
    return res.status === 204 ? { kind: "ok" } : { kind: "refused", status: res.status };
  } catch {
    return { kind: "offline" };
  }
}

/** `DELETE /api/session/push-device`: this device's registration ends. Never throws; gives up after [timeoutMs]. */
export async function deletePushDevice(
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = UNREGISTER_WAIT_MS,
): Promise<void> {
  try {
    await fetchWithTimeout(
      fetchFn,
      apiUrl(PUSH_DEVICE_PATH),
      { method: "DELETE", headers: authHeaders(), cache: "no-store" },
      timeoutMs,
    );
  } catch {
    // The registration ends with the session in any case (§179.1 (c)).
  }
}

/** What was accepted in this launch: the token, where it is valid, and the session it was sent with. */
let sent: { token: string; environment: string; session: string | null } | null = null;

/** Forgets what was sent, so the next registration is posted again (sign-out; tests). */
export function forgetPushRegistration(): void {
  sent = null;
}

export interface RegisterInput {
  /** Asks for the notification permission once (the OS remembers); true when granted. */
  allowed(): Promise<boolean>;
  /** The plugin: the APNs token, or null when this build cannot register. */
  register(): Promise<PushRegistration | null>;
  post(reg: PushRegistration): Promise<PostResult>;
  /** The session the registration lives with (a new session needs a new registration). */
  session(): string | null;
  /** False once the caller moved on (signed out, another person): nothing is posted then. */
  current?(): boolean;
}

export type RegisterResult =
  | { kind: "no_permission" }
  /** This build cannot register with APNs; nothing was posted. */
  | { kind: "unavailable" }
  | { kind: "registered"; token: string }
  /** The same token and session were already sent in this launch; no request was made. */
  | { kind: "unchanged" }
  | { kind: "refused"; status: number }
  | { kind: "offline" }
  | { kind: "cancelled" };

/**
 * Registers this phone with the plant server for push over the internet (contracts §180.4). After the
 * permission to notify, once per launch and session; again when the token (or its environment) changes.
 * A refusal or no network leaves nothing remembered, so the next sign-in tries again; `unavailable`
 * posts nothing.
 */
export async function registerPushDevice(input: RegisterInput): Promise<RegisterResult> {
  const current = input.current ?? (() => true);
  if (!(await input.allowed())) return { kind: "no_permission" };
  if (!current()) return { kind: "cancelled" };
  const reg = await input.register();
  if (!current()) return { kind: "cancelled" };
  if (reg === null) return { kind: "unavailable" };
  const session = input.session();
  if (
    sent !== null &&
    sent.token === reg.token &&
    sent.environment === reg.environment &&
    sent.session === session
  ) {
    return { kind: "unchanged" };
  }
  const posted = await input.post(reg);
  if (!current()) return { kind: "cancelled" };
  if (posted.kind === "offline") return { kind: "offline" };
  if (posted.kind === "refused") return { kind: "refused", status: posted.status };
  sent = { token: reg.token, environment: reg.environment, session };
  return { kind: "registered", token: reg.token };
}

/** The phone as the app has it: the plugin through its facade, the server through `fetch`. */
export const nativePushPort: Pick<RegisterInput, "allowed" | "register" | "post" | "session"> = {
  allowed: ensureLocalNotificationPermission,
  register: registerPush,
  post: (reg) => postPushDevice(reg),
  session: getSessionToken,
};

/** Sign-out on an iPhone: the server forgets the registration (two seconds at most) and so does the app. */
export async function releasePushDevice(): Promise<void> {
  if (!hasPushRegistration()) return;
  forgetPushRegistration();
  await deletePushDevice();
}

/**
 * Where a tap on a push goes (contracts §180.4): its `link` when the push names no server (`instanceId`
 * absent) or names this one, else Home — the link would mean nothing on the server the app now talks
 * to. When this server cannot be asked (no network away from the plant) the link is kept: the app has
 * one server, and a push for another reaches it only after the phone changed servers.
 */
export async function pushTapTarget(
  link: string,
  instanceId: string | undefined,
  ownInstanceId: () => Promise<string | null> = defaultInstanceId,
): Promise<string> {
  if (instanceId === undefined) return link;
  const own = await ownInstanceId().catch(() => null);
  return own !== null && own !== instanceId ? "/" : link;
}

/** A tap does not wait longer than this to learn which server the app talks to. */
export const INSTANCE_WAIT_MS = 3_000;

async function defaultInstanceId(): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), INSTANCE_WAIT_MS);
  try {
    return (await fetchHealth(abort.signal)).instance_id;
  } finally {
    clearTimeout(timer);
  }
}
