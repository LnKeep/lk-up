// Password reset by email (contracts §65.1, decision 9 of Part XI). Three public routes, no session:
//
// - `GET /api/sign-in/options` → `{ reset_by_email }`: whether the sign-in page offers "Forgot
//   password?" by email (the SMTP channel of §42 is on) or tells the person to ask an administrator.
//   While single sign-on is turned on it adds its own keys, `sso` and `sso_required` (contracts
//   §120.10); a plant without it gets the answer it always had.
// - `POST /api/sign-in/forgot { email }` → always `202` with the same empty body, whatever the
//   address: no account enumeration. When the address is the email of exactly one live person of a
//   password role (technician and up) and SMTP is on, a link `<link_url>/sign-in/reset?token=…`
//   (32 random bytes, base64url) goes out through the email queue in the person's language. Only
//   `sha256(token)` is stored (`password_reset`, server-only like `invite`); it works for 30
//   minutes and once. Three requests per hour per address and ten per hour per peer address
//   (`429 too_many_attempts`, the sign-in's answer). Every request is audited
//   (`password_reset_requested`), the reason a link was not sent in the detail only.
// - `POST /api/sign-in/reset { token, new_password }` → `204`: the password policy, then the new
//   hash, the link (and every other open link of the person) used, **all** the person's sessions
//   revoked, audit `password_reset`. A bad, expired or used link is `400 reset_link_invalid`.
//
// The token never reaches the audit log or the server log.

import { isPersonRemoved, type SqliteDriver } from "@lkup/schema";
import { bytesToBase64, sha256Hex } from "@lkup/sync";
import { type Context, Hono } from "hono";
import { type ClientIp, passwordPolicyResponse } from "./account.ts";
import { revokeSessionsOf } from "./auth.ts";
import { isEmailAddress } from "./email.ts";
import { notifyLocale, passwordResetMessage } from "./notify-texts.ts";
import { RateLimiter } from "./ratelimit.ts";
import { PASSWORD_ROLES, type SyncRuntime } from "./runtime.ts";
import { Restoring } from "./second-factor-store.ts";

/** A reset link works this long (contracts §65.1). */
export const RESET_TTL_MS = 30 * 60 * 1000;
export const RESET_WINDOW_MS = 60 * 60 * 1000;
/** Requests per hour per typed address. */
export const RESET_PER_EMAIL = 3;
/** Requests per hour per peer address. */
export const RESET_PER_IP = 10;
const TOKEN_BYTES = 32;
/** base64url of 32 bytes: 43 characters. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_MAX = 254;

export interface PasswordResetRouteOptions {
  clientIp?: ClientIp;
  /** Injected in tests; default 3 per hour per address and 10 per hour per peer address. */
  emailLimiter?: RateLimiter;
  ipLimiter?: RateLimiter;
}

export function generateResetToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function resetTokenHash(token: string): Promise<string> {
  return sha256Hex(`password_reset:${token}`);
}

