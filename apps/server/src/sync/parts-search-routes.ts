// `GET /api/parts/search?q=&site=&limit=` (contracts §72.5): the server's parts search over its
// in-memory FTS5 index (`parts-search.ts`), for the desktop parts picker before the first sync has
// brought a site's parts and for integrations; the web's device search answers offline. A session;
// technicians, viewers and up at the site (contracts §68: the role at each site, `roleAt`) —
// operators everywhere 403, `site` of another plant 404, `site` where the person is an operator
// 403. Results are filtered by the person's readable sites (`readFilter` for `part`).

import { readsLikeTechnician, roleAt, siteRoleGroups } from "@lkup/schema";
import { Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** Results per call by default and at most. */
export const PARTS_SEARCH_LIMIT = 20;
export const PARTS_SEARCH_LIMIT_MAX = 100;
/** Longest query text taken. */
export const PARTS_SEARCH_QUERY_MAX = 200;

export interface PartsSearchRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
}

export function registerPartsSearchRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: PartsSearchRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const notRestoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const auth = requireSession(runtime);

  r.get("/api/parts/search", notRestoring, gate, auth, (c) => {
    const me = sessionActor(c.get("session"));
    if (!me || !siteRoleGroups(me).some((g) => readsLikeTechnician(g.role))) {
      return c.json({ error: "forbidden" }, 403);
    }
    const q = (c.req.query("q") ?? "").trim();
    if (q === "" || q.length > PARTS_SEARCH_QUERY_MAX) {
      return c.json({ error: "invalid", detail: `q: 1–${PARTS_SEARCH_QUERY_MAX} characters` }, 400);
    }
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined || rawLimit === "" ? PARTS_SEARCH_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > PARTS_SEARCH_LIMIT_MAX) {
      return c.json({ error: "invalid", detail: `limit: 1–${PARTS_SEARCH_LIMIT_MAX}` }, 400);
    }
    const site = c.req.query("site") || null;
    if (site !== null) {
      if (!me.site_ids.includes(site)) return c.json({ error: "not_found" }, 404);
      if (!readsLikeTechnician(roleAt(me, site))) return c.json({ error: "forbidden" }, 403);
    }
    const results = runtime.partsSearch.search(me, q, { site, limit });
    c.header("Cache-Control", "no-store");
    return c.json({ engine: runtime.partsSearch.engine, results });
  });

  app.route("/", r);
}
