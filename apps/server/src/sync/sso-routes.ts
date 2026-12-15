// Single sign-on, the HTTP surface (contracts §120.10–120.11). Thin over `SsoService`
// (`runtime.sso`, `sso.ts`): a route reads the request, calls one method and writes the answer the
// method gave — no identity, session or provider logic lives here. What a route does own is the
// transport: the gates (restoring, client version, session, administrator), the per-address
// limits with `Retry-After`, the `no-store` headers, and the `303` of the callback.
//
// Public (before there is a session):
//   POST /api/sso/start            { node, tab_binding, client }     → { flow_id, authorize_url, expires_at }
//   GET  /api/sso/callback         ?code&state[&iss] | ?error&state  → 303 /sign-in/sso#ticket=… | #error=<code>
//   POST /api/sso/finish           { flow_id, ticket, tab_secret }   → the /api/pair body | { linked: true }
//   POST /api/sso/app-callback     { flow_id, url, tab_secret }      → the /api/pair body (pass C, §120.14)
// A session:
//   POST   /api/sso/link/start     { tab_binding, password, code? | recovery_code? } → as start (never a station session)
//   GET    /api/session/sso                                          → { provider, identity }
//   DELETE /api/session/sso                                          → 204
// Administrators (each a line in p8's `ADMIN_ENDPOINTS`):
//   GET /api/admin/sso · PUT /api/admin/sso/provider · POST /api/admin/sso/provider/test ·
//   DELETE /api/admin/sso/provider · DELETE /api/admin/sso/identities/:id
//
// Never logged, audited or answered but by its own route (contracts §120.10, §120.16 (1)): `code`,
// `state`, `nonce`, `code_verifier`, the ticket, `tab_secret`, the ID token, anything from the token
// endpoint, the client secret. The `onError` of this router logs the method, the path and the error's
// name — never the query, the body or a message — and the callback turns a thrown error into
// `#error=unavailable`.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import type { ClientIp } from "./account.ts";
import { WindowMarks } from "./api-guard.ts";
import { clientTooOldBody } from "./node-proof.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import { PASSWORD_ROLES, type PairResult, type SyncRuntime } from "./runtime.ts";
import { proveSelf } from "./second-factor-routes.ts";
import { providerView, type SsoActor, type SsoCallbackResult, type SsoRefusal } from "./sso.ts";