interface ResetRow {
  token_hash: string;
  person_id: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

function insertReset(db: SqliteDriver, row: Omit<ResetRow, "used_at">): void {
  db.run(
    "INSERT INTO password_reset (token_hash, person_id, created_at, expires_at) VALUES ($token_hash, $person_id, $created_at, $expires_at)",
    { ...row },
  );
}

function getReset(db: SqliteDriver, hash: string): ResetRow | undefined {
  return db.get<ResetRow>("SELECT * FROM password_reset WHERE token_hash = $h", { h: hash });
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

/** Why no link went out; the audit's `reason` (never shown to the caller). */
type NotSent =
  | "unknown_email"
  | "ambiguous_email"
  | "role_not_eligible"
  | "email_off"
  | "no_link_url";

/**
 * The live people whose `email` is exactly the typed address (case-insensitive). Unlike the
 * sign-in login, a name never matches: the link goes to a mailbox.
 */
function peopleWithEmail(
  runtime: SyncRuntime,
  wanted: string,
): Array<{ id: string; name: string; email: string; locale: string | null }> {
  const out: Array<{ id: string; name: string; email: string; locale: string | null }> = [];
  for (const state of runtime.authority.store.editable.values()) {
    if (state.entity !== "person" || isPersonRemoved(state.fields)) continue;
    const email = typeof state.fields.email === "string" ? state.fields.email.trim() : "";
    if (email.toLowerCase() !== wanted) continue;
    out.push({
      id: state.entity_id,
      name: typeof state.fields.name === "string" ? state.fields.name : "",
      email,
      locale: typeof state.fields.locale === "string" ? state.fields.locale : null,
    });
  }
  return out;
}

export function registerPasswordResetRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: PasswordResetRouteOptions = {},
): void {
  const r = new Hono();
  const byEmail =
    opts.emailLimiter ?? new RateLimiter({ attempts: RESET_PER_EMAIL, windowMs: RESET_WINDOW_MS });
  const byIp =
    opts.ipLimiter ?? new RateLimiter({ attempts: RESET_PER_IP, windowMs: RESET_WINDOW_MS });
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  r.use("*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });

  r.get("/api/sign-in/options", (c) => {
    c.header("Cache-Control", "no-store");
    const sso = runtime.sso.publicOptions();
    return c.json({
      reset_by_email: runtime.email.settings() !== null,
      // Contracts §120.10: `sso` only while enabled. Keys are left out (not `null`) while it is off
      // so a server without SSO in use answers byte for byte as before; the web reads a missing
      // `sso` as null (contracts §120.12).
      ...(sso.sso ? sso : {}),
    });
  });

  r.post("/api/sign-in/forgot", async (c) => {
    const body = await readJson(c);
    const raw = body?.email;
    if (typeof raw !== "string" || raw.trim() === "" || raw.length > EMAIL_MAX) {
      return c.json({ error: "invalid" }, 400);
    }
    const email = raw.trim().toLowerCase();
    const ip = ipOf(c);
    const now = runtime.now();
    // Every request counts, sent or not: the limit is the same for any address.
    const keys = [`email:${email}`, `ip:${ip ?? "unknown"}`];
    const limiters = [byEmail, byIp];
    const blocked = keys
      .map((k, i) => limiters[i]?.check(k, now))
      .find((v) => v !== undefined && !v.allowed);
    if (blocked) {
      runtime.audit({
        what: "password_reset_requested",
        ip,
        detail: { email, reason: "rate_limited" },
      });
      c.header("Retry-After", String(blocked.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: blocked.retryAfterS }, 429);
    }
    for (const [i, k] of keys.entries()) limiters[i]?.fail(k, now);

    const sent = await mailLink(runtime, email, now);
    runtime.audit({
      who: sent.person_id,
      what: "password_reset_requested",
      ip,
      detail:
        "reason" in sent
          ? { email, sent: false, reason: sent.reason }
          : { email, sent: true, expires_at: sent.expires_at },
    });
    return c.body(null, 202);
  });

  r.post("/api/sign-in/reset", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid" }, 400);
    const ip = ipOf(c);
    const now = runtime.now();
    const ipKey = `reset:${ip ?? "unknown"}`;
    const verdict = byIp.check(ipKey, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    const token = body.token;
    const row =
      typeof token === "string" && TOKEN_RE.test(token)
        ? getReset(runtime.db, await resetTokenHash(token))
        : undefined;
    const role = row ? runtime.roleOf(row.person_id) : null;
    const usable =
      row !== undefined &&
      row.used_at === null &&
      row.expires_at > now &&
      runtime.livePerson(row.person_id) &&
      role !== null &&
      PASSWORD_ROLES.includes(role);
    if (!usable || !row) {
      // Failures count against the address: a link cannot be guessed, but nobody gets to try.
      byIp.fail(ipKey, now);
      return c.json({ error: "reset_link_invalid" }, 400);
    }
    const bad = passwordPolicyResponse(c, body.new_password);
    if (bad) return bad;
    await runtime.setPassword(row.person_id, body.new_password as string);
    const db = runtime.db;
    let revoked = 0;
    db.transaction(() => {
      // This link and every other open one of the person: a new password ends them all.
      db.run(
        "UPDATE password_reset SET used_at = $now WHERE person_id = $person AND used_at IS NULL",
        { now, person: row.person_id },
      );
      revoked = revokeSessionsOf(db, row.person_id, now);
    });
    runtime.audit({
      who: row.person_id,
      what: "password_reset",
      ip,
      detail: { target: row.person_id, sessions_revoked: revoked },
    });
    return c.body(null, 204);
  });

  app.route("/", r);
}

/** Mails a fresh link when everything allows it; otherwise says why not (for the audit). */
async function mailLink(
  runtime: SyncRuntime,
  email: string,
  now: number,
): Promise<
  { person_id: string | null; reason: NotSent } | { person_id: string; expires_at: number }
> {
  if (!isEmailAddress(email)) return { person_id: null, reason: "unknown_email" };
  const people = peopleWithEmail(runtime, email);
  if (people.length === 0) return { person_id: null, reason: "unknown_email" };
  const [person] = people;
  if (people.length > 1 || !person) return { person_id: null, reason: "ambiguous_email" };
  const role = runtime.roleOf(person.id);
  if (role === null || !PASSWORD_ROLES.includes(role)) {
    return { person_id: person.id, reason: "role_not_eligible" };
  }
  if (runtime.email.settings() === null) return { person_id: person.id, reason: "email_off" };
  const base = runtime.linkUrl();
  if (!base) return { person_id: person.id, reason: "no_link_url" };
  const token = generateResetToken();
  const expires_at = now + RESET_TTL_MS;
  const tokenHash = await resetTokenHash(token);
  // Contracts §128.1: a link written into a file a restore is carrying over would be dropped.
  if (runtime.restoring) throw new Restoring();
  insertReset(runtime.db, {
    token_hash: tokenHash,
    person_id: person.id,
    created_at: now,
    expires_at,
  });
  const url = `${base.replace(/\/+$/, "")}/sign-in/reset?token=${token}`;
  const message = passwordResetMessage(notifyLocale(person.locale), person.name, url);
  if (!runtime.email.queueMessage({ to: person.email, ...message })) {
    return { person_id: person.id, reason: "email_off" };
  }
  return { person_id: person.id, expires_at };
}
