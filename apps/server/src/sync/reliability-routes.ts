// The server's reliability figures and the check (contracts §55, decision 6 — the owner,
// 2026-09-29). The device computes MTBF, MTTR and availability from its replica and its figures
// have priority; the server computes the same with the same pure functions (`reliabilityReport`
// of @lkup/schema) over the authority's projection for the actor — as the export reads it — so
// they keep counting while a device is off (an open stop runs to the server's now). Back online,
// the device fetches `GET /api/reliability` and shows the difference.
//
// Seen times: `downtime_seen` (server-only, migration 0019) keeps the server clock when the
// authority accepted a stop's create and the op that first gave it an end — written from
// `onAccepted`, so never for a replay or a recovery (a restored plant has no seen times and no
// conflicts), and not while the demo plant is imported (`holdSideEffects`). A stop's time that
// differs from what the server saw by more than 15 minutes is a time conflict until a manager
// resolves it: `POST /api/reliability/stops/:id/resolve` keeps the device's time or commits an
// instance-signed update of that field to the seen time (§18's pattern), audited as
// `downtime_time_resolved`.

import {
  type AssetReliability,
  byMachine,
  downtimeReasonOf,
  isFailure,
  type ProblemCodeCount,
  type ReliabilityAsset,
  type ReliabilityFigures,
  type ReliabilityPeriod,
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  readsLikeTechnician,
  reliabilityReason,
  reliabilityReport,
  roleAt,
  roleAtLeast,
  type StopTimeConflict,
  type StopTimeField,
  siteRoleGroups,
  stopCounts,
  stopTimeConflicts,
  type UnspecifiedStops,
} from "@lkup/schema";
import type { ActorCtx, EditableState, EntityState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { allSeen, type SeenRow, seenOf, writeResolved } from "./downtime-seen.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

// ----- the figures -------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * A stop as the figures read it. `plannedDefs`: the configurable downtime reasons marked planned
 * (contracts §86.2) — a stop naming one reads as the built-in `planned` (`reliabilityReason`).
 */
export function stopOf(
  s: EditableState,
  plannedDefs: ReadonlySet<string> = new Set(),
): ReliabilityStop {
  const reason = downtimeReasonOf(s.fields.reason);
  const defId = str(s.fields.reason_def_id);
  return {
    id: s.entity_id,
    asset_id: str(s.fields.asset_id) ?? "",
    started_at: num(s.fields.started_at) ?? 0,
    ended_at: num(s.fields.ended_at),
    reason: reliabilityReason(reason, { planned: defId !== null && plannedDefs.has(defId) }),
    deleted: s.fields.deleted_at != null,
  };
}

/** The ids of the configurable downtime reasons marked planned (deleted ones too: history). */
export function plannedDefsOf(states: readonly EntityState[]): Set<string> {
  const out = new Set<string>();
  for (const s of states) {
    if (s.cls === "editable" && s.entity === "downtime_reason_def" && s.fields.planned === true)
      out.add(s.entity_id);
  }
  return out;
}

export function assetOf(s: EditableState): ReliabilityAsset {
  return {
    id: s.entity_id,
    kind: str(s.fields.kind),
    parent_id: str(s.fields.parent_id),
    deleted: s.fields.deleted_at != null,
  };
}

export function workOrderOf(s: EditableState): ReliabilityWorkOrder {
  return {
    id: s.entity_id,
    asset_id: str(s.fields.asset_id),
    type: str(s.fields.type) ?? "corrective",
    status: str(s.fields.status) ?? "open",
    closed_at: num(s.fields.closed_at),
    problem_code_id: str(s.fields.problem_code_id),
    deleted: s.fields.deleted_at != null,
  };
}

/** Whether a stop counts in the period cut at now (contracts §155.2: the one rule, in `@lkup/schema`). */
export { stopCounts };

export interface ReliabilityScope {
  /** The sites the scope covers (one asset's site for the asset card). */
  site_ids: readonly string[];
  /** One asset, or every asset of the sites. */
  asset_id: string | null;
}

export interface TimeConflictBody extends StopTimeConflict {
  event_id: string;
  asset_id: string;
}

export interface ReliabilityBody {
  computed_at: number;
  figures: ReliabilityFigures;
  assets: AssetReliability[];
  asset_count: number;
  top_problem_codes: ProblemCodeCount[];
  /** The stops without a reason in the period: in no figure, named (contracts §144). */
  unspecified: UnspecifiedStops;
  time_conflicts: TimeConflictBody[];
  /** The breakdown stops the server counted open (to `computed_at`), for the device's reasons. */
  open_stops: Array<{ event_id: string; asset_id: string; started_at: number }>;
}

/**
 * The server's figures for the actor's view of a scope and period: the same pure functions as
 * the device's, over the projection for the actor, open stops cut at `now`, and the time
 * conflicts of the breakdown stops that count.
 */
export function serverReliability(
  states: readonly EntityState[],
  seen: ReadonlyMap<string, SeenRow>,
  scope: ReliabilityScope,
  period: ReliabilityPeriod,
  now: number,
): ReliabilityBody {
  const sites = new Set(scope.site_ids);
  const inSites = (s: EditableState): boolean => sites.has(str(s.fields.site_id) ?? "");
  // The sites' assets (deleted ones too, so a stop on a part deleted since finds its machine),
  // stops and work orders; `byMachine` narrows them to the scope and moves parts to machines.
  const assets: ReliabilityAsset[] = [];
  const stops: ReliabilityStop[] = [];
  const workOrders: ReliabilityWorkOrder[] = [];
  // Contracts §86.2: org-wide defs have no site, so they are read before the sites' filter.
  const plannedDefs = plannedDefsOf(states);
  for (const s of states) {
    if (s.cls !== "editable" || !inSites(s)) continue;
    if (s.entity === "asset") assets.push(assetOf(s));
    else if (s.entity === "downtime_event") stops.push(stopOf(s, plannedDefs));
    else if (s.entity === "work_order") workOrders.push(workOrderOf(s));
  }
  const scoped = byMachine(stops, workOrders, assets, scope.asset_id);
  const report = reliabilityReport(scoped.stops, scoped.workOrders, scoped.assetIds, period, now);
  // Conflicts and open stops name the asset the stop was recorded on, not its machine.
  const inScope = new Set(scoped.stops.map((s) => s.id));
  const counted = stops.filter(
    (s) => inScope.has(s.id) && isFailure(s) && stopCounts(s, period, now),
  );
  const conflicts: TimeConflictBody[] = [];
  for (const s of counted) {
    for (const c of stopTimeConflicts(s, seen.get(s.id) ?? null)) {
      conflicts.push({ event_id: s.id, asset_id: s.asset_id, ...c });
    }
  }
  conflicts.sort((a, b) => b.device_at - a.device_at || (a.event_id < b.event_id ? -1 : 1));
  return {
    computed_at: now,
    ...report,
    time_conflicts: conflicts,
    open_stops: counted
      .filter((s) => s.ended_at === null)
      .map((s) => ({ event_id: s.id, asset_id: s.asset_id, started_at: s.started_at }))
      .sort((a, b) => a.started_at - b.started_at || (a.event_id < b.event_id ? -1 : 1)),
  };
}

// ----- routes ------------------------------------------------------------------------------

export interface ReliabilityRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
}

