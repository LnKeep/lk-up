// The calendar link (contracts §158): a person's own subscribe address, an API token of scope
// `calendar`. Three session routes — `GET | POST | DELETE /api/session/calendar-link` (any role: the
// state, a new link whose address leaves the server once, turning it off) — and one public route,
// `GET /api/calendar/<token>.ics`, which a calendar app reads with no header and no session.
//
// The secret is hashed in the table like every API token's, so a link cannot be shown again: making
// a new one is the way to "see" it, and it stops the old one. Every refusal on the feed (malformed,
// unknown, revoked, expired, the person gone, a `read` or `write` secret) is one `404 not_found`:
// a 401 would make a calendar app ask for a password. The token gate, its address limit and its
// per-token limit are `ApiGuard`'s, the one REST and MCP use.

import { CALENDAR_SCOPE } from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import type { ApiGuard } from "./api-guard.ts";
import { CALENDAR_TOKEN_NAME, calendarTokensOf } from "./api-tokens.ts";
import { buildCalendarFeed } from "./calendar-feed.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/** New links per person in the window, then `429 rate_limited` (each one stops the last). */
export const CALENDAR_ISSUES = 5;
export const CALENDAR_ISSUE_WINDOW_MS = 10 * 60 * 1000;

export interface CalendarRouteOptions {
  guard: ApiGuard;
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Injected in tests. */
  issues?: RateLimiter;
}

/** `GET /api/session/calendar-link`: whether a link works, never the secret. */
export interface CalendarLinkState {
  active: boolean;
  created_at: number | null;
  last_used_at: number | null;
}

/** `POST /api/session/calendar-link`: the address, shown once. */
export interface CalendarLinkIssued {
  url: string;
  created_at: number;
}

export function registerCalendarRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: CalendarRouteOptions,
): void {
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const issues =
    opts.issues ??
    new RateLimiter({ attempts: CALENDAR_ISSUES, windowMs: CALENDAR_ISSUE_WINDOW_MS });
  const { guard } = opts;

  /** The person's calendar links that work now, newest first. */
  const activeOf = (personId: string) =>
    calendarTokensOf(runtime.db, personId).filter((r) => runtime.apiTokens.state(r) === "active");

  // ----- the person's own routes (session) -----

  const r = new Hono<SyncEnv>();
  const session: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  ];
  r.use("/api/session/calendar-link", ...session);

  r.get("/api/session/calendar-link", (c) => {
    c.header("Cache-Control", "no-store");
    const newest = activeOf(c.get("session").person_id)[0];
    const state: CalendarLinkState = {
      active: newest !== undefined,
      created_at: newest?.created_at ?? null,
      last_used_at: newest?.last_used_at ?? null,
    };
    return c.json(state);
  });

  r.post("/api/session/calendar-link", async (c) => {
    c.header("Cache-Control", "no-store");
    const who = c.get("session");
    // A PIN session on a shared tablet is nobody's own calendar.
    if (who.station) return c.json({ error: "forbidden" }, 403);
    if (who.role === null) return c.json({ error: "person_not_eligible" }, 409);
    const now = runtime.now();
    const verdict = issues.check(who.person_id, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "rate_limited" }, 429);
    }
    issues.fail(who.person_id, now);
    const made = await runtime.apiTokens.create({
      name: CALENDAR_TOKEN_NAME,
      personId: who.person_id,
      scope: CALENDAR_SCOPE,
      days: null,
      by: who.person_id,
    });
    if (!made.ok) return c.json({ error: made.error }, made.status);
    const { row } = made;
    runtime.audit({
      who: who.person_id,
      what: "api_token_created",
      node: who.node_id,
      ip: ipOf(c),
      detail: {
        token_id: row.node_id,
        person_id: row.person_id,
        scope: row.scope,
        assistant_writes: false,
        expires_at: row.expires_at,
        hint: row.hint,
      },
    });
    // The new link stops the older ones (only the older: two presses at once keep the newer).
    for (const old of calendarTokensOf(runtime.db, who.person_id)) {
      if (old.node_id === row.node_id || old.revoked_at !== null) continue;
      if (old.created_at > row.created_at) continue;
      if (old.created_at === row.created_at && old.node_id > row.node_id) continue;
      if (runtime.apiTokens.revoke(old.node_id, who.person_id)) {
        runtime.audit({
          who: who.person_id,
          what: "api_token_revoked",
          node: who.node_id,
          ip: ipOf(c),
          detail: {
            token_id: old.node_id,
            person_id: who.person_id,
            scope: CALENDAR_SCOPE,
            via: "reissue",
          },
        });
      }
    }
    // The address links in messages point at (§32); the request's own origin when the plant has none.
    const base = (runtime.linkUrl() ?? new URL(c.req.url).origin).replace(/\/+$/, "");
    const issued: CalendarLinkIssued = {
      url: `${base}/api/calendar/${made.secret}.ics`,
      created_at: row.created_at,
    };
    return c.json(issued, 201);
  });

  r.delete("/api/session/calendar-link", (c) => {
    c.header("Cache-Control", "no-store");
    const who = c.get("session");
    for (const row of activeOf(who.person_id)) {
      if (!runtime.apiTokens.revoke(row.node_id, who.person_id)) continue;
      runtime.audit({
        who: who.person_id,
        what: "api_token_revoked",
        node: who.node_id,
        ip: ipOf(c),
        detail: { token_id: row.node_id, person_id: who.person_id, scope: CALENDAR_SCOPE },
      });
    }
    return c.body(null, 204);
  });

  app.route("/", r);

  // ----- the feed (public: the secret is in the address) -----

  app.get("/api/calendar/:file", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    const file = c.req.param("file") ?? "";
    const secret = file.endsWith(".ics") ? file.slice(0, -".ics".length) : "";
    const verified = guard.verifyCalendar(c, secret);
    if (verified === "refused") return c.json({ error: "not_found" }, 404);
    if (verified instanceof Response) return verified;
    const { token } = verified;
    const limited = guard.count(token, c, "rest", false);
    if (limited) return limited;
    runtime.apiTokens.touch(token.node_id);
    let body: string | null;
    try {
      body = buildCalendarFeed(runtime, token.person_id, runtime.now());
    } catch (err) {
      // The app's own handler would log the path, and the path holds the secret: say only what failed.
      console.error(`[lkup] calendar feed failed (${err instanceof Error ? err.name : "thrown"})`);
      return c.json({ error: "internal_error" }, 500);
    }
    if (body === null) return c.json({ error: "not_found" }, 404);
    c.header("Content-Type", "text/calendar; charset=utf-8");
    c.header("Content-Disposition", 'inline; filename="linekeeper-up.ics"');
    c.header("Cache-Control", "private, max-age=300");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(body, 200);
  });
}
