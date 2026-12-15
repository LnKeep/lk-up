// The phone's notification service, from the app's side (contracts §178.1 (k), (l), §180.3): the Android
// shell runs a foreground service, the iPhone a notification extension on the plant's Wi-Fi, each holding
// `GET /api/notify/stream` while the app is closed, with a phone token the app mints after sign-in
// (`POST /api/session/notifications/phone-token`, §174.1 (c)). This file is the logic around the plugin,
// React-free and injectable: minting and revoking the token, the plant's name for the persistent
// notification, the rules for starting (`ensureNotifyService` — on the iPhone no token is minted for a build
// that cannot run the extension) and the one-time question about the battery. The shell component that
// calls it is `shell/NotifyService.tsx`.

import {
  hasNotifyService,
  hasPushRegistration,
  type NotifyServiceStart,
  type NotifyServiceStatus,
  notifyServiceStatus,
  startNotifyService,
  stopNotifyService,
} from "@lkup/mobile";
import { fetchWithTimeout, REQUEST_TIMEOUT_MS } from "../sync/transport.ts";
import { releasePushDevice } from "./push-register.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

export const PHONE_TOKEN_PATH = "/api/session/notifications/phone-token";

/** The sign-out waits this long for the server to revoke the phone token, and then goes on. */
export const REVOKE_WAIT_MS = 2_000;

/** `localStorage`: the question about the battery was asked on this phone (any answer). */
export const BATTERY_ASKED_KEY = "lkup.notify.battery_asked";

export type MintResult =
  | { kind: "ok"; token: string }
  /** The server said no: 404 an older server, 403 a station, 409 no membership, 429 too many. */
  | { kind: "refused"; status: number }
  /** No answer: no network, a timeout. */
  | { kind: "offline" };

/** `POST /api/session/notifications/phone-token` → `201 { token }`, shown once (§174.1 (c)). */
export async function mintPhoneToken(fetchFn: typeof fetch = fetch): Promise<MintResult> {
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchFn,
      apiUrl(PHONE_TOKEN_PATH),
      { method: "POST", headers: authHeaders(), cache: "no-store" },
      REQUEST_TIMEOUT_MS,
    );
  } catch {
    return { kind: "offline" };
  }
  if (res.status !== 201) return { kind: "refused", status: res.status };
  try {
    const body: unknown = await res.json();
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token === "string" && token.startsWith("lkup_")) return { kind: "ok", token };
  } catch {
    // an unreadable body is no token
  }
  return { kind: "refused", status: res.status };
}

/** `DELETE …/phone-token`: this device's token ends. Never throws; gives up after [timeoutMs]. */
export async function revokePhoneToken(
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = REVOKE_WAIT_MS,
): Promise<void> {
  try {
    await fetchWithTimeout(
      fetchFn,
      apiUrl(PHONE_TOKEN_PATH),
      { method: "DELETE", headers: authHeaders(), cache: "no-store" },
      timeoutMs,
    );
  } catch {
    // The token ends with the session in any case (§174.1 (c)).
  }
}

/**
 * Sign-out on a phone: the service ends and forgets its token (on the iPhone also the notification
 * extension's configuration, its group and its keychain item), then the server is told (before the session
 * goes) to end the phone token and, on an iPhone, to forget the push registration (contracts §180.3, §180.4).
 * Nothing anywhere else.
 */
export async function releaseNotifyService(): Promise<void> {
  if (hasNotifyService()) {
    try {
      await stopNotifyService();
    } catch {
      // the service may be gone already
    }
  }
  // Both requests wait 2 s at most; asked together, the sign-out waits for the slower one, not both.
  await Promise.all([
    hasNotifyService() ? revokePhoneToken() : undefined,
    hasPushRegistration() ? releasePushDevice() : undefined,
  ]);
}

/**
 * The name «LK Up connected to <plant>» shows: the organization's, else the first site's by name,
 * else nothing (the notification then says «LK Up connected»).
 */
export function plantNameOf(
  organization: string | null | undefined,
  siteNames: readonly string[],
): string {
  const org = organization?.trim();
  if (org) return org;
  const sites = siteNames
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .sort((a, b) => a.localeCompare(b));
  return sites[0] ?? "";
}

