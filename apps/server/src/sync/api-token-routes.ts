// Contracts §115.4: the admin routes of the API tokens — make, list, revoke. Session role `admin`
// only (each line is in p8's `ADMIN_ENDPOINTS`); a token itself can never reach them (`requireSession`
// knows sessions only). The secret leaves the server once, in the `201` of the make route; the list
// never carries it, nor the hash, nor the node's key.

import { isPersonalTokenScope } from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import {
  ADMIN_TOKEN_MUST_EXPIRE,
  API_TOKEN_NAME_MAX,
  type ApiTokenRow,
  type ApiTokenState,
  allTokens,
  expiresDaysOf,
} from "./api-tokens.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/** One token as `GET /api/admin/api-tokens` lists it (`id` is the token node's id). */
export interface ApiTokenSummary {
  id: string;
  name: string;
  person_id: string;
  person_name: string;
  scope: ApiTokenRow["scope"];
  /** Contracts §123.12 (4): an AI assistant may make changes with this token. */
  assistant_writes: boolean;
  hint: string;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  state: ApiTokenState;
}

export interface ApiTokenRouteOptions {
  /** Overrides `MIN_CLIENT_VERSION` (tests); the same gate as every other admin route (§7). */
  minClientVersion?: string;
  clientIp?: (c: Context) => string | null;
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

/**
 * Every token, newest first, as the admin sees it: never the hash or the node's key. A person's own
 * tokens — the calendar link (contracts §158.1) and the phone's notification token (§174.1) — are
 * theirs, not integrations: they are not listed here.
 */
export function listApiTokens(runtime: SyncRuntime): ApiTokenSummary[] {
  const store = runtime.authority.store;
  return allTokens(runtime.db)
    .filter((row) => !isPersonalTokenScope(row.scope))
    .map((row) => {
      const person = store.get("person", row.person_id);
      const name = person?.cls === "editable" ? person.fields.name : null;
      return {
        id: row.node_id,
        name: row.name,
        person_id: row.person_id,
        person_name: typeof name === "string" ? name : "",
        scope: row.scope,
        assistant_writes: row.assistant_writes === 1,
        hint: row.hint,
        created_by: row.created_by,
        created_at: row.created_at,
        expires_at: row.expires_at,
        last_used_at: row.last_used_at,
        revoked_at: row.revoked_at,
        revoked_by: row.revoked_by,
        state: runtime.apiTokens.state(row),
      };
    });
}

export function registerApiTokenRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ApiTokenRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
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
  r.use("/api/admin/api-tokens", ...guards);
  r.use("/api/admin/api-tokens/*", ...guards);

  r.get("/api/admin/api-tokens", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ tokens: listApiTokens(runtime) });
  });

  r.post("/api/admin/api-tokens", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = await readJson(c);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const expires = expiresDaysOf(body?.expires_days);
    // Contracts §123.12 (4): absent = off; a boolean; on only for a «Read and write» token
    const assistantWrites = body?.assistant_writes === undefined ? false : body.assistant_writes;
    if (
      !body ||
      name.length === 0 ||
      name.length > API_TOKEN_NAME_MAX ||
      typeof body.person_id !== "string" ||
      (body.scope !== "read" && body.scope !== "write") ||
      typeof assistantWrites !== "boolean" ||
      (assistantWrites && body.scope !== "write") ||
      expires === null
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    // Decision 11a: «never» is not for a person who is an admin at any site (the highest role).
    if (expires.days === null && runtime.roleOf(body.person_id) === "admin") {
      return c.json({ error: "invalid", reason: ADMIN_TOKEN_MUST_EXPIRE }, 400);
    }
    const session = c.get("session");
    const made = await runtime.apiTokens.create({
      name,
      personId: body.person_id,
      scope: body.scope,
      assistantWrites,
      days: expires.days,
      by: session.person_id,
    });
    if (!made.ok) return c.json({ error: made.error }, made.status);
    const { row } = made;
    runtime.audit({
      who: session.person_id,
      what: "api_token_created",
      node: session.node_id,
      ip: opts.clientIp?.(c) ?? null,
      detail: {
        token_id: row.node_id,
        person_id: row.person_id,
        scope: row.scope,
        assistant_writes: row.assistant_writes === 1,
        expires_at: row.expires_at,
        hint: row.hint,
      },
    });
    return c.json(
      {
        id: row.node_id,
        token: made.secret,
        hint: row.hint,
        name: row.name,
        person_id: row.person_id,
        scope: row.scope,
        assistant_writes: row.assistant_writes === 1,
        expires_at: row.expires_at,
      },
      201,
    );
  });

  r.delete("/api/admin/api-tokens/:id", (c) => {
    const id = c.req.param("id");
    const row = runtime.apiTokens.rowOf(id);
    // A person's calendar link and a phone's notification token are theirs to turn off (contracts
    // §158.1, §174.1): not found for the admin's route.
    if (!row || isPersonalTokenScope(row.scope)) return c.json({ error: "token_not_found" }, 404);
    const session = c.get("session");
    // A revoked one answers 204 again, without a second audit row.
    if (runtime.apiTokens.revoke(id, session.person_id)) {
      runtime.audit({
        who: session.person_id,
        what: "api_token_revoked",
        node: session.node_id,
        ip: opts.clientIp?.(c) ?? null,
        detail: { token_id: id, person_id: row.person_id },
      });
    }
    return c.body(null, 204);
  });

  app.route("/", r);
}
