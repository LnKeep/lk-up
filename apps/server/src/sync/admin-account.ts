// Admin side of accounts (plan 5.5): set, reset or clear another person's password or PIN,
// list and revoke sessions, read the audit log and the policy. Session role `admin` only; every
// change is audited with the acting admin as `who` and the target in `detail`.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { DEFAULT_OFFLINE_LIMIT_H } from "../config.ts";
import { type ClientIp, passwordPolicyResponse } from "./account.ts";
import { AUDIT_LIST_DEFAULT, AUDIT_LIST_MAX } from "./audit.ts";
import { INVITE_TTL_MS, MAX_INVITE_TTL_MS, SESSION_TTL_MS } from "./auth.ts";
import { isValidPin, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password.ts";
import { SIGN_IN_ATTEMPTS, SIGN_IN_WINDOW_MS } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import { PASSWORD_ROLES, PIN_ROLES, type SyncRuntime } from "./runtime.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AdminAccountRouteOptions {
  minClientVersion?: string;
  offlineLimitS?: number;
  clientIp?: ClientIp;
}

/** `GET /api/admin/policy`: what Settings → Security shows (plan 5.5). */
export interface PolicyResponse {
  min_password_length: number;
  max_password_length: number;
  pin_digits: [number, number];
  session_ttl_s: number;
  invite_ttl_s: number;
  invite_max_ttl_s: number;
  sign_in_attempts: number;
  sign_in_window_s: number;
  offline_limit_s: number;
  audit_limit: number;
}

export function registerAdminAccountRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AdminAccountRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  /** Contracts §90: the station sessions a PIN change or clear ended, one sign-out each. */
  const auditPinEnded = (
    c: Context,
    personId: string,
    ended: ReadonlyArray<{ session_id: string; node_id: string }>,
  ): void => {
    for (const e of ended) {
      runtime.audit({
        who: personId,
        what: "station_sign_out",
        node: e.node_id,
        ip: ipOf(c),
        detail: { reason: "pin_changed" },
      });
    }
  };
  const guards: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
    async (c, next) => {
      if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
      await next();
    },
  ];
  for (const path of [
    "/api/admin/people/:id/password",
    "/api/admin/people/:id/pin",
    "/api/admin/sessions",
    "/api/admin/sessions/*",
    "/api/admin/audit",
    "/api/admin/policy",
  ]) {
    r.use(path, ...guards);
  }

  r.post("/api/admin/people/:id/password", async (c) => {
    const id = c.req.param("id");
    if (!runtime.livePerson(id)) return c.json({ error: "person_not_found" }, 404);
    const role = runtime.roleOf(id);
    if (role === null || !PASSWORD_ROLES.includes(role)) {
      return c.json({ error: "role_not_eligible" }, 400);
    }
    const session = c.get("session");
    // Contracts §121.8, review2 N1: nobody REPLACES their own password here — a stolen
    // administrator session would set one it knows and give it as the proof of a reset. A first
    // password is still made here (the Mac app's setup assistant sets the administrator's); a
    // change goes through `/api/session/password`, which asks for the current one.
    if (id === session.person_id && runtime.hasPassword(id)) {
      return c.json({ error: "own_password" }, 409);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = null;
    }
    if (!isRecord(body)) return c.json({ error: "invalid" }, 400);
    const bad = passwordPolicyResponse(c, body.new_password);
    if (bad) return bad;
    await runtime.setPassword(id, body.new_password as string);
    runtime.audit({
      who: session.person_id,
      what: "password_set",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: id, by: "admin" },
    });
    return c.body(null, 204);
  });

  r.delete("/api/admin/people/:id/password", async (c) => {
    const id = c.req.param("id");
    if (!runtime.livePerson(id)) return c.json({ error: "person_not_found" }, 404);
    const session = c.get("session");
    // Contracts §121.8, review2 N1: nobody clears their own password here — it is a way round the
    // proof an administrator gives before a reset. One's own password changes through
    // `/api/session/password`, which asks for the current one.
    if (id === session.person_id) return c.json({ error: "own_password" }, 409);
    await runtime.setPassword(id, null);
    runtime.audit({
      who: session.person_id,
      what: "password_cleared",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: id },
    });
    return c.body(null, 204);
  });

  r.post("/api/admin/people/:id/pin", async (c) => {
    const id = c.req.param("id");
    if (!runtime.livePerson(id)) return c.json({ error: "person_not_found" }, 404);
    const role = runtime.roleOf(id);
    if (role === null || !PIN_ROLES.includes(role)) {
      return c.json({ error: "role_not_eligible" }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = null;
    }
    if (!isRecord(body) || !isValidPin(body.pin)) return c.json({ error: "invalid" }, 400);
    const ended = await runtime.setPin(id, body.pin);
    const session = c.get("session");
    runtime.audit({
      who: session.person_id,
      what: "pin_set",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: id },
    });
    auditPinEnded(c, id, ended);
    return c.body(null, 204);
  });

  r.delete("/api/admin/people/:id/pin", async (c) => {
    const id = c.req.param("id");
    if (!runtime.livePerson(id)) return c.json({ error: "person_not_found" }, 404);
    const ended = await runtime.setPin(id, null);
    const session = c.get("session");
    runtime.audit({
      who: session.person_id,
      what: "pin_cleared",
      node: session.node_id,
      ip: ipOf(c),
      detail: { target: id },
    });
    auditPinEnded(c, id, ended);
    return c.body(null, 204);
  });

  r.get("/api/admin/sessions", (c) => {
    const personId = c.req.query("person_id");
    if (personId !== undefined && personId.length === 0) return c.json({ error: "invalid" }, 400);
    const own = c.get("session").session_id;
    return c.json({
      sessions: runtime.listSessions(personId).map((s) => ({ ...s, current: s.id === own })),
    });
  });

  r.delete("/api/admin/sessions/:id", (c) => {
    const id = c.req.param("id");
    if (!runtime.revokeSessionById(id)) return c.json({ error: "session_not_found" }, 404);
    const session = c.get("session");
    runtime.audit({
      who: session.person_id,
      what: "session_revoked",
      node: session.node_id,
      ip: ipOf(c),
      detail: { session_id: id, own: id === session.session_id },
    });
    return c.body(null, 204);
  });

  r.get("/api/admin/audit", (c) => {
    const raw = c.req.query("limit");
    let limit = AUDIT_LIST_DEFAULT;
    if (raw !== undefined) {
      if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1) return c.json({ error: "invalid" }, 400);
      limit = Math.min(Number(raw), AUDIT_LIST_MAX);
    }
    return c.json({ events: runtime.listAudit(limit) });
  });

  r.get("/api/admin/policy", (c) => {
    const body: PolicyResponse = {
      min_password_length: MIN_PASSWORD_LENGTH,
      max_password_length: MAX_PASSWORD_LENGTH,
      pin_digits: [4, 6],
      session_ttl_s: SESSION_TTL_MS / 1000,
      invite_ttl_s: INVITE_TTL_MS / 1000,
      invite_max_ttl_s: MAX_INVITE_TTL_MS / 1000,
      sign_in_attempts: SIGN_IN_ATTEMPTS,
      sign_in_window_s: SIGN_IN_WINDOW_MS / 1000,
      offline_limit_s: opts.offlineLimitS ?? DEFAULT_OFFLINE_LIMIT_H * 3600,
      audit_limit: AUDIT_LIST_DEFAULT,
    };
    return c.json(body);
  });

  app.route("/", r);
}
