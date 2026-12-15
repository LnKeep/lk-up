// The push request the plant server sends (`POST /v1/push`, contracts §179.4 and §179.5), its
// validation, and what a platform's sender answers. Nothing here keeps or logs a value.

export type Platform = "ios" | "android";
export type Environment = "production" | "sandbox";

export interface Alert {
  title: string;
  body: string;
}

export interface PushRequest {
  platform: Platform;
  /** iOS only: which APNs host. Android ignores it. */
  environment: Environment;
  token: string;
  /** The identifier the notice shares on the phone (APNs `apns-collapse-id`, FCM tag). */
  collapse_id: string;
  /** Unix seconds: the notice is useless after this (APNs `apns-expiration`, FCM `ttl`). */
  expires_at: number;
  alert: Alert;
  data: Record<string, string>;
}

/** What APNs or FCM said, as the relay answers it. `status` is the upstream's, null for no answer. */
export type UpstreamResult =
  | { result: "ok"; status: number }
  | { result: "token_invalid"; status: number }
  | { result: "retry"; status: number | null; retry_after_s?: number };

export interface PushSender {
  /** One upstream call (a token refresh aside); never throws for an upstream's answer. */
  send(request: PushRequest): Promise<UpstreamResult>;
}

/** A body over this is refused with `413` (contracts §179.5). */
export const BODY_MAX_BYTES = 8 * 1024;

// The token formats of contracts §179.2: the same checks as the plant's, because an iOS token ends
// up in a URL path (`/3/device/<token>`).
const IOS_TOKEN_RE = /^[0-9a-f]{64,200}$/;
const ANDROID_TOKEN_RE = /^[A-Za-z0-9_:.-]{32,4096}$/;
/** `apns-collapse-id` is at most 64 bytes. */
const COLLAPSE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DATA_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const TITLE_MAX = 2000;
const BODY_MAX = 4000;
const DATA_KEYS_MAX = 16;
const DATA_VALUE_MAX = 2048;

export type Parsed = { ok: true; request: PushRequest } | { ok: false; field: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks the body of `POST /v1/push`; a refusal names the field, never its value. */
export function parsePushRequest(raw: unknown): Parsed {
  if (!isRecord(raw)) return { ok: false, field: "body" };
  const { platform, environment, token, collapse_id, expires_at, alert, data } = raw;
  if (platform !== "ios" && platform !== "android") return { ok: false, field: "platform" };
  if (environment !== undefined && environment !== "production" && environment !== "sandbox") {
    return { ok: false, field: "environment" };
  }
  const tokenRe = platform === "ios" ? IOS_TOKEN_RE : ANDROID_TOKEN_RE;
  if (typeof token !== "string" || !tokenRe.test(token)) return { ok: false, field: "token" };
  if (typeof collapse_id !== "string" || !COLLAPSE_ID_RE.test(collapse_id)) {
    return { ok: false, field: "collapse_id" };
  }
  if (typeof expires_at !== "number" || !Number.isSafeInteger(expires_at) || expires_at <= 0) {
    return { ok: false, field: "expires_at" };
  }
  if (!isRecord(alert)) return { ok: false, field: "alert" };
  if (typeof alert.title !== "string" || alert.title.length > TITLE_MAX) {
    return { ok: false, field: "alert.title" };
  }
  if (typeof alert.body !== "string" || alert.body.length > BODY_MAX) {
    return { ok: false, field: "alert.body" };
  }
  const entries = data === undefined ? [] : isRecord(data) ? Object.entries(data) : null;
  if (entries === null || entries.length > DATA_KEYS_MAX) return { ok: false, field: "data" };
  const fields: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!DATA_KEY_RE.test(key) || typeof value !== "string" || value.length > DATA_VALUE_MAX) {
      return { ok: false, field: "data" };
    }
    fields[key] = value;
  }
  return {
    ok: true,
    request: {
      platform,
      environment: environment === "sandbox" ? "sandbox" : "production",
      token,
      collapse_id,
      expires_at,
      alert: { title: alert.title, body: alert.body },
      data: fields,
    },
  };
}

export const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

/** The first `n` code points of `text` and an ellipsis (nothing is cut when it all fits). */
function cut(text: string, n: number): string {
  const points = Array.from(text);
  return points.length <= n ? text : `${points.slice(0, n).join("")}…`;
}

/**
 * The alert shortened until `size(alert)` is at most `limit` bytes — APNs and FCM refuse a payload over
 * 4 KiB, and a notice that arrives cut is better than one that never does. The body goes first, then
 * the title; an ellipsis marks a cut, and a code point is never split.
 */
export function fitAlert(alert: Alert, size: (a: Alert) => number, limit: number): Alert {
  if (size(alert) <= limit) return alert;
  const shrink = (text: string, build: (t: string) => Alert): string => {
    // The longest cut that fits, by bisection on the number of code points (the size only grows).
    let lo = 0;
    let hi = Array.from(text).length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(build(cut(text, mid))) <= limit) lo = mid;
      else hi = mid - 1;
    }
    return cut(text, lo);
  };
  const body = shrink(alert.body, (b) => ({ title: alert.title, body: b }));
  if (size({ title: alert.title, body }) <= limit) return { title: alert.title, body };
  return { title: shrink(alert.title, (t) => ({ title: t, body: "" })), body: "" };
}
