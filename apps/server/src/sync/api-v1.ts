// The REST API v1 (contracts §115.5): `Authorization: Bearer lkup_…` under `/api/v1`, for programs,
// not for the app — so no client version gate, no CORS of its own (the app-wide middleware answers
// only the app's origins) and no session: `/api/v1` never accepts a session token, and
// `requireSession` never accepts an API token (another hash domain).
//
// The gate, in this order: `restoring` → 503; a body above 256 KB declared → 413; the token (only
// the header; a missing one, an unknown, revoked, expired one or one of a person who is gone is one
// and the same `401 invalid_token`, the reason only in the audit); the token's rate limits; the
// scope (a write with a `read` token is 403 before any body is read); the last-use touch. Every
// answer is JSON with `Cache-Control: no-store`, errors `{ error, message, detail? }`. The token and
// its rate limits are `ApiGuard` (`api-guard.ts`, contracts §123.4), shared with `/api/mcp`.
//
// This file holds the gate, `me` and the reads (list, get per resource, `api-read.ts`); the writes
// with `Idempotency-Key` (`api-write.ts`) and `openapi.json` (`api-openapi.ts`) join the same router.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { cursorSealerOf } from "./api-cursor.ts";
import { ApiGuard } from "./api-guard.ts";
import { API_BODY_MAX, type ApiEnv, apiError } from "./api-http.ts";
import { registerApiOpenApi } from "./api-openapi.ts";
import {
  type ApiFailure,
  getRecord,
  listQueue,
  listRecords,
  parseGetQuery,
  parseListQuery,
} from "./api-read.ts";
import { API_RESOURCES, type ApiResource } from "./api-resources.ts";
import { registerApiWrites } from "./api-write.ts";
import type { SyncRuntime } from "./runtime.ts";

// The token gate moved to `api-guard.ts` (contracts §123.4); its limits are still named here.
export {
  API_ADDRESS_ATTEMPTS,
  API_ADDRESS_WINDOW_MS,
  API_TOKEN_REQUESTS,
  API_TOKEN_WINDOW_MS,
  API_TOKEN_WRITES,
} from "./api-guard.ts";
// The shared pieces live in `api-http.ts`; the router's own users import them from here.
export {
  API_BODY_MAX,
  API_ERRORS,
  type ApiAuth,
  type ApiEnv,
  type ApiErrorCode,
  apiError,
} from "./api-http.ts";

/** The one route that needs no token (contracts §115.11). */
export const OPENAPI_PATH = "/api/v1/openapi.json";

export interface ApiV1Options {
  /** The peer address for the audit log and the address limit; absent under `app.request()`. */
  clientIp?: (c: Context) => string | null;
  /** The product version for `info.version` of the OpenAPI document. */
  version?: string;
  /**
   * The token gate (contracts §123.4). `createApp` makes ONE and gives it to the MCP endpoint as well,
   * so a token has one budget across both; absent, the router makes its own.
   */
  guard?: ApiGuard;
  /** Injected by tests: the ids a filtered page walks at most (default `LIST_SCAN_MAX`). */
  scanMax?: number;
}

function failure(c: Context, f: ApiFailure): Response {
  return apiError(c, f.status, f.error, f.detail);
}

/**
 * Mounts `/api/v1` on the app (before the `/api/*` catch-all) and returns the router, so the
 * writes and the OpenAPI route of pass B join it and a test can list its routes.
 */
