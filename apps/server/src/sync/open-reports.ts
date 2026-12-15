// The operator's "I see it too" (contracts §39, decision 4 of part VII; plan 4.3 item 11). An
// operator never receives another person's request through any endpoint, so the landing after a
// scan asks two dedicated routes that carry no request content:
// - `GET /api/assets/:id/open-reports` → `{ count, newest_at }` of the machine's open requests
//   (`new`, `accepted`), nothing else — no ids, titles or reporters;
// - `POST /api/assets/:id/open-reports/ack { note? }` → the server appends an instance-signed
//   `comment` on the newest open request of the machine ("<Person name> sees it too" plus the note)
//   and answers `{ request_number }` for the toast; `404 no_open_report` when there is none.
// Both need a live session and an asset the actor may read (their sites); another site's asset or
// an unknown id is `404 not_found`. The ack is rate limited like `/report` (§22): ten per ten
// minutes per peer address, every attempt counted. The request's reporter gets nothing new.

import { isRemark, isUlid, roleAt, ulid } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { RateLimiter } from "./ratelimit.ts";
import { REPORT_LIMIT, REPORT_WINDOW_MS } from "./report.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { InstanceWrite, SessionCtx, SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** The optional note of an ack; `note` of a downtime event has the same bound (§29). */
export const ACK_NOTE_MAX = 2_000;

/** Request statuses that count as open on the landing (contracts §39). */
export const OPEN_REQUEST_STATUSES: readonly string[] = ["new", "accepted"];

/** `GET /api/assets/:id/open-reports`: the whole answer. */
export interface OpenReports {
  count: number;
  /** `created_at` of the newest open request, null when there is none. */
  newest_at: number | null;
}

export interface OpenReportsRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Injected in tests; default the `/report` limit (10 per 10 minutes per peer address). */
  limiter?: RateLimiter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

function live(state: EditableState | undefined): state is EditableState {
  return state !== undefined && state.cls === "editable" && !state.fields.deleted_at;
}

/** The live asset the session may read (its site is one of the actor's), or null. */
export function readableAsset(
  runtime: SyncRuntime,
  session: Pick<SessionCtx, "site_ids">,
  id: string,
): EditableState | null {
  if (!isUlid(id)) return null;
  const state = runtime.authority.store.get("asset", id);
  if (state?.cls !== "editable" || !live(state)) return null;
  const site = str(state.fields, "site_id");
  return site !== null && session.site_ids.includes(site) ? state : null;
}

/** Whether a request state counts as open on the machine (live, `new` or `accepted`). */
export function isOpenRequest(state: EditableState): boolean {
  // Contracts §165.4: an operator's remark is never an open report — the count and «I see it too»
  // carry no content of anyone's, and a floor-only remark must not show even as a number.
  return (
    live(state) &&
    !isRemark(state.fields) &&
    OPEN_REQUEST_STATUSES.includes(String(state.fields.status ?? "new"))
  );
}

/** The machine's open requests, newest `created_at` first (ties by id, newest ULID first). */
export function openRequestsOf(runtime: SyncRuntime, assetId: string): EditableState[] {
  const out: EditableState[] = [];
  for (const state of runtime.authority.store.scan("request")) {
    if (state.cls === "editable" && state.fields.asset_id === assetId && isOpenRequest(state)) {
      out.push(state);
    }
  }
  return out.sort(
    (a, b) =>
      Number(b.fields.created_at ?? 0) - Number(a.fields.created_at ?? 0) ||
      b.entity_id.localeCompare(a.entity_id),
  );
}

/** The count line of the landing: how many, and when the newest was reported. Nothing else. */
export function openReportsOf(runtime: SyncRuntime, assetId: string): OpenReports {
  const open = openRequestsOf(runtime, assetId);
  const newest = open[0];
  const at = newest ? Number(newest.fields.created_at) : Number.NaN;
  return { count: open.length, newest_at: Number.isFinite(at) ? at : null };
}

/** The body of the system comment: "<Person name> sees it too", the note after a colon. */
export function ackBody(name: string, note: string | undefined): string {
  const head = `${name} sees it too`;
  return note ? `${head}: ${note}` : head;
}

export function registerOpenReportsRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: OpenReportsRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const session: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  ];
  r.use("/api/assets/:id/open-reports", ...session);
  r.use("/api/assets/:id/open-reports/*", ...session);
  const limiter =
    opts.limiter ?? new RateLimiter({ attempts: REPORT_LIMIT, windowMs: REPORT_WINDOW_MS });
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const notFound = (c: Context) => c.json({ error: "not_found" }, 404);

  r.get("/api/assets/:id/open-reports", (c) => {
    const asset = readableAsset(runtime, c.get("session"), c.req.param("id"));
    if (!asset) return notFound(c);
    c.header("Cache-Control", "no-store");
    return c.json(openReportsOf(runtime, asset.entity_id));
  });

  r.post("/api/assets/:id/open-reports/ack", async (c) => {
    const s = c.get("session");
    const ip = ipOf(c);
    const now = runtime.now();
    // Every attempt counts, like `/report`: the limit guards the log, not only the successes.
    const key = `ip:${ip ?? "unknown"}`;
    const verdict = limiter.check(key, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_reports", retry_after_s: verdict.retryAfterS }, 429);
    }
    limiter.fail(key, now);

    const asset = readableAsset(runtime, s, c.req.param("id"));
    if (!asset) return notFound(c);
    // Contracts §68.1: «Seen it too» is a comment, and a viewer writes none (they use /report).
    const me = sessionActor(s);
    if (!me || roleAt(me, asset.fields.site_id) === "viewer") {
      return c.json({ error: "forbidden" }, 403);
    }
    let body: unknown = {};
    const raw = await c.req.text();
    if (raw.trim() !== "") {
      try {
        body = JSON.parse(raw);
      } catch {
        return c.json({ error: "invalid" }, 400);
      }
    }
    if (!isRecord(body)) return c.json({ error: "invalid" }, 400);
    let note: string | undefined;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== "string") return c.json({ error: "invalid" }, 400);
      const trimmed = body.note.trim();
      if (trimmed.length > ACK_NOTE_MAX) return c.json({ error: "invalid" }, 400);
      if (trimmed !== "") note = trimmed;
    }
    const newest = openRequestsOf(runtime, asset.entity_id)[0];
    if (!newest) return c.json({ error: "no_open_report" }, 404);

    const person = runtime.authority.store.get("person", s.person_id);
    const name =
      (person?.cls === "editable" ? str(person.fields, "name")?.trim() : null) || "Someone";
    const write: InstanceWrite = {
      entity: "comment",
      entity_id: ulid(now),
      kind: "append",
      payload: {
        entity: "request",
        entity_id: newest.entity_id,
        body: ackBody(name, note),
        // The operator asked for it: the row names them, the op is the server's (instance-signed).
        by: s.person_id,
        at: now,
      },
    };
    const res = await runtime.instanceOps([write]);
    if (res.rejected.length > 0) {
      const reason = res.rejected[0]?.reason;
      return c.json(reason ? { error: "rejected", reason } : { error: "rejected" }, 409);
    }
    const number = str(newest.fields, "number");
    runtime.audit({
      who: s.person_id,
      what: "request_seen_too",
      node: s.node_id,
      ip,
      detail: { request_id: newest.entity_id, number, asset_id: asset.entity_id },
    });
    return c.json({ request_number: number });
  });

  app.route("/", r);
}
