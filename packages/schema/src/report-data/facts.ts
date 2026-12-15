// The report builder's facts (contracts §91.1): one per record of a dataset, built from the rows
// the dataset's filters let through, inside the report's period, with the keys of every group the
// dataset has and its numbers. Pure; `source.ts` reads the replica and hands the rows in. The
// engine (`runReport`) groups and measures them.
//
// What each dataset counts and which moment its period reads:
// - work orders: one per work order — created (reported, §82.2), done or closed (the spec's
//   date); minutes = its labour, cost = labour + parts + other (`workOrderTotals`, §40);
// - PM: one per schedule — its next due date; minutes = its estimate;
// - downtime: one per stop that overlaps the period — downtime hours inside the period (as the
//   Reports block), dated by the moment it entered the period;
// - movements: one per live movement — its time; quantity = the units moved (either way), cost =
//   quantity × the unit cost at the time, to the cent (none without one);
// - labour: one per live entry — the day worked; minutes, cost = minutes × the rate at the time
//   (none without a rate);
// - requests: one per request — reported; assets: one per asset — created.

import {
  inReportRange,
  laborCost,
  lineCost,
  type ReportFact,
  type ReportRange,
  type ReportWoDate,
  workOrderTotals,
} from "../index.ts";
import type { AssetRow } from "./asset-tree.ts";
import type { PmListRow, RequestListRow, WoListRow } from "./lists.ts";
import {
  type CostRow,
  type DowntimeEvent,
  type LaborRow,
  type MovementInput,
  overlapMs,
} from "./rows.ts";

const HOUR_MS = 3_600_000;

/** What a work order's fact needs beside its list row. */
export interface WoExtra {
  /** `reported_at ?? created_at` (contracts §82.2), the one created moment of the reports. */
  createdAt: number | null;
  doneAt: number | null;
  closedAt: number | null;
}

export interface WoMoney {
  minutes: number;
  cost: number;
}

/** Each work order's labour minutes and total cost from its live rows (contracts §40). */
export function woMoneyById(
  labor: readonly LaborRow[],
  movements: readonly MovementInput[],
  costs: readonly CostRow[],
): Map<string, WoMoney> {
  const byWo = new Map<
    string,
    {
      labor: Array<{ minutes: number; rate_at: number | null }>;
      parts: Array<{ delta: number; reason: string; unit_cost_at: number | null }>;
      costs: Array<{ amount: number }>;
    }
  >();
  const of = (id: string) => {
    let entry = byWo.get(id);
    if (!entry) {
      entry = { labor: [], parts: [], costs: [] };
      byWo.set(id, entry);
    }
    return entry;
  };
  for (const e of labor) if (e.live) of(e.work_order_id).labor.push(e);
  for (const m of movements) if (m.live && m.work_order_id) of(m.work_order_id).parts.push(m);
  for (const c of costs) if (c.live) of(c.work_order_id).costs.push(c);
  const out = new Map<string, WoMoney>();
  for (const [id, rows] of byWo) {
    const t = workOrderTotals(rows.labor, rows.parts, rows.costs);
    out.set(id, { minutes: t.labor_minutes, cost: t.total });
  }
  return out;
}

export function workOrderFacts(
  rows: readonly WoListRow[],
  extra: (id: string) => WoExtra,
  money: ReadonlyMap<string, WoMoney>,
  date: ReportWoDate,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const r of rows) {
    const x = extra(r.id);
    const at = date === "done" ? x.doneAt : date === "closed" ? x.closedAt : x.createdAt;
    if (!inReportRange(at, range)) continue;
    const m = money.get(r.id);
    out.push({
      site_id: r.siteId,
      at,
      dims: {
        site: r.siteId,
        asset: r.assetId,
        category: r.categoryId,
        type: r.type,
        priority: r.priority,
        status: r.status,
        person: r.assigneeId,
        team: r.teamId,
      },
      values: { minutes: m?.minutes ?? 0, cost: m?.cost ?? 0 },
    });
  }
  return out;
}

/** What a schedule's fact needs beside its list row. */
export interface PmExtra {
  priority: string | null;
  teamId: string | null;
  estimateMin: number | null;
}

