// The token gate of the REST API v1 and of the MCP endpoint (contracts §115.5, §123.4): one class
// for both, so a token has ONE rate-limit budget across `/api/v1` and `/api/mcp`, one address limit
// for refused tokens, one hash domain, one set of audit rows. It was the middle of `api-v1.ts`'s gate;
// the move changes nothing about REST (its tests are the proof) — the audit rows of a request that
// came by MCP gain `detail.via: "mcp"` and nothing else.
//
// The pieces, in the order a request meets them: `verify` (the token: the header only, found by the
// hash's unique index, compared in constant time; the address limit for tokens that do not verify)
// and `count` (the token's 600 requests and 120 writes a minute). The scope (a write with a `read`
// token), the last-use touch and the actor are the router's own and stay in `api-v1.ts`.
//
// Every route asks for the scope it serves (contracts §174.1 (d)): `api` (a `read` or `write` token —
// REST and MCP), `calendar` (the feed), `notify` (the notification stream). A token of any other
// scope is refused there as `wrong_scope`, so a token made for one purpose is no key to another.

import { timingSafeEqual } from "node:crypto";
import { API_TOKEN_SCOPES, CALENDAR_SCOPE, NOTIFY_SCOPE } from "@lkup/schema";
import type { Context } from "hono";
import { type ApiVerified, apiError } from "./api-http.ts";
import {
  type ApiTokenRow,
  type ApiTokenState,
  apiTokenHash,
  isApiTokenFormat,
  tokenByHash,
} from "./api-tokens.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { SyncRuntime } from "./runtime.ts";

/** Refused tokens per address per window; the next one is `429 too_many_attempts`. */
export const API_ADDRESS_ATTEMPTS = 20;
export const API_ADDRESS_WINDOW_MS = 10 * 60 * 1000;
/** Requests and writes (POST, PATCH) per token per window; the next one is `429 rate_limited`. */
export const API_TOKEN_REQUESTS = 600;
export const API_TOKEN_WRITES = 120;
export const API_TOKEN_WINDOW_MS = 60 * 1000;

/** How a request reached the gate: the REST routes, or the MCP endpoint (audited as `detail.via`). */
export type ApiVia = "rest" | "mcp";

/**
 * The scope a route wants of a token (contracts §174.1 (d)): `api` is a `read` or `write` token (REST
 * v1 and MCP), the others are the one scope of their route. A token whose scope is not the wanted one
 * does not pass, whichever scope it has.
 */
export type GuardScope = "api" | typeof CALENDAR_SCOPE | typeof NOTIFY_SCOPE;

/** Whether a token row's scope is one the route wants. */
function scopeWanted(wanted: GuardScope, rowScope: string): boolean {
  return wanted === "api"
    ? (API_TOKEN_SCOPES as readonly string[]).includes(rowScope)
    : rowScope === wanted;
}

/**
 * What `check` decides: the token and the address, the answer to send (the address limit), `refused`
 * (the caller's own 401 / 404), or `gone` — a `notify` token that is the wanted scope and no longer
 * works (revoked, its person or its device gone), which the stream answers `410` (contracts §174.2).
 */
type Verdict = ApiVerified | Response | "refused" | "gone";

/**
 * The requests the MCP layer makes to `/api/v1` itself, in-process (contracts §123.4, review of §123
 * L3), and what the gate must know about them: that they came by MCP and from which peer address. A
 * module-level `WeakMap` keyed by the `Request` object, never a header: an outside caller can set any
 * header, but cannot put a request of its own in this map. Without the entry a tool's REST request is
 * audited as REST, with no address, and counts against the shared «unknown» address bucket.
 */
const internalCalls = new WeakMap<Request, { via: "mcp"; ip: string | null }>();

/** Marks `request` as an MCP tool's own REST call, made on behalf of a caller at `ip`. */
export function markInternalCall(request: Request, ip: string | null): void {
  internalCalls.set(request, { via: "mcp", ip });
}

export interface ApiGuardOptions {
  /** The peer address for the audit log and the address limit; absent under `app.request()`. */
  clientIp?: (c: Context) => string | null;
}

