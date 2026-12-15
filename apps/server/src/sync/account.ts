// Password sign-in and the person's own password (plan 5.5; contracts "Password sign-in"):
// `POST /api/sign-in` opens the same session as `/api/pair` from a login and a password, behind a
// failure limit per login and per peer address; `POST /api/session/password` sets or changes the
// signed-in person's password. Every attempt, refusal and change goes to the audit log.

import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import { clientTooOldBody, isNodeProofRefusal, sessionFailure } from "./node-proof.ts";
import { passwordProblem } from "./password.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import { PASSWORD_ROLES, type PairResult, type SyncRuntime } from "./runtime.ts";
import {
  answerRestoring,
  factorSelfKey,
  type PasskeyServer,
  registerSecondFactorRoutes,
  stepBody,
} from "./second-factor-routes.ts";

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

/** The peer address of a request; `null` where the runtime cannot tell (tests, unit drivers). */
export type ClientIp = (c: Context) => string | null;

export interface AccountRouteOptions {
  fingerprint?: string;
  minClientVersion?: string;
  offlineLimitS?: number;
  clientIp?: ClientIp;
  /** Injected in tests; default 5 failures per 5 minutes per login and per address. */
  limiter?: RateLimiter;
  /**
   * One's own proofs (5 wrong per 5 minutes per session): the factor routes, the password change and
   * SSO's link/start share this one (contracts §120.8, §121.7). Default: its own.
   */
  selfLimiter?: RateLimiter;
  /** The server's own listener for the passkey address (contracts §121.8, §121.10); absent in a unit test. */
  serverAddress?: PasskeyServer;
}

/** `password_too_short { min_length }` / `password_too_long`, or null. */
export function passwordPolicyResponse(c: Context, password: unknown): Response | null {
  if (typeof password !== "string") return c.json({ error: "invalid" }, 400);
  const problem = passwordProblem(password);
  if (problem === "too_short") {
    return c.json({ error: "password_too_short", min_length: 8 }, 400);
  }
  if (problem === "too_long") return c.json({ error: "password_too_long" }, 400);
  return null;
}