export function pmFacts(
  rows: readonly PmListRow[],
  extra: (id: string) => PmExtra,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const r of rows) {
    if (!inReportRange(r.due, range)) continue;
    const x = extra(r.id);
    out.push({
      site_id: r.siteId,
      at: r.due,
      dims: {
        site: r.siteId,
        asset: r.assetId,
        priority: x.priority,
        person: r.assigneeId,
        team: x.teamId,
      },
      values: { minutes: x.estimateMin },
    });
  }
  return out;
}

/**
 * Stops overlapping the range (every stop for all time), with the hours inside it — an ongoing
 * one up to `now`; dated by the moment it entered the range.
 */
export function downtimeFacts(
  events: readonly DowntimeEvent[],
  keep: ReadonlySet<string>,
  reasonKey: (e: DowntimeEvent) => string,
  categoryOf: (assetId: string) => string | null,
  range: ReportRange | null,
  now: number,
): ReportFact[] {
  const out: ReportFact[] = [];
  const from = range?.from ?? Number.NEGATIVE_INFINITY;
  const to = range?.to ?? Number.POSITIVE_INFINITY;
  for (const e of events) {
    if (e.deleted || e.asset_id === "" || !keep.has(e.id)) continue;
    const ms = overlapMs(e, from, to, now);
    if (ms <= 0) continue;
    out.push({
      site_id: e.site_id,
      at: Math.max(e.started_at, from),
      dims: {
        site: e.site_id,
        asset: e.asset_id,
        category: categoryOf(e.asset_id),
        reason: reasonKey(e),
        person: e.reported_by,
      },
      values: { downtime_hours: ms / HOUR_MS },
    });
  }
  return out;
}

/** A movement's fact needs its work order's asset, its part's category and who recorded it. */
export interface MovementExtra {
  assetId: string | null;
  categoryId: string | null;
  by: string | null;
}

export function movementFacts(
  movements: readonly MovementInput[],
  keep: ReadonlySet<string>,
  extra: (m: MovementInput) => MovementExtra,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const m of movements) {
    if (!m.live || !keep.has(m.id) || !inReportRange(m.at, range)) continue;
    const x = extra(m);
    const quantity = Math.abs(m.delta);
    out.push({
      site_id: m.site_id,
      at: m.at,
      dims: {
        site: m.site_id,
        asset: x.assetId,
        category: x.categoryId,
        reason: m.reason,
        person: x.by,
      },
      // contracts §67.2: each line to the cent
      values: {
        quantity,
        cost: m.unit_cost_at === null ? null : lineCost(quantity, m.unit_cost_at),
      },
    });
  }
  return out;
}

/** A labour entry's fact needs its work order's row (site, asset, category, type, team). */
export function labourFacts(
  entries: readonly LaborRow[],
  keep: ReadonlySet<string>,
  woOf: (id: string) => WoListRow | undefined,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const e of entries) {
    if (!e.live || !keep.has(e.id) || !inReportRange(e.worked_on, range)) continue;
    const wo = woOf(e.work_order_id);
    if (!wo) continue;
    out.push({
      site_id: wo.siteId,
      at: e.worked_on,
      dims: {
        site: wo.siteId,
        asset: wo.assetId,
        category: wo.categoryId,
        type: wo.type,
        priority: wo.priority,
        person: e.person_id || null,
        team: wo.teamId,
      },
      values: { minutes: e.minutes, cost: laborCost(e.minutes, e.rate_at) },
    });
  }
  return out;
}

export function requestFacts(
  rows: readonly RequestListRow[],
  categoryOf: (id: string) => string | null,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const r of rows) {
    const at = r.created > 0 ? r.created : null;
    if (!inReportRange(at, range)) continue;
    out.push({
      site_id: r.siteId,
      at,
      dims: {
        site: r.siteId,
        asset: r.assetId,
        category: categoryOf(r.id),
        priority: r.priority,
        status: r.status,
        person: r.reporterId,
      },
      values: {},
    });
  }
  return out;
}

export function assetFacts(
  rows: readonly AssetRow[],
  createdOf: (id: string) => number | null,
  range: ReportRange | null,
): ReportFact[] {
  const out: ReportFact[] = [];
  for (const a of rows) {
    const at = createdOf(a.id);
    if (!inReportRange(at, range)) continue;
    out.push({
      site_id: a.site_id,
      at,
      dims: {
        site: a.site_id,
        category: a.category_id ?? null,
        type: a.kind,
        status: a.status,
      },
      values: {},
    });
  }
  return out;
}