/** The secret of `Authorization: Bearer <secret>`, or null for any other header. */
function bearerSecret(header: string): string | null {
  return /^Bearer[ \t]+(\S+)$/i.exec(header.trim())?.[1] ?? null;
}

/** Equal hex strings of the same length, compared in constant time. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** «Once per window» for the audit rows of a rate limit (an address or a token; SSO's routes use it too, contracts §120.10). */
export class WindowMarks {
  private readonly marks = new Map<string, number>();
  private readonly windowMs: number;

  constructor(windowMs: number) {
    this.windowMs = windowMs;
  }

  /** True the first time a key is asked in a window, false until the window has passed. */
  first(key: string, now: number): boolean {
    for (const [k, at] of this.marks) if (now - at >= this.windowMs) this.marks.delete(k);
    if (this.marks.has(key)) return false;
    this.marks.set(key, now);
    return true;
  }
}

/** `{ via: "mcp" }` for a request that came by MCP; nothing for REST (its rows stay as they were). */
const viaDetail = (via: ApiVia): { via?: "mcp" } => (via === "mcp" ? { via: "mcp" } : {});

function unauthorized(c: Context): Response {
  c.header("WWW-Authenticate", 'Bearer error="invalid_token"');
  return apiError(c, 401, "invalid_token");
}

export class ApiGuard {
  private readonly runtime: SyncRuntime;
  private readonly clientIp: (c: Context) => string | null;
  private readonly addressLimiter = new RateLimiter({
    attempts: API_ADDRESS_ATTEMPTS,
    windowMs: API_ADDRESS_WINDOW_MS,
  });
  private readonly requestLimiter = new RateLimiter({
    attempts: API_TOKEN_REQUESTS,
    windowMs: API_TOKEN_WINDOW_MS,
  });
  private readonly writeLimiter = new RateLimiter({
    attempts: API_TOKEN_WRITES,
    windowMs: API_TOKEN_WINDOW_MS,
  });
  private readonly addressMarks = new WindowMarks(API_ADDRESS_WINDOW_MS);
  private readonly tokenMarks = new WindowMarks(API_TOKEN_WINDOW_MS);

  constructor(runtime: SyncRuntime, opts: ApiGuardOptions = {}) {
    this.runtime = runtime;
    this.clientIp = (c) => opts.clientIp?.(c) ?? null;
  }

  /** How the request came and from where: an MCP tool's own REST call carries its caller's (`internalCalls`). */
  private originOf(c: Context, how: ApiVia): { via: ApiVia; ip: string | null } {
    const internal = internalCalls.get(c.req.raw);
    return internal ? { via: internal.via, ip: internal.ip } : { via: how, ip: this.clientIp(c) };
  }

  /**
   * The token of the request (contracts §115.5): only `Authorization: Bearer <secret>` — never a query
   * parameter, a cookie or the body. A missing header, a malformed or unknown secret, a revoked or
   * expired token and one whose person is gone are ONE `401 invalid_token`, the reason only in the
   * audit (`api_token_refused`); a token that does not verify counts against the address (20 per ten
   * minutes, then `429 too_many_attempts`); a valid one never does. A person's calendar link (contracts
   * §158.2) and a phone's notification token (§174) are no keys to the API: they are refused here,
   * `reason: wrong_scope`. Returns the token or the answer.
   */
  verify(c: Context, how: ApiVia): ApiVerified | Response {
    const header = c.req.header("authorization");
    if (header === undefined || header.trim() === "") return unauthorized(c);
    const verdict = this.check(c, how, bearerSecret(header), "api");
    return typeof verdict === "string" ? unauthorized(c) : verdict;
  }

  /**
   * The token of a calendar feed's address (contracts §158.2–158.3): the secret in the path, because a
   * calendar app cannot send a header, and ONLY a `calendar` token — a `read` or `write` secret there
   * is refused like an unknown one. The same address limit and audit rows as `verify`. The caller turns
   * "refused" into its own answer (a 404: a 401 makes a calendar app ask for a password).
   */
  verifyCalendar(c: Context, secret: string): ApiVerified | Response | "refused" {
    const verdict = this.check(c, "rest", secret, CALENDAR_SCOPE);
    return verdict === "gone" ? "refused" : verdict;
  }