export function registerApiV1(
  app: Hono,
  runtime: SyncRuntime,
  opts: ApiV1Options = {},
): Hono<ApiEnv> {
  const v1 = new Hono<ApiEnv>().basePath("/api/v1");
  const guard = opts.guard ?? new ApiGuard(runtime, { clientIp: opts.clientIp });

  const gate: MiddlewareHandler<ApiEnv> = async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (runtime.restoring) return apiError(c, 503, "restoring");
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > API_BODY_MAX) return apiError(c, 413, "too_large");
    if (c.req.path === OPENAPI_PATH && c.req.method === "GET") return next();

    // ----- the token: the header only, never a query parameter, a cookie or the body -----
    const verified = guard.verify(c, "rest");
    if (verified instanceof Response) return verified;
    const { token: row, ip } = verified;

    // ----- the token's limits: 600 requests and 120 writes (POST, PATCH) a minute -----
    const write = c.req.method === "POST" || c.req.method === "PATCH";
    const limited = guard.count(row, c, "rest", write);
    if (limited) return limited;

    // ----- the scope: before any body is read -----
    if (write && row.scope === "read") return apiError(c, 403, "read_only_token");
    runtime.apiTokens.touch(row.node_id);
    const actor = runtime.authority.getActor(row.person_id);
    if (!actor) {
      c.header("WWW-Authenticate", 'Bearer error="invalid_token"');
      return apiError(c, 401, "invalid_token");
    }
    c.set("api", { token: row, actor, ip });
    return next();
  };

  v1.use("*", gate);

  // ----- who am I -----
  v1.get("/me", (c) => {
    const { token, actor } = c.get("api");
    const person = runtime.authority.store.get("person", token.person_id);
    const fields = person?.fields ?? {};
    return c.json({
      data: {
        person: {
          id: token.person_id,
          name: typeof fields.name === "string" ? fields.name : "",
          email: typeof fields.email === "string" ? fields.email : null,
        },
        role: actor.role,
        site_ids: [...actor.site_ids],
        site_roles:
          actor.site_roles ?? Object.fromEntries(actor.site_ids.map((s) => [s, actor.role])),
        token: {
          id: token.node_id,
          name: token.name,
          scope: token.scope,
          expires_at: token.expires_at,
        },
      },
    });
  });

  // ----- the reads of every resource -----
  const mountReads = (resource: ApiResource): void => {
    v1.get(`/${resource.path}`, async (c) => {
      const { actor } = c.get("api");
      const q = parseListQuery(resource, new URL(c.req.url).searchParams);
      if ("ok" in q) return failure(c, q);
      // the cursors are sealed with a key of the instance (`api-cursor.ts`)
      const sealer = await cursorSealerOf(runtime);
      // one list computation at a time in the process, the event loop let in between
      const page = await listQueue.run(() =>
        listRecords(runtime, actor, resource, q, { sealer, scanMax: opts.scanMax }),
      );
      if (!page.ok) return failure(c, page);
      return c.json({
        data: page.data,
        next_cursor: page.next_cursor,
        sync_token: page.sync_token,
      });
    });
    v1.get(`/${resource.path}/:id`, (c) => {
      const { actor } = c.get("api");
      const q = parseGetQuery(new URL(c.req.url).searchParams);
      if ("ok" in q) return failure(c, q);
      const record = getRecord(runtime, actor, resource, c.req.param("id"), q.include_deleted);
      return record ? c.json({ data: record }) : apiError(c, 404, "not_found");
    });
  };
  for (const resource of API_RESOURCES) mountReads(resource);

  // The writes with `Idempotency-Key` (`api-write.ts`) and the OpenAPI document (`api-openapi.ts`,
  // the one route the gate lets through without a token), BEFORE the catch-all below (Hono
  // answers in the order routes were registered).
  registerApiWrites(v1, runtime);
  registerApiOpenApi(v1, opts.version ?? "0.0.0");

  // Anything else under /api/v1 (after the token, so nothing leaks to a stranger).
  v1.all("*", (c) => apiError(c, 404, "not_found"));
  // Method and path only: a thrown message could carry a piece of the request.
  v1.onError((err, c) => {
    console.error(
      `[lkup] unhandled error on ${c.req.method} ${c.req.path} (${err instanceof Error ? err.name : "thrown"})`,
    );
    return apiError(c, 500, "internal_error");
  });

  app.route("/", v1);
  return v1;
}
