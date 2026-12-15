// APNs, token-based (contracts §179.5): a provider token (JWT ES256 signed with the `.p8` key, key id
// and team id) and one HTTP/2 request per push to `api.push.apple.com` (`api.sandbox.push.apple.com`
// for a sandbox build).
//
// HTTP/2 is `node:http2`, not `fetch`: APNs speaks HTTP/2 only, and Bun 1.3.12's `fetch` speaks
// HTTP/1.1 only — against the real sandbox host it fails with `Malformed_HTTP_Response` (checked
// 2026-10-23; curl --http2 gets a 403 from the same host). `node:http2` works under Bun, over TLS
// and as plain-text HTTP/2 (h2c) to a fake, which is how the tests reach it.

import http2 from "node:http2";
import { importSigningKey, signJwt } from "./jwt.ts";
import {
  type Alert,
  byteLength,
  fitAlert,
  type PushRequest,
  type PushSender,
  type UpstreamResult,
} from "./request.ts";

export const APNS_PRODUCTION_ORIGIN = "https://api.push.apple.com";
export const APNS_SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com";
/** A provider token is reused up to 50 minutes; Apple refuses ones older than 60 and ones renewed more often than every 20. */
export const APNS_TOKEN_MAX_AGE_MS = 50 * 60 * 1000;
/** APNs refuses a payload over this. */
export const APNS_PAYLOAD_MAX_BYTES = 4096;
/** The relay's own wait for one APNs answer; the plant waits 10 s for the relay. */
export const APNS_TIMEOUT_MS = 8000;

export interface ApnsOptions {
  /** The `.p8` file's text (PKCS #8, `-----BEGIN PRIVATE KEY-----`). */
  keyPem: string;
  /** The key's 10-character id and the developer team's. */
  keyId: string;
  teamId: string;
  /** The `apns-topic`: the app's bundle id. */
  topic: string;
  /** The hosts; a test points both at a fake. */
  origins?: { production: string; sandbox: string };
  now?: () => number;
  timeoutMs?: number;
}

interface Answer {
  status: number;
  reason: string | null;
}

/** APNs' answer as the relay's: `410` and a token APNs does not know are `token_invalid`, else `retry`. */
export function mapApnsAnswer(status: number, reason: string | null): UpstreamResult {
  if (status === 200) return { result: "ok", status };
  if (
    status === 410 ||
    (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))
  ) {
    return { result: "token_invalid", status };
  }
  return { result: "retry", status };
}

export class ApnsClient implements PushSender {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly origins: { production: string; sandbox: string };
  private token: { jwt: string; madeAt: number } | null = null;
  private signing: Promise<string> | null = null;

  private constructor(
    private readonly opts: ApnsOptions,
    private readonly key: CryptoKey,
  ) {
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? APNS_TIMEOUT_MS;
    this.origins = opts.origins ?? {
      production: APNS_PRODUCTION_ORIGIN,
      sandbox: APNS_SANDBOX_ORIGIN,
    };
  }

  /** Imports the key now, so that a wrong file fails at start and not at the first push. */
  static async create(opts: ApnsOptions): Promise<ApnsClient> {
    return new ApnsClient(opts, await importSigningKey("ES256", opts.keyPem));
  }

  /** The provider token: reused until 50 minutes old; `rejected` is one APNs just refused as expired. */
  private async providerToken(rejected?: string): Promise<string> {
    const t = this.token;
    if (t && t.jwt !== rejected && this.now() - t.madeAt < APNS_TOKEN_MAX_AGE_MS) return t.jwt;
    if (!this.signing) {
      const madeAt = this.now();
      this.signing = signJwt(
        "ES256",
        this.key,
        { kid: this.opts.keyId },
        { iss: this.opts.teamId, iat: Math.floor(madeAt / 1000) },
      )
        .then((jwt) => {
          this.token = { jwt, madeAt };
          return jwt;
        })
        .finally(() => {
          this.signing = null;
        });
    }
    return this.signing;
  }

  async send(req: PushRequest): Promise<UpstreamResult> {
    const origin = req.environment === "sandbox" ? this.origins.sandbox : this.origins.production;
    const body = JSON.stringify(apnsBody(req));
    let rejected: string | undefined;
    // Two tries at most: the second only after `ExpiredProviderToken` and a fresh token.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let jwt: string;
      let answer: Answer;
      try {
        jwt = await this.providerToken(rejected);
        answer = await this.post(origin, req, jwt, body);
      } catch {
        return { result: "retry", status: null };
      }
      if (answer.status === 403 && answer.reason === "ExpiredProviderToken" && attempt === 0) {
        rejected = jwt;
        continue;
      }
      return mapApnsAnswer(answer.status, answer.reason);
    }
    return { result: "retry", status: 403 };
  }

  /** Closes the connections to APNs (shutdown, and the end of a test). */
  close(): void {
    for (const session of this.sessions.values()) session.destroy();
    this.sessions.clear();
  }

  private session(origin: string): http2.ClientHttp2Session {
    const known = this.sessions.get(origin);
    if (known && !known.closed && !known.destroyed) return known;
    const session = http2.connect(origin);
    const drop = () => {
      if (this.sessions.get(origin) === session) this.sessions.delete(origin);
    };
    // A dropped connection is replaced by the next push; nothing here may throw into the process.
    session.on("error", drop);
    session.on("close", drop);
    session.on("goaway", () => {
      drop();
      session.close();
    });
    this.sessions.set(origin, session);
    return session;
  }

  private post(origin: string, req: PushRequest, jwt: string, body: string): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      const session = this.session(origin);
      const stream = session.request({
        ":method": "POST",
        ":path": `/3/device/${req.token}`,
        authorization: `bearer ${jwt}`,
        "apns-topic": this.opts.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(req.expires_at),
        "apns-collapse-id": req.collapse_id,
        "content-type": "application/json",
      });
      let status = 0;
      const chunks: Buffer[] = [];
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      // An answer that never comes: this connection may be dead, so the next push opens a new one.
      const timer = setTimeout(
        () =>
          settle(() => {
            session.destroy();
            reject(new Error("timeout"));
          }),
        this.timeoutMs,
      );
      // A stream that ends without a `:status` (a connection that never came up, under Bun an `end`
      // with no response) is no answer.
      const answer = () =>
        settle(() =>
          status > 0
            ? resolve({ status, reason: reasonOf(Buffer.concat(chunks).toString("utf8")) })
            : reject(new Error("no response")),
        );
      stream.on("response", (headers) => {
        const code = Number(headers[":status"]);
        status = Number.isInteger(code) ? code : 0;
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", answer);
      stream.on("close", answer);
      stream.on("error", (err) => settle(() => reject(err)));
      stream.end(body);
    });
  }
}

/** `{ "reason": "BadDeviceToken" }` of an APNs error body. */
function reasonOf(text: string): string | null {
  try {
    const reason = (JSON.parse(text) as { reason?: unknown }).reason;
    return typeof reason === "string" ? reason : null;
  } catch {
    return null;
  }
}

/**
 * The APNs body of a push (contracts §179.5): the alert with the default sound and the plant's `data`
 * under `lkup`. No `content-available` (a woken sync cannot reach the plant from outside) and no
 * `mutable-content` (the app has no Notification Service Extension). Cut to 4 KiB.
 */
export function apnsBody(req: PushRequest): object {
  const build = (alert: Alert) => ({ aps: { alert, sound: "default" }, lkup: req.data });
  const alert = fitAlert(
    req.alert,
    (a) => byteLength(JSON.stringify(build(a))),
    APNS_PAYLOAD_MAX_BYTES,
  );
  return build(alert);
}