  /**
   * The phone token of the notification stream (contracts §174.1 (b), §174.2): the secret of an
   * `Authorization: Bearer lkup_…` header the route has read — never a query parameter — and ONLY a
   * `notify` token; a `read`, `write` or `calendar` secret is refused like an unknown one
   * (`reason: wrong_scope`). The same address limit and audit rows as `verify`. `refused` is the
   * stream's `401 invalid_token`; `gone` a `notify` token that worked once and no longer does
   * (revoked, replaced, its person or its device gone — the reason is in the audit row only): `410`.
   */
  verifyNotify(c: Context, secret: string): ApiVerified | Response | "refused" | "gone" {
    return this.check(c, "rest", secret, NOTIFY_SCOPE);
  }

  private check(c: Context, how: ApiVia, secret: string | null, wanted: GuardScope): Verdict {
    const { runtime } = this;
    const now = runtime.now();
    const { via, ip } = this.originOf(c, how);
    let row: ApiTokenRow | undefined;
    let known: ApiTokenRow | undefined;
    let reason: ApiTokenState | "unknown" | "wrong_scope" = "unknown";
    if (secret !== null && isApiTokenFormat(secret)) {
      // The lookup is by the hash's unique index (the caller controls the preimage, not the hash);
      // the comparison after it is constant-time.
      const hash = apiTokenHash(secret);
      const found = tokenByHash(runtime.db, hash);
      if (found && sameHash(found.token_hash, hash)) {
        known = found;
        const state = runtime.apiTokens.state(found);
        if (!scopeWanted(wanted, found.scope)) reason = "wrong_scope";
        else if (state === "active") row = found;
        else reason = state;
      }
    }
    if (row) return { token: row, ip };
    const key = ip ?? "unknown";
    const verdict = this.addressLimiter.check(key, now);
    if (!verdict.allowed) {
      if (this.addressMarks.first(key, now)) {
        runtime.audit({
          what: "api_rate_limited",
          ip,
          detail: { scope: "address", ...viaDetail(via) },
        });
      }
      c.header("Retry-After", String(verdict.retryAfterS));
      return apiError(c, 429, "too_many_attempts");
    }
    this.addressLimiter.fail(key, now);
    runtime.audit({
      who: known?.person_id ?? null,
      what: "api_token_refused",
      node: known?.node_id ?? null,
      ip,
      detail: known
        ? { reason, token_id: known.node_id, ...viaDetail(via) }
        : { reason, ...viaDetail(via) },
    });
    // Only a token of the wanted scope that no longer works is «gone»; unknown and wrong-scope are refused.
    return wanted === NOTIFY_SCOPE && known && reason !== "wrong_scope" ? "gone" : "refused";
  }

  /**
   * The token's limits (contracts §115.5): 600 requests and, for a write (POST, PATCH), 120 writes a
   * minute. The request is recorded; over a limit the answer is `429 rate_limited` with `Retry-After`
   * and one `api_rate_limited { scope: "token" }` row per window. Null when the request may go on.
   */
  count(row: ApiTokenRow, c: Context, how: ApiVia, write: boolean): Response | null {
    const { runtime } = this;
    const { via, ip } = this.originOf(c, how);
    const now = runtime.now();
    const requests = this.requestLimiter.check(row.node_id, now);
    const writes = write ? this.writeLimiter.check(row.node_id, now) : requests;
    if (!requests.allowed || !writes.allowed) {
      if (this.tokenMarks.first(row.node_id, now)) {
        runtime.audit({
          who: row.person_id,
          what: "api_rate_limited",
          node: row.node_id,
          ip,
          detail: { scope: "token", token_id: row.node_id, ...viaDetail(via) },
        });
      }
      c.header("Retry-After", String(Math.max(requests.retryAfterS, writes.retryAfterS)));
      return apiError(c, 429, "rate_limited");
    }
    this.requestLimiter.fail(row.node_id, now);
    if (write) this.writeLimiter.fail(row.node_id, now);
    return null;
  }
}