const atLeast = roleAtLeast;

/** `?from=` / `?to=`: a unix-ms integer; undefined when absent or malformed. */
function parseTime(raw: string | undefined): number | undefined {
  return raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const isField = (v: unknown): v is StopTimeField => v === "started_at" || v === "ended_at";

export function registerReliabilityRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ReliabilityRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const notRestoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const auth = requireSession(runtime);
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const actorOf = (c: Context<SyncEnv>): ActorCtx | undefined =>
    runtime.authority.getActor(c.get("session").person_id);

  // Technicians and up of the site, and viewers (a read, contracts §68.1); operators 403, another
  // site 404 (contracts §55). Per site (§68.2): a site where the person is an operator is 403,
  // and "all sites" means the sites where the role allows.
  r.get("/api/reliability", notRestoring, gate, auth, (c) => {
    const session = c.get("session");
    const actor = actorOf(c);
    const me = sessionActor(session);
    if (!actor || !me) return c.json({ error: "forbidden" }, 403);
    if (!siteRoleGroups(me).some((g) => readsLikeTechnician(g.role)))
      return c.json({ error: "forbidden" }, 403);
    const readable = me.site_ids.filter((s) => readsLikeTechnician(roleAt(me, s)));
    const from = parseTime(c.req.query("from"));
    const to = parseTime(c.req.query("to"));
    if (from === undefined || to === undefined || from >= to) {
      return c.json({ error: "invalid", detail: "from and to (unix ms, from < to)" }, 400);
    }
    const siteId = c.req.query("site_id") || null;
    const assetId = c.req.query("asset_id") || null;
    if (siteId !== null && !actor.site_ids.includes(siteId)) {
      return c.json({ error: "not_found" }, 404);
    }
    if (siteId !== null && !readable.includes(siteId)) return c.json({ error: "forbidden" }, 403);
    let siteIds: string[] = siteId ? [siteId] : readable;
    if (assetId !== null) {
      const asset = runtime.authority.store.get("asset", assetId);
      const assetSite = asset?.cls === "editable" ? str(asset.fields.site_id) : null;
      if (!assetSite || !actor.site_ids.includes(assetSite) || (siteId && siteId !== assetSite)) {
        return c.json({ error: "not_found" }, 404);
      }
      if (!readable.includes(assetSite)) return c.json({ error: "forbidden" }, 403);
      siteIds = [assetSite];
    }
    const body = serverReliability(
      runtime.authority.projectionFor(actor),
      allSeen(runtime.db),
      { site_ids: siteIds, asset_id: assetId },
      { from, to },
      runtime.now(),
    );
    c.header("Cache-Control", "no-store");
    return c.json(body);
  });

  // Managers and up of the stop's site, online only (contracts §55).
  r.post("/api/reliability/stops/:id/resolve", notRestoring, gate, auth, async (c) => {
    const session = c.get("session");
    if (!atLeast(session.role, "manager")) return c.json({ error: "forbidden" }, 403);
    const actor = actorOf(c);
    if (!actor) return c.json({ error: "forbidden" }, 403);
    const eventId = c.req.param("id");
    const state = runtime.authority.store.get("downtime_event", eventId);
    if (
      state?.cls !== "editable" ||
      state.fields.deleted_at != null ||
      !actor.site_ids.includes(str(state.fields.site_id) ?? "")
    ) {
      return c.json({ error: "not_found" }, 404);
    }
    // Contracts §68.2: the manager of the stop's site.
    const me = sessionActor(session);
    if (!me || !atLeast(roleAt(me, state.fields.site_id), "manager")) {
      return c.json({ error: "forbidden" }, 403);
    }
    const body = await readJson(c);
    const field = body?.field;
    const use = body?.use;
    if (!isField(field) || (use !== "device" && use !== "server")) {
      return c.json({ error: "invalid", detail: "field and use" }, 400);
    }
    const seen = seenOf(runtime.db, eventId);
    const conflict = stopTimeConflicts(stopOf(state), seen ?? null).find((x) => x.field === field);
    if (!seen || !conflict) return c.json({ error: "no_conflict" }, 409);
    const now = runtime.now();
    let value = conflict.device_at;
    if (use === "server") {
      value = conflict.server_at;
      const res = await runtime.instanceOps([
        {
          entity: "downtime_event",
          entity_id: eventId,
          kind: "update",
          payload: { [field]: value, updated_at: now },
        },
      ]);
      const rejected = res.rejected[0];
      if (rejected) return c.json({ error: "rejected", reason: rejected.reason }, 409);
    }
    const resolved = { ...(seen.resolved ?? {}) };
    resolved[field] = { use, by: session.person_id, at: now, value };
    writeResolved(runtime.db, eventId, resolved);
    runtime.audit({
      who: session.person_id,
      what: "downtime_time_resolved",
      node: session.node_id,
      ip: ipOf(c),
      detail: { event_id: eventId, field, use },
    });
    return c.json({ ok: true, event_id: eventId, field, use, value });
  });

  app.route("/", r);
}