export function registerAccountRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AccountRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  r.onError(answerRestoring);
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const offlineLimitS = opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600;
  const limiter = opts.limiter ?? new RateLimiter();
  /** One's own proofs: the factor routes, the password change and SSO's link/start share it (5 wrong per 5 minutes per session). */
  const selfLimiter = opts.selfLimiter ?? new RateLimiter();
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  /** The body of a session answer: the pair result and the server's identity. */
  const sessionBody = (res: PairResult): Record<string, unknown> => ({
    ...res,
    instance_id: runtime.instanceId,
    epoch: runtime.epoch,
    fingerprint: opts.fingerprint ?? null,
    offline_limit_s: offlineLimitS,
  });

  r.use("*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });

  r.post("/api/sign-in", gate, async (c) => {
    const body = await readJson(c);
    if (!body || !isRecord(body.node) || typeof body.login !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    const ip = ipOf(c);
    const now = runtime.now();
    const login = body.login.trim();
    const keys = [`login:${login.toLowerCase()}`, ...(ip ? [`ip:${ip}`] : [])];
    const blocked = keys.map((k) => limiter.check(k, now)).find((v) => !v.allowed);
    if (blocked) {
      runtime.audit({ what: "sign_in_rate_limited", ip, detail: { login } });
      c.header("Retry-After", String(blocked.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: blocked.retryAfterS }, 429);
    }
    const res = await runtime.verifyPasswordSignIn({
      login,
      password: body.password,
      node: {
        node_id: body.node.node_id,
        public_key: body.node.public_key,
        kind: body.node.kind,
        label: body.node.label,
      },
    });
    // Contracts §121.13, review2 N3: the password was checked across an await; a restore that began
    // meanwhile has swapped the file this verdict (and the factor it is about to ask for) was read
    // from. Nothing below runs against it.
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    if ("ok" in res) {
      if (res.error === "bad_credentials") {
        for (const k of keys) limiter.fail(k, now);
        runtime.audit({
          what: "sign_in_failed",
          ip,
          node: typeof body.node.node_id === "string" ? body.node.node_id : null,
          detail: { login, reason: res.reason ?? res.error },
        });
      }
      // Contracts §120.9: «required» refused a non-administrator whose password was right — audited,
      // not counted by the limiter (the password was not wrong).
      if (res.error === "sso_required") {
        runtime.audit({
          what: "sign_in_failed",
          ip,
          node: typeof body.node.node_id === "string" ? body.node.node_id : null,
          detail: { login, reason: "sso_required" },
        });
      }
      return c.json({ error: res.error }, res.status as 400);
    }
    limiter.clear(`login:${login.toLowerCase()}`);
    // Contracts §121.2: a person with a factor, or one the policy requires to have it, is not given
    // a session here. (SSO, §120, opens sessions through `openSession` and never meets this step.)
    if (runtime.secondFactor.needsFactor(res.person_id, res.role)) {
      if (body.second_factor !== 1) {
        // Contracts §121.15: an old client cannot take a step it does not know; it is told to update.
        runtime.audit({
          who: res.person_id,
          what: "sign_in_failed",
          node: res.node.node_id,
          ip,
          detail: { login, reason: "client_without_second_factor" },
        });
        return c.json(clientTooOldBody(c), 426);
      }
      const step = runtime.secondFactor.has(res.person_id) ? "second_factor" : "enroll";
      const half = runtime.secondFactor.openChallenge({
        person_id: res.person_id,
        step,
        login,
        node: res.node,
        ip,
      });
      runtime.audit({
        who: res.person_id,
        what: "second_factor_asked",
        node: res.node.node_id,
        ip,
        detail: { login, step },
      });
      c.header("Cache-Control", "no-store");
      return c.json(stepBody(runtime, half.token, half.row, step));
    }
    const session = await runtime.openSession(res.node, res.existing, res.person_id, undefined, {
      nodeProof: body.node_proof,
    });
    if ("ok" in session) {
      // Contracts §128.3: a re-bind without proof of the device's key is audited like the other
      // refusals of a sign-in (never the signature).
      if (isNodeProofRefusal(session)) {
        runtime.audit({
          who: res.person_id,
          what: "sign_in_failed",
          node: res.node.node_id,
          ip,
          detail: { login, reason: session.reason ?? session.error },
        });
      }
      return sessionFailure(c, session);
    }
    runtime.audit({
      who: session.person_id,
      what: "sign_in",
      node: session.node_id,
      ip,
      detail: { login, method: "password" },
    });
    return c.json(sessionBody(session));
  });

  r.post("/api/session/password", gate, requireSession(runtime), async (c) => {
    const session = c.get("session");
    if (session.role === null || !PASSWORD_ROLES.includes(session.role)) {
      return c.json({ error: "role_not_eligible" }, 403);
    }
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const bad = passwordPolicyResponse(c, body.new_password);
    if (bad) return bad;
    if (runtime.hasPassword(session.person_id)) {
      const current = body.current_password;
      // A stolen session must not try passwords at scrypt speed: the wrong ones count in the
      // limiter of the session's own proofs (shared with the factor routes) and the sixth is 429.
      // Per session, so the thief's tries do not block the person's other devices (review2 N4).
      const key = factorSelfKey(session.session_id);
      const verdict = selfLimiter.check(key, runtime.now());
      if (!verdict.allowed) {
        c.header("Retry-After", String(verdict.retryAfterS));
        return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
      }
      if (
        typeof current !== "string" ||
        !(await runtime.verifyPersonPassword(session.person_id, current))
      ) {
        selfLimiter.fail(key, runtime.now());
        runtime.audit({
          who: session.person_id,
          what: "sign_in_failed",
          node: session.node_id,
          ip: ipOf(c),
          detail: { reason: "wrong_current_password", context: "password_change" },
        });
        return c.json({ error: "bad_credentials" }, 403);
      }
    }
    await runtime.setPassword(session.person_id, body.new_password as string);
    runtime.audit({
      who: session.person_id,
      what: "password_set",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: session.person_id, by: "self" },
    });
    return c.body(null, 204);
  });

  app.route("/", r);
  // Contracts §121.5: the half session's routes count their refusals per address under a key and a
  // limiter of their own (the password step's `ip:` is not touched by a mistyped code).
  registerSecondFactorRoutes(app, runtime, {
    minClientVersion: opts.minClientVersion,
    clientIp: opts.clientIp,
    selfLimiter,
    sessionBody,
    serverAddress: opts.serverAddress,
  });
}
