// What a manager may know of the floor-only remarks (contracts §169.2). A floor-only remark never
// reaches a manager's or viewer's device (§165.2): its words, its photos, its voice note and its
// answers stay with the operators, the technicians and the administrators. The owner's rule (21.10)
// is that managers still see the **number**, so the server — which holds every remark — counts:
// `GET /api/floor-remarks` answers, for each site where the session is a manager or an administrator,
// `{ site_id, date, today, machines }` and nothing else: how many floor-only remarks were sent on
// the site's date, and per machine how many sit in the repeat window (§169.4) — numbers, never an
// id, a title, a text, a reporter, a time of day or a status. An operator, a technician and a viewer
// are refused (`403`): the first two read the remarks themselves, the viewer is no lead.

import {
  isFloorOnlyRemark,
  type ReliabilityAsset,
  type RepeatRemark,
  type RepeatWorkOrder,
  recentRemarks,
  roleAt,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { type Hono, Hono as HonoApp, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { type RuleContext, siteClock } from "./notify-rules.ts";
import { assetOf } from "./reliability-routes.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** One site's answer: numbers only. */
export interface FloorRemarkSite {
  site_id: string;
  /** The site's calendar date (`YYYY-MM-DD`) `today` counts. */
  date: string;
  /** Floor-only remarks created on that date. */
  today: number;
  /** Per machine: floor-only remarks in the repeat window, after its last real work order. */
  machines: Record<string, number>;
}

export interface FloorRemarkBody {
  sites: FloorRemarkSite[];
}

function liveEditable(state: unknown): state is EditableState {
  const s = state as EditableState | undefined;
  return s?.cls === "editable" && !s.fields.deleted_at;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** The live floor-only remarks of a site, by their `created_at`. */
export function floorOnlyRemarks(
  siteId: string,
  ctx: Pick<RuleContext, "scan">,
): Array<{ id: string; asset_id: string | null; created_at: number }> {
  const out: Array<{ id: string; asset_id: string | null; created_at: number }> = [];
  for (const r of ctx.scan("request")) {
    if (!liveEditable(r) || r.fields.site_id !== siteId || !isFloorOnlyRemark(r.fields)) continue;
    const created = num(r.fields.created_at);
    if (created === null) continue;
    out.push({ id: r.entity_id, asset_id: str(r.fields.asset_id), created_at: created });
  }
  return out;
}

/** The work orders the repeat rule cuts at (§169.4), live ones only; the asset tree beside them. */
export function repeatContext(ctx: Pick<RuleContext, "scan">): {
  workOrders: RepeatWorkOrder[];
  assets: ReliabilityAsset[];
} {
  const workOrders: RepeatWorkOrder[] = [];
  for (const w of ctx.scan("work_order")) {
    if (w.cls !== "editable") continue;
    workOrders.push({
      asset_id: str(w.fields.asset_id),
      type: str(w.fields.type) ?? "corrective",
      quick_fix: w.fields.quick_fix === true || w.fields.quick_fix === 1,
      created_at: num(w.fields.created_at),
      deleted: w.fields.deleted_at != null,
    });
  }
  const assets: ReliabilityAsset[] = [];
  for (const a of ctx.scan("asset")) if (a.cls === "editable") assets.push(assetOf(a));
  return { workOrders, assets };
}

/** One site's figures at `now` (the site's zone is `zone`). */
export function floorRemarkSite(
  siteId: string,
  now: number,
  zone: string,
  ctx: Pick<RuleContext, "scan">,
): FloorRemarkSite {
  const date = siteClock(now, zone).date;
  const remarks = floorOnlyRemarks(siteId, ctx);
  const today = remarks.filter((r) => siteClock(r.created_at, zone).date === date).length;
  const { workOrders, assets } = repeatContext(ctx);
  const repeat: RepeatRemark[] = remarks;
  const machines: Record<string, number> = {};
  for (const [machine, v] of recentRemarks(repeat, workOrders, assets, now)) {
    machines[machine] = v.count;
  }
  return { site_id: siteId, date, today, machines };
}

export interface FloorRemarksRouteOptions {
  minClientVersion?: string;
}

export function registerFloorRemarksRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: FloorRemarksRouteOptions = {},
): void {
  const r = new HonoApp<SyncEnv>();
  const session: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  ];
  r.use("/api/floor-remarks", ...session);

  r.get("/api/floor-remarks", (c) => {
    const actor = sessionActor(c.get("session"));
    const store = runtime.authority.store;
    const now = runtime.now();
    const sites: FloorRemarkSite[] = [];
    for (const siteId of actor?.site_ids ?? []) {
      const role = actor ? roleAt(actor, siteId) : null;
      if (role !== "manager" && role !== "admin") continue;
      const site = store.get("site", siteId);
      const zone = site?.cls === "editable" ? (str(site.fields.timezone) ?? "UTC") : "UTC";
      sites.push(
        floorRemarkSite(siteId, now, zone, {
          scan: (entity) => store.scan(entity),
        }),
      );
    }
    if (sites.length === 0) return c.json({ error: "forbidden" }, 403);
    c.header("Cache-Control", "no-store");
    const body: FloorRemarkBody = { sites };
    return c.json(body);
  });

  app.route("/", r);
}
