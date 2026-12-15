// Contracts §160: the routes of the wall board. Two families on purpose:
//  - `/api/admin/boards` — a session of role `admin` (each line is in p8's `ADMIN_ENDPOINTS`) makes
//    the board of ONE site, lists the boards and revokes one. The secret leaves the server once, in
//    the pairing address of the `201` (`<origin>/board#t=<secret>`: the token is in the fragment, which
//    a browser never sends and no server logs); the list never carries it, nor the hash.
//  - `GET /api/board/data` — the screen calls it with `Authorization: Bearer lkboard_…`. No session,
//    no client version gate; one `401` for every refusal. Sessions, `lkup_` tokens, device links and
//    a station's session never pass here, and a board secret never passes anywhere else.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { WindowMarks } from "./api-guard.ts";
import {
  BOARD_NAME_MAX,
  BOARD_SECRET_RE,
  BoardDevices,
  type BoardRow,
  boardByHash,
  boardById,
  boardSecretHash,
  buildBoardData,
} from "./board-devices.ts";
import { bearerSecret, sameHash } from "./lk-device-routes.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/** Requests a board may make a minute; the next one is `429 rate_limited`. */
export const BOARD_REQUESTS = 30;
export const BOARD_WINDOW_MS = 60 * 1000;
/** Refused secrets per address per window; the next try is `429 rate_limited`. */
export const BOARD_ADDRESS_ATTEMPTS = 20;
export const BOARD_ADDRESS_WINDOW_MS = 10 * 60 * 1000;

export interface BoardRouteOptions {
  /** Overrides `MIN_CLIENT_VERSION` (tests); the same gate as every other admin route (§7). */
  minClientVersion?: string;
  clientIp?: (c: Context) => string | null;
  /** The server's version: the screen reloads when it changes (contracts §160.5). */
  version: string;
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

export function registerBoardRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: BoardRouteOptions,
): void {
  const boards = new BoardDevices(runtime);
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  // ----- the admin routes (contracts §160.2) -------------------------------------------------

  const admin = new Hono<SyncEnv>();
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
  // Both spellings: Hono's `/x/*` also matches `/x`, but the bare path is the documented one.
  admin.use("/api/admin/boards", ...guards);
  admin.use("/api/admin/boards/*", ...guards);

  admin.get("/api/admin/boards", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ boards: boards.summaries() });
  });

  admin.post("/api/admin/boards", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = await readJson(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (
      !body ||
      typeof body.site_id !== "string" ||
      name.length === 0 ||
      name.length > BOARD_NAME_MAX
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    const session = c.get("session");
    const made = boards.create({ name, siteId: body.site_id, by: session.person_id });
    if (!made.ok) return c.json({ error: made.error }, made.status);
    const { row, secret } = made;
    runtime.audit({
      who: session.person_id,
      what: "board_created",
      node: session.node_id,
      ip: ipOf(c),
      detail: { board_id: row.id, site_id: row.site_id, name: row.name, hint: row.hint },
    });
    // The address links in messages point at (§32); the request's own origin when the plant has none.
    // The token goes in the fragment: a browser does not send it, so no log of any server holds it.
    const base = (runtime.linkUrl() ?? new URL(c.req.url).origin).replace(/\/+$/, "");
    return c.json({ board: boards.summaryOf(row), url: `${base}/board#t=${secret}` }, 201);
  });

  admin.delete("/api/admin/boards/:id", (c) => {
    const id = c.req.param("id");
    const row = boardById(runtime.db, id);
    if (!row) return c.json({ error: "not_found" }, 404);
    const session = c.get("session");
    // A revoked one answers 204 again, without a second audit row.
    if (boards.revoke(id, session.person_id)) {
      runtime.audit({
        who: session.person_id,
        what: "board_revoked",
        node: session.node_id,
        ip: ipOf(c),
        detail: { board_id: id, site_id: row.site_id },
      });
    }
    return c.body(null, 204);
  });

  app.route("/", admin);

  // ----- the screen's route (contracts §160.3) -----------------------------------------------

  const addressLimiter = new RateLimiter({
    attempts: BOARD_ADDRESS_ATTEMPTS,
    windowMs: BOARD_ADDRESS_WINDOW_MS,
  });
  const boardLimiter = new RateLimiter({ attempts: BOARD_REQUESTS, windowMs: BOARD_WINDOW_MS });
  const refusedMarks = new WindowMarks(BOARD_ADDRESS_WINDOW_MS);

  const screen = new Hono();
  screen.get("/api/board/data", (c) => {
    // On every answer, the refusals too: the page holds a wall's worth of the plant, nothing is stored on the way.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    const now = runtime.now();
    const ip = ipOf(c);
    const header = c.req.header("authorization");
    const secret = header === undefined ? null : bearerSecret(header);
    let row: BoardRow | undefined;
    let known: BoardRow | undefined;
    let reason: "malformed" | "unknown" | "revoked" | "site_gone" = "malformed";
    // A format check before any lookup; then the hash, by the unique index, compared in constant time.
    if (secret !== null && BOARD_SECRET_RE.test(secret)) {
      const hash = boardSecretHash(secret);
      const found = boardByHash(runtime.db, hash);
      if (found && sameHash(found.token_hash, hash)) {
        known = found;
        if (found.revoked_at !== null) reason = "revoked";
        else if (!boards.siteOf(found)) reason = "site_gone";
        else row = found;
      } else {
        reason = "unknown";
      }
    }
    if (!row) {
      // Missing, malformed, unknown, revoked and a gone site are ONE answer; the reason is only in
      // the audit, never the secret. A header that was never sent is not a tried secret.
      if (header === undefined || header.trim() === "")
        return c.json({ error: "unauthorized" }, 401);
      const key = ip ?? "unknown";
      const verdict = addressLimiter.check(key, now);
      if (!verdict.allowed) {
        c.header("Retry-After", String(verdict.retryAfterS));
        return c.json({ error: "rate_limited" }, 429);
      }
      addressLimiter.fail(key, now);
      if (refusedMarks.first(key, now)) {
        runtime.audit({
          what: "board_refused",
          ip,
          detail: known ? { reason, board_id: known.id } : { reason },
        });
      }
      return c.json({ error: "unauthorized" }, 401);
    }
    const verdict = boardLimiter.check(row.id, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "rate_limited" }, 429);
    }
    boardLimiter.fail(row.id, now);
    boards.touch(row.id, now);
    return c.json(buildBoardData(runtime, row.site_id, opts.version, now));
  });

  app.route("/", screen);
}
