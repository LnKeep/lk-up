// The push relay's HTTP application (contracts §179.5): `GET /health`, `GET /v1/check`,
// `POST /v1/push`. Stateless — no disk, no database; the only memory is the two rate-limit counters.
// A push is one upstream call to APNs or FCM through the platform's sender; retries are the plant's.
// Logs say the kid, the platform, the result, the upstream status and the milliseconds, and never a
// token, a title, a body, the `data` or a key.

import { type Context, Hono } from "hono";
import { verifyKey } from "./relay-key.ts";
import {
  BODY_MAX_BYTES,
  byteLength,
  type Platform,
  type PushSender,
  parsePushRequest,
  type UpstreamResult,
} from "./request.ts";

/** Pushes one key may send in a minute. */
export const PUSHES_PER_MINUTE = 600;
/** Refused keys one address may present in ten minutes. */
export const REFUSED_KEYS_PER_WINDOW = 20;
export const REFUSED_WINDOW_MS = 10 * 60 * 1000;
/** Counters kept at most (keys and addresses); the longest-quiet are dropped first. */
const MAX_COUNTERS = 10_000;

export interface RelayOptions {
  secret: string;
  revoked: ReadonlySet<string>;
  /** The configured platforms; one without a sender is not offered. */
  senders: Partial<Record<Platform, PushSender>>;
  now?: () => number;
  log?: (line: string) => void;
  /** Who is calling, for the refused-key counter. Default: `CF-Connecting-IP`, else the socket's. */
  addressOf?: (c: Context) => string;
  limits?: { pushesPerMinute?: number; refusedKeys?: number; refusedWindowMs?: number };
}

/** A sliding window of hits per key, in memory; old keys are forgotten, the table is bounded. */
class Window {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly spanMs: number,
    private readonly now: () => number,
  ) {}

  /** Records a hit: 0 when it is within the limit, else the seconds until a slot frees (not recorded). */
  hit(key: string): number {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((at) => at + this.spanMs > t);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return Math.max(1, Math.ceil(((list[0] ?? t) + this.spanMs - t) / 1000));
    }
    list.push(t);
    this.hits.delete(key);
    this.hits.set(key, list);
    this.prune(t);
    return 0;
  }

  private prune(t: number): void {
    if (this.hits.size <= MAX_COUNTERS) return;
    for (const [key, list] of this.hits) {
      if ((list.at(-1) ?? 0) + this.spanMs <= t) this.hits.delete(key);
    }
    for (const key of this.hits.keys()) {
      if (this.hits.size <= MAX_COUNTERS) break;
      this.hits.delete(key);
    }
  }
}

export function createRelay(opts: RelayOptions): Hono {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const perKid = new Window(opts.limits?.pushesPerMinute ?? PUSHES_PER_MINUTE, 60_000, now);
  const refused = new Window(
    opts.limits?.refusedKeys ?? REFUSED_KEYS_PER_WINDOW,
    opts.limits?.refusedWindowMs ?? REFUSED_WINDOW_MS,
    now,
  );
  const addressOf =
    opts.addressOf ??
    ((c: Context) => {
      const asked = c.req.header("cf-connecting-ip");
      if (asked) return asked;
      const server = c.env as
        | { requestIP?: (r: Request) => { address: string } | null }
        | undefined;
      return server?.requestIP?.(c.req.raw)?.address ?? "unknown";
    });
  const platforms = (): Platform[] =>
    (["ios", "android"] as const).filter((p) => opts.senders[p] !== undefined);

  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  const tooMany = (c: Context, waitS: number) => {
    c.header("retry-after", String(waitS));
    return c.json({ error: "rate_limited" }, 429);
  };

  /** The key's kid, or the refusal to return: one `401` for every kind of bad key, `429` past the address limit. */
  const authorize = (c: Context): { kid: string } | Response => {
    const m = /^Bearer\s+(\S+)$/i.exec((c.req.header("authorization") ?? "").trim());
    const verified = m?.[1] ? verifyKey(opts.secret, m[1], opts.revoked) : null;
    if (verified) return verified;
    const wait = refused.hit(addressOf(c));
    if (wait > 0) {
      log("refused rate_limited");
      return tooMany(c, wait);
    }
    log("refused unauthorized");
    return c.json({ error: "unauthorized" }, 401);
  };

  app.get("/health", (c) => c.json({ ok: true, platforms: platforms() }));

  app.get("/v1/check", (c) => {
    const auth = authorize(c);
    if (auth instanceof Response) return auth;
    return c.json({ kid: auth.kid, platforms: platforms() });
  });

  app.post("/v1/push", async (c) => {
    const auth = authorize(c);
    if (auth instanceof Response) return auth;
    const wait = perKid.hit(auth.kid);
    if (wait > 0) {
      log(`kid=${auth.kid} rate_limited`);
      return tooMany(c, wait);
    }
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > BODY_MAX_BYTES) {
      return c.json({ error: "too_large" }, 413);
    }
    const text = await c.req.text();
    if (byteLength(text) > BODY_MAX_BYTES) return c.json({ error: "too_large" }, 413);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return c.json({ error: "invalid", field: "body" }, 400);
    }
    const parsed = parsePushRequest(raw);
    if (!parsed.ok) return c.json({ error: "invalid", field: parsed.field }, 400);
    const request = parsed.request;
    const sender = opts.senders[request.platform];
    if (!sender) return c.json({ error: "platform_unavailable" }, 400);
    // A notice past its expiry is of no use to anyone: neither upstream is asked to carry it.
    if (request.expires_at <= Math.floor(now() / 1000)) return c.json({ error: "expired" }, 400);

    const started = now();
    let out: UpstreamResult;
    try {
      out = await sender.send(request);
    } catch {
      out = { result: "retry", status: null };
    }
    log(
      `push kid=${auth.kid} platform=${request.platform} result=${out.result} upstream=${out.status ?? "none"} ms=${now() - started}`,
    );
    if (out.result === "retry" && out.retry_after_s !== undefined) {
      c.header("retry-after", String(out.retry_after_s));
      return c.json({ result: "retry", retry_after_s: out.retry_after_s });
    }
    return c.json({ result: out.result });
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    // The error's own text may quote the request: only its kind is logged.
    log(`error ${err.name}`);
    return c.json({ error: "internal" }, 500);
  });
  return app;
}