/** Starts (sign-in and link): every request counts, 20 per 10 minutes per address (contracts §120.10). */
export const SSO_START_ATTEMPTS = 20;
/** Failed callbacks per address in a window (contracts §120.10). */
export const SSO_CALLBACK_FAILURES = 30;
/** Refused finishes per address in a window (contracts §120.10). */
export const SSO_FINISH_FAILURES = 10;
export const SSO_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export interface SsoRouteOptions {
  fingerprint?: string;
  minClientVersion?: string;
  offlineLimitS?: number;
  clientIp?: ClientIp;
  /** The hosts of the leaf certificate's SAN right now (`redirect_base_in_certificate`, contracts §120.11); none known = none. */
  certificateHosts?: () => readonly string[];
  /**
   * The limiter of one's own proofs, shared with the factor routes and the password change
   * (`factor-self:<session id>`, 5 wrong per 5 minutes; contracts §120.8, §121.7). Default: its own.
   */
  selfLimiter?: RateLimiter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

export function registerSsoRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: SsoRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const offlineLimitS = opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;
  const startLimiter = new RateLimiter({
    attempts: SSO_START_ATTEMPTS,
    windowMs: SSO_LIMIT_WINDOW_MS,
  });
  const linkLimiter = new RateLimiter({
    attempts: SSO_START_ATTEMPTS,
    windowMs: SSO_LIMIT_WINDOW_MS,
  });
  const callbackLimiter = new RateLimiter({
    attempts: SSO_CALLBACK_FAILURES,
    windowMs: SSO_LIMIT_WINDOW_MS,
  });
  const finishLimiter = new RateLimiter({
    attempts: SSO_FINISH_FAILURES,
    windowMs: SSO_LIMIT_WINDOW_MS,
  });
  const selfLimiter = opts.selfLimiter ?? new RateLimiter();
  /** «Once per window» for the audit row of a limit: per route and address. */
  const marks = new WindowMarks(SSO_LIMIT_WINDOW_MS);
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  /**
   * The key of a limit: the peer address. Where the runtime cannot tell there is no key and no limit
   * (as in `account.ts`): one shared «unknown» key would let a single caller lock everybody out.
   */
  const keyOf = (c: Context): string | null => {
    const ip = ipOf(c);
    return ip === null ? null : `ip:${ip}`;
  };

  /** The body of a session answer: what `/api/pair` answers (the pair result and the server's identity). */
  const sessionBody = (res: PairResult): Record<string, unknown> => ({
    ...res,
    instance_id: runtime.instanceId,
    epoch: runtime.epoch,
    fingerprint: opts.fingerprint ?? null,
    offline_limit_s: offlineLimitS,
  });

  const actorOf = (c: Context): SsoActor => {
    const session = (c as Context<SyncEnv>).get("session");
    return { person_id: session.person_id, node_id: session.node_id, ip: ipOf(c) };
  };

  /**
   * Contracts §120.10: over the limit the caller waits — `Retry-After`, and one `sso_rate_limited
   * { route }` row per route and address in a window, however many requests are turned away. Null
   * while the address may go on.
   */
  const blockedOf = (c: Context, route: string, limiter: RateLimiter): number | null => {
    const key = keyOf(c);
    if (key === null) return null;
    const now = runtime.now();
    const verdict = limiter.check(key, now);
    if (verdict.allowed) return null;
    if (marks.first(`${route}:${key}`, now)) {
      runtime.audit({ what: "sso_rate_limited", ip: ipOf(c), detail: { route } });
    }
    c.header("Retry-After", String(verdict.retryAfterS));
    return verdict.retryAfterS;
  };

  /** `429 too_many_attempts { retry_after_s }` while the address is over the limit, else null (nothing counted). */
  const limited = (c: Context, route: string, limiter: RateLimiter): Response | null => {
    const wait = blockedOf(c, route, limiter);
    return wait === null ? null : c.json({ error: "too_many_attempts", retry_after_s: wait }, 429);
  };

  /** As `limited`, and a request that passes is counted (the start routes: every request counts). */
  const limitEvery = (c: Context, route: string, limiter: RateLimiter): Response | null => {
    const refused = limited(c, route, limiter);
    if (refused) return refused;
    const key = keyOf(c);
    if (key !== null) limiter.fail(key, runtime.now());
    return null;
  };

  const refusal = (c: Context, res: SsoRefusal): Response =>
    // Contracts §128.3: the 426 of a re-bind without proof carries the §121.15 body.
    res.status === 426
      ? c.json(clientTooOldBody(c), 426)
      : c.json(res.body, res.status as 400 | 403 | 404 | 409 | 503);

  // Method and path only (contracts §120.16 (1)): the query holds a code and a state, a body a
  // ticket; an error's message may quote what it choked on.
  const logUnhandled = (c: Context, err: unknown): void => {
    console.error(
      `[lkup] unhandled error on ${c.req.method} ${c.req.path}: ${err instanceof Error ? err.name : "Error"}`,
    );
  };
  r.onError((err, c) => {
    logUnhandled(c, err);
    c.header("Cache-Control", "no-store");
    return c.json({ error: "internal_error" }, 500);
  });

  const noStore: MiddlewareHandler<SyncEnv> = async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  };
  const notRestoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  r.use("/api/sso/*", noStore);
  r.use("/api/session/sso", noStore);
  r.use("/api/admin/sso", noStore);
  r.use("/api/admin/sso/*", noStore);

  // ----- public (contracts §120.10) -----

  r.post("/api/sso/start", notRestoring, gate, async (c) => {
    const over = limitEvery(c, "start", startLimiter);
    if (over) return over;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const res = await runtime.sso.start({
      node: body.node,
      tab_binding: body.tab_binding,
      client: body.client,
      origin: c.req.header("origin") ?? null,
      ip: ipOf(c),
    });
    if (!res.ok) return refusal(c, res);
    const { ok: _ok, ...answer } = res;
    return c.json(answer);
  });

  // The IdP sends the browser here. Whatever happens the answer is a `303` to one of two fixed
  // relative paths' fragments (no return parameter, nothing of the request echoed): the SPA reads the
  // fragment and drops it at once, so it reaches no server log and no `Referer`.
  r.get("/api/sso/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const to = (fragment: string): Response => c.redirect(`/sign-in/sso#${fragment}`, 303);
    // No `restoring` 503 here: the browser would show JSON; the page says «The server is busy».
    if (runtime.restoring) return to("error=unavailable");
    if (blockedOf(c, "callback", callbackLimiter) !== null) return to("error=rate_limited");
    // A `state` of no flow is 256 bits nobody guessed: counting it would only let one host lock out
    // everyone behind its address. It is answered as before, and not counted.
    const known = runtime.sso.knowsState(c.req.query("state"));
    let result: SsoCallbackResult;
    try {
      result = await runtime.sso.callback(
        {
          code: c.req.query("code"),
          state: c.req.query("state"),
          error: c.req.query("error"),
          iss: c.req.query("iss"),
        },
        ipOf(c),
      );
    } catch (err) {
      logUnhandled(c, err);
      return to("error=unavailable");
    }
    // A restore that began during the exchange has dropped the flow and the ticket with it.
    if (runtime.restoring) return to("error=unavailable");
    if (!result.ok) {
      const key = keyOf(c);
      if (known && key !== null) callbackLimiter.fail(key, runtime.now());
      return to(`error=${result.error}`);
    }
    return to(`ticket=${result.ticket}`);
  });

  r.post("/api/sso/finish", notRestoring, gate, async (c) => {
    const over = limited(c, "finish", finishLimiter);
    if (over) return over;
    const body = await readJson(c);
    const res = body
      ? await runtime.sso.finish({
          flow_id: body.flow_id,
          ticket: body.ticket,
          tab_secret: body.tab_secret,
          node_proof: body.node_proof,
          ip: ipOf(c),
        })
      : null;
    // The session is minted across awaits: a restore that began meanwhile swapped the file under it.
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    if (!res || !res.ok) {
      const key = keyOf(c);
      if (key !== null) finishLimiter.fail(key, runtime.now());
      return res ? refusal(c, res) : c.json({ error: "invalid" }, 400);
    }
    return res.kind === "link" ? c.json({ linked: true }) : c.json(sessionBody(res.session));
  });

  // The iPhone app (contracts §120.14): the system sheet ended at the app's redirect address and the
  // app hands over the URL it saw. No ticket: the exchange and the finish run in this request.
  r.post("/api/sso/app-callback", notRestoring, gate, async (c) => {
    const over = limited(c, "app_callback", finishLimiter);
    if (over) return over;
    const body = await readJson(c);
    const res = body
      ? await runtime.sso.appCallback({
          flow_id: body.flow_id,
          url: body.url,
          tab_secret: body.tab_secret,
          node_proof: body.node_proof,
          ip: ipOf(c),
        })
      : null;
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    if (!res || !res.ok) {
      const key = keyOf(c);
      if (key !== null) finishLimiter.fail(key, runtime.now());
      return res ? refusal(c, res) : c.json({ error: "invalid" }, 400);
    }
    return res.kind === "link" ? c.json({ linked: true }) : c.json(sessionBody(res.session));
  });

  // ----- a session (contracts §120.8, §120.10) -----

  // A station's key never holds a personal session (contracts §120.1 (c)): it starts no link, and
  // sees and removes no link.
  const personalOnly: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (c.get("session").station) return c.json({ error: "forbidden" }, 403);
    await next();
  };

  // Contracts §120.8 (owner 2026-10-04, review H1): linking one's own account asks for one's own
  // proof — the password and, with a factor, a code or a recovery code — at the start only.
  r.post("/api/sso/link/start", notRestoring, gate, requireSession(runtime), async (c) => {
    const session = c.get("session");
    if (session.station) return c.json({ error: "forbidden" }, 403);
    const over = limitEvery(c, "link_start", linkLimiter);
    if (over) return over;
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    // No password, or a role without one (an operator): nothing to prove with, nothing judged or counted.
    if (
      session.role === null ||
      !PASSWORD_ROLES.includes(session.role) ||
      !runtime.hasPassword(session.person_id)
    ) {
      return c.json({ error: "no_password" }, 409);
    }
    const input = {
      person_id: session.person_id,
      session_id: session.session_id,
      tab_binding: body.tab_binding,
      client: "web" as const,
      origin: c.req.header("origin") ?? null,
      ip: ipOf(c),
    };
    // The refusals that need no secret come first and write nothing: a refused start spends no recovery code.
    const refused = await runtime.sso.linkStart(input, { checkOnly: true });
    if (refused) return refusal(c, refused);
    // Contracts §120.8, review2 N-A: a password set or changed after this session was opened is not
    // proof of anything this session's holder did not already have; before the proof: nothing is
    // judged or counted, no recovery code spent, no flow, no audit row (as the refusals above).
    if (runtime.passwordNewerThanSession(session.person_id, session.session_id)) {
      return c.json({ error: "password_too_new" }, 409);
    }
    const proved = await proveSelf(runtime, selfLimiter, c, body, {
      needFactor: runtime.secondFactor.has(session.person_id),
      context: "sso_link",
      ip: ipOf(c),
    });
    if (proved) return proved;
    const res = await runtime.sso.linkStart(input);
    if (!res.ok) return refusal(c, res);
    const { ok: _ok, ...answer } = res;
    return c.json(answer);
  });

  r.get("/api/session/sso", notRestoring, gate, requireSession(runtime), personalOnly, (c) =>
    c.json(runtime.sso.selfView(c.get("session").person_id)),
  );

  r.delete("/api/session/sso", notRestoring, gate, requireSession(runtime), personalOnly, (c) => {
    const res = runtime.sso.unlinkSelf(c.get("session").person_id, actorOf(c));
    return res.ok ? c.body(null, 204) : refusal(c, res);
  });

  // ----- administrators (contracts §120.11) -----

  const guards: MiddlewareHandler<SyncEnv>[] = [
    notRestoring,
    gate,
    requireSession(runtime),
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  // Both spellings: Hono's `/x/*` also matches `/x`, but the bare path is the documented one.
  r.use("/api/admin/sso", ...guards);
  r.use("/api/admin/sso/*", ...guards);

  const certificate = (): { certificateHosts?: readonly string[] } =>
    opts.certificateHosts ? { certificateHosts: opts.certificateHosts() } : {};

  r.get("/api/admin/sso", (c) => c.json(runtime.sso.adminOverview(certificate())));

  r.put("/api/admin/sso/provider", async (c) => {
    const res = await runtime.sso.saveProvider(await readJson(c), actorOf(c));
    if (!res.ok) return refusal(c, res);
    return c.json({ provider: providerView(res.provider, certificate()) }, res.created ? 201 : 200);
  });

  r.post("/api/admin/sso/provider/test", async (c) => {
    const res = await runtime.sso.testProvider(actorOf(c));
    // `ok: false` is also the shape of the service's refusals (`status` and `body`) and of a failed test (`error`).
    if ("status" in res && "body" in res) return refusal(c, res);
    return c.json(res);
  });

  r.delete("/api/admin/sso/provider", (c) => {
    const res = runtime.sso.deleteProvider(actorOf(c));
    return res.ok ? c.body(null, 204) : refusal(c, res);
  });

  r.delete("/api/admin/sso/identities/:id", (c) => {
    const res = runtime.sso.unlinkIdentity(c.req.param("id"), actorOf(c));
    return res.ok ? c.body(null, 204) : refusal(c, res);
  });

  app.route("/", r);
}