/** The two things `ensureNotifyService` needs from the service. */
export interface NotifyServicePort {
  status(): Promise<NotifyServiceStatus>;
  start(options: NotifyServiceStart): Promise<NotifyServiceStatus>;
}

/** The service as the app has it: the plugin through its facade. */
export const nativeNotifyService: NotifyServicePort = {
  status: notifyServiceStatus,
  start: startNotifyService,
};

export interface EnsureInput {
  port: NotifyServicePort;
  /** Asks for the notification permission once (the OS remembers); true when granted. */
  allowed(): Promise<boolean>;
  mint(): Promise<MintResult>;
  /** The server's https address as the app uses it. */
  url: string;
  /** The signed-in person: a stored token is used again only for the same person on the same server. */
  person: string;
  plantName: string;
  /** The Wi-Fi networks of the person's sites (§177): the iPhone's extension starts on them; Android ignores them. */
  ssids?: readonly string[];
  /** False once the caller moved on (signed out, another person): nothing is started then. */
  current?(): boolean;
}

export type EnsureResult =
  | { kind: "no_permission" }
  /** iPhone: this build cannot run local push (no entitlement yet). No token was minted, nothing is shown. */
  | { kind: "unavailable" }
  /** The stored token was used; no request was made. */
  | { kind: "resumed"; status: NotifyServiceStatus }
  | { kind: "started"; status: NotifyServiceStatus }
  | { kind: "refused"; status: number }
  | { kind: "offline" }
  | { kind: "cancelled" };

/**
 * Makes sure the service runs for this person on this server (contracts §178.1 (k), §180.3). Without the
 * permission to notify nothing starts (a connection nobody would see is only a drain). A token
 * stored for the same person and server is used again — also after the service stopped for a reason
 * but `token_gone`, which dropped the token — else one is minted.
 *
 * The iPhone first saves the extension's configuration with a `start` that carries no token, and mints
 * only when that did not come back `unavailable` (a build without the entitlement, every build until
 * switch L): otherwise every return to the front would mint, run into the limit of five mints in ten
 * minutes and revoke the previous token. A service already known to be `unavailable` is not asked again.
 */
export async function ensureNotifyService(input: EnsureInput): Promise<EnsureResult> {
  const current = input.current ?? (() => true);
  if (!(await input.allowed())) return { kind: "no_permission" };
  if (!current()) return { kind: "cancelled" };
  const before = await input.port.status();
  if (!current()) return { kind: "cancelled" };
  if (before.state === "unavailable") return { kind: "unavailable" };
  const base = {
    url: input.url,
    plantName: input.plantName,
    person: input.person,
    ...(input.ssids === undefined ? {} : { ssids: input.ssids }),
  };
  if (before.hasToken && before.url === input.url && before.person === input.person) {
    const status = await input.port.start(base);
    return status.state === "unavailable" ? { kind: "unavailable" } : { kind: "resumed", status };
  }
  if (before.platform === "ios") {
    const probe = await input.port.start(base);
    if (!current()) return { kind: "cancelled" };
    if (probe.state === "unavailable") return { kind: "unavailable" };
  }
  const minted = await input.mint();
  if (!current()) return { kind: "cancelled" };
  if (minted.kind === "offline") return { kind: "offline" };
  if (minted.kind === "refused") return { kind: "refused", status: minted.status };
  const status = await input.port.start({ ...base, token: minted.token });
  return status.state === "unavailable" ? { kind: "unavailable" } : { kind: "started", status };
}

export function batteryAsked(): boolean {
  try {
    return globalThis.localStorage?.getItem(BATTERY_ASKED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markBatteryAsked(): void {
  try {
    globalThis.localStorage?.setItem(BATTERY_ASKED_KEY, "1");
  } catch {
    // Storage blocked: the question may come once more.
  }
}

/**
 * The one-time question about the battery (contracts §178.1 (l)): only while the service runs, when
 * the phone still limits the app, and never once it was asked.
 */
export function shouldAskBattery(status: NotifyServiceStatus, asked: boolean): boolean {
  const running =
    status.state === "connecting" ||
    status.state === "connected" ||
    status.state === "reconnecting";
  return running && !status.batteryExempt && !asked;
}
