// FCM HTTP v1 (contracts §179.5): a service-account JSON → a JWT (RS256) → an OAuth2 access token
// (cached to five minutes before it expires) → `POST /v1/projects/<project>/messages:send`. Plain
// `fetch`: Google's endpoints take HTTP/1.1.

import { importSigningKey, signJwt } from "./jwt.ts";
import {
  type Alert,
  byteLength,
  fitAlert,
  type PushRequest,
  type PushSender,
  type UpstreamResult,
} from "./request.ts";

export const FCM_ORIGIN = "https://fcm.googleapis.com";
export const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** The access token is renewed this long before it expires. */
export const FCM_TOKEN_MARGIN_MS = 5 * 60 * 1000;
/** FCM keeps a message at most four weeks. */
export const FCM_TTL_MAX_S = 28 * 24 * 60 * 60;
/** FCM refuses a message over this. */
export const FCM_PAYLOAD_MAX_BYTES = 4096;
export const FCM_TIMEOUT_MS = 8000;
/** A `Retry-After` is passed on up to the plant's own cap. */
const RETRY_AFTER_MAX_S = 300;

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface FcmOptions {
  account: ServiceAccount;
  /** Default: the global `fetch`. */
  fetch?: FetchLike;
  now?: () => number;
  /** A test points this at a fake. */
  origin?: string;
  timeoutMs?: number;
}

/** Why the access token could not be had; the relay answers `retry` and keeps the status. */
class TokenError extends Error {
  constructor(readonly status: number | null) {
    super("token");
  }
}

export class FcmClient implements PushSender {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly origin: string;
  private readonly timeoutMs: number;
  private token: { value: string; renewAt: number } | null = null;
  private fetching: Promise<string> | null = null;

  private constructor(
    private readonly account: ServiceAccount,
    private readonly key: CryptoKey,
    opts: FcmOptions,
  ) {
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.origin = opts.origin ?? FCM_ORIGIN;
    this.timeoutMs = opts.timeoutMs ?? FCM_TIMEOUT_MS;
  }

  /** Imports the key now, so that a wrong file fails at start and not at the first push. */
  static async create(opts: FcmOptions): Promise<FcmClient> {
    return new FcmClient(
      opts.account,
      await importSigningKey("RS256", opts.account.private_key),
      opts,
    );
  }

  /** The access token; `rejected` is one FCM just refused with 401. */
  private accessToken(rejected?: string): Promise<string> {
    const t = this.token;
    if (t && t.value !== rejected && this.now() < t.renewAt) return Promise.resolve(t.value);
    // One exchange at a time: the pushes that wait for it share the answer.
    this.fetching ??= this.exchange().finally(() => {
      this.fetching = null;
    });
    return this.fetching;
  }

  private async exchange(): Promise<string> {
    const iat = Math.floor(this.now() / 1000);
    const assertion = await signJwt(
      "RS256",
      this.key,
      { typ: "JWT" },
      {
        iss: this.account.client_email,
        scope: SCOPE,
        aud: this.account.token_uri,
        iat,
        exp: iat + 3600,
      },
    );
    let res: Response;
    try {
      res = await this.fetchFn(this.account.token_uri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new TokenError(null);
    }
    const json = (await res.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (res.status !== 200 || typeof json?.access_token !== "string") {
      throw new TokenError(res.status);
    }
    const lifeMs = (typeof json.expires_in === "number" ? json.expires_in : 3600) * 1000;
    this.token = {
      value: json.access_token,
      // Never "already stale": a very short lifetime still serves the push that asked for it.
      renewAt: this.now() + Math.max(lifeMs - FCM_TOKEN_MARGIN_MS, Math.floor(lifeMs / 2)),
    };
    return json.access_token;
  }

  async send(req: PushRequest): Promise<UpstreamResult> {
    const body = JSON.stringify({ message: fcmMessage(req, this.now()) });
    const url = `${this.origin}/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`;
    let rejected: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: Response;
      let access: string;
      try {
        access = await this.accessToken(rejected);
        res = await this.fetchFn(url, {
          method: "POST",
          headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        return { result: "retry", status: err instanceof TokenError ? err.status : null };
      }
      if (res.status === 401 && attempt === 0) {
        rejected = access;
        continue;
      }
      const json = await res.json().catch(() => null);
      return mapFcmAnswer(res.status, json, res.headers.get("retry-after"));
    }
    return { result: "retry", status: 401 };
  }
}

interface FcmError {
  status?: string;
  message?: string;
  details?: Array<{ errorCode?: string; fieldViolations?: Array<{ field?: string }> }>;
}

/**
 * FCM's answer as the relay's: `UNREGISTERED` (404), a token FCM calls invalid (400
 * `INVALID_ARGUMENT` about the token) and `SENDER_ID_MISMATCH` are `token_invalid`; 429, 5xx and
 * anything else are `retry`, with the `Retry-After` when FCM sent one.
 */
export function mapFcmAnswer(
  status: number,
  json: unknown,
  retryAfter: string | null,
): UpstreamResult {
  if (status === 200) return { result: "ok", status };
  const error = (json as { error?: FcmError } | null)?.error;
  const code = error?.details?.find((d) => typeof d.errorCode === "string")?.errorCode;
  if (status === 404 || code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH") {
    return { result: "token_invalid", status };
  }
  if (status === 400 && (code === "INVALID_ARGUMENT" || error?.status === "INVALID_ARGUMENT")) {
    const aboutToken =
      /registration token/i.test(error?.message ?? "") ||
      (error?.details ?? []).some((d) =>
        (d.fieldViolations ?? []).some((v) => /(^|\.)token$/.test(v.field ?? "")),
      );
    if (aboutToken) return { result: "token_invalid", status };
  }
  const secs = Number(retryAfter);
  const hint =
    retryAfter !== null && Number.isFinite(secs) && secs > 0
      ? { retry_after_s: Math.min(Math.ceil(secs), RETRY_AFTER_MAX_S) }
      : {};
  return { result: "retry", status, ...hint };
}

/**
 * The FCM message of a push (contracts §179.5): the notification, the plant's `data`, high priority,
 * a TTL of the time left until `expires_at`, and the collapse id as both `collapse_key` and the
 * notification's `tag`, so that a later notice of one id replaces the earlier one on the phone.
 */
export function fcmMessage(req: PushRequest, nowMs: number): object {
  const ttl = Math.min(Math.max(req.expires_at - Math.floor(nowMs / 1000), 0), FCM_TTL_MAX_S);
  const build = (notification: Alert) => ({
    token: req.token,
    notification,
    data: req.data,
    android: {
      priority: "HIGH",
      ttl: `${ttl}s`,
      collapse_key: req.collapse_id,
      notification: { tag: req.collapse_id },
    },
  });
  const notification = fitAlert(
    req.alert,
    (a) => byteLength(JSON.stringify({ message: build(a) })),
    FCM_PAYLOAD_MAX_BYTES,
  );
  return build(notification);
}
