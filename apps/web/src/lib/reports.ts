// Reports as pure functions over the replica (plan 4.2; contracts §42): a period on the site's
// calendar, then one block each for work orders, requests, PM punctuality, downtime by asset,
// parts consumed, labour and cost by asset. Every block says what it is based on and what it left
// out (the completeness note), and every block can be written as CSV of exactly what is shown
// (contracts §59.3: numbers as plain numbers — the Parts table's unit gets a column of its own;
// §67.2: money to the cent, `moneyText` of @lkup/schema, as the server's export writes it).
// No charts. The labour and cost blocks read tables that arrive with track LB (`labor_entry`,
// `additional_cost`): the page shows them only when the schema knows them. Contracts §55: the
// Reliability block — failures, MTBF, MTTR and availability of the site and of the ten assets
// with the most breakdown time, and the top problem codes — with `reliabilityReport` of
// @lkup/schema, the same functions the server checks with. Contracts §64: Labour by person and
// day (`laborByPersonBlock`, `laborByPersonTable`), its CSV `labour-by-person`. Contracts §72.2:
// Stale stock (`staleBlock`, `staleTable`) — parts with stock on hand and no movement for N days
// of their site's calendar at now (not the period), by value; its CSV `stale-stock`.

import {
  byMachine,
  dayStartOf,
  instantOf,
  isEntityName,
  lastMovementByPart,
  lineCost,
  momentMark,
  moneyText,
  pmZone,
  type ReliabilityAsset,
  type ReliabilityReport,
  type ReliabilityWorkOrder,
  type RequestStatus,
  reliabilityReport,
  repeatCount,
  type ScanFact,
  type StaleRow,
  scanNeeds,
  staleStock,
  staleTotal,
  stockByPart,
  WO_STATUSES,
  WO_TYPES,
  type WoStatus,
  type WoType,
  wallOf,
} from "@lkup/schema";
import type { ReportTable } from "@lkup/schema/report-data";
import {
  type CostRow,
  costFromRow,
  type LaborRow,
  laborFromRow,
  type MovementInput,
  movementFromRow,
  type RequestRow,
  reachedAt,
  requestFromState,
  type TransitionRow,
  transitionsByWo,
  transitionsOf,
  type WoRow,
  woFromState,
} from "@lkup/schema/report-data";
import { formatCsv } from "./csv.ts";
import { type DowntimeEvent, overlapMs } from "./downtime.ts";
import { stopsOf } from "./reliability.ts";

const HOUR_MS = 3_600_000;

// ----- the period -----

export type PeriodKind = "week" | "month" | "quarter" | "custom";
export const PERIOD_KINDS: readonly PeriodKind[] = ["week", "month", "quarter", "custom"];

/** `[from, to)` in unix ms. */
export interface Period {
  from: number;
  to: number;
}

/**
 * This week (Monday to Monday), this month or this quarter on the wall clock of `timeZone`, the
 * period that holds `now`; the end is exclusive.
 */
export function periodOf(
  kind: Exclude<PeriodKind, "custom">,
  now: number,
  timeZone: string,
): Period {
  const zone = pmZone(timeZone);
  const w = wallOf(now, zone);
  const at = (y: number, mo: number, d: number): number =>
    instantOf({ y, mo, d, h: 0, mi: 0, s: 0, ms: 0 }, zone);
  switch (kind) {
    case "week": {
      // Monday first: Sunday (0) is six days after Monday.
      const weekday = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
      const monday = w.d - ((weekday + 6) % 7);
      return { from: at(w.y, w.mo, monday), to: at(w.y, w.mo, monday + 7) };
    }
    case "month":
      return { from: at(w.y, w.mo, 1), to: at(w.y, w.mo + 1, 1) };
    case "quarter": {
      const first = Math.floor((w.mo - 1) / 3) * 3 + 1;
      return { from: at(w.y, first, 1), to: at(w.y, first + 3, 1) };
    }
  }
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Midnight starting the day `YYYY-MM-DD` in the zone, `days` later; null for a bad date. */
export function dayStart(date: string, timeZone: string, days = 0): number | null {
  const m = DATE.exec(date);
  if (!m) return null;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  if (Number.isNaN(day.getTime())) return null;
  return instantOf(
    {
      y: day.getUTCFullYear(),
      mo: day.getUTCMonth() + 1,
      d: day.getUTCDate(),
      h: 0,
      mi: 0,
      s: 0,
      ms: 0,
    },
    pmZone(timeZone),
  );
}

/** Two dates as a period: the first day's start to the day after the last one; null while incomplete or reversed. */
export function customPeriod(fromDate: string, toDate: string, timeZone: string): Period | null {
  const from = dayStart(fromDate, timeZone);
  const to = dayStart(toDate, timeZone, 1);
  if (from === null || to === null || from >= to) return null;
  return { from, to };
}

export function inPeriod(at: number | null, p: Period): boolean {
  return at !== null && at >= p.from && at < p.to;
}

// ----- rows read from the replica -----

export type { CostRow, LaborRow, MovementInput, RequestRow, TransitionRow, WoRow };
// The rows a report reads live in @lkup/schema (contracts §91.3: the server reads a scheduled
// report's records with the same code); they keep their names here.
export {
  costFromRow,
  laborFromRow,
  movementFromRow,
  reachedAt,
  requestFromState,
  transitionsByWo,
  transitionsOf,
  woFromState,
};

/** Whether the schema of this build knows the labour tables (track LB, contracts §40). */
export function hasLaborTables(): boolean {
  return isEntityName("labor_entry") && isEntityName("additional_cost");
}

// ----- completeness -----

/** What a block left out, so the page can say so under it. */
export type GapKind =
  | "no_asset"
  | "no_due_date"
  | "ongoing"
  // contracts §144: stops with no reason are named, but counted as no failure
  | "unspecified"
  | "no_unit_cost"
  | "no_rate"
  | "history_pruned"
  // contracts §82: an imported finished work order has no status history to date it by
  | "imported_history"
  // contracts §81.4: open work and planned PM with neither an estimate nor a Typical
  | "no_estimate"
  // contracts §102.4: assets without a purchase cost, day or expected life
  | "no_value_data"
  // contracts §157.2: schedules that found nothing but ran too few times in the period to judge
  | "not_judged";

export interface Completeness {
  /** How many records the block is based on. */
  based_on: number;
  gaps: Array<{ kind: GapKind; count: number }>;
}

function gaps(list: Array<[GapKind, number]>): Completeness["gaps"] {
  return list.filter(([, count]) => count > 0).map(([kind, count]) => ({ kind, count }));
}

// ----- work orders -----

export const OPEN_STATUSES: readonly WoStatus[] = ["open", "in_progress", "on_hold"];

export interface WoTypeLine {
  type: WoType | "total";
  created: number;
  done: number;
  closed: number;
  open_now: number;
}

export interface WorkOrderBlock {
  lines: WoTypeLine[];
  open_by_status: Record<"open" | "in_progress" | "on_hold", number>;
  completeness: Completeness;
}

/**
 * Work orders created, done and closed in the period and open now, by type; the open ones by
 * status. Based on every work order that falls into one of those; the note counts the ones
 * without an asset (left out of the per-asset blocks) and the finished ones dated by Done's time
 * because they have no status history: an imported one (it never had), or one whose history was
 * pruned.
 */
export function workOrderBlock(
  workOrders: readonly WoRow[],
  transitions: readonly TransitionRow[],
  period: Period,
): WorkOrderBlock {
  const byWo = transitionsByWo(transitions);
  const counts = new Map<WoType, WoTypeLine>(
    WO_TYPES.map((type) => [type, { type, created: 0, done: 0, closed: 0, open_now: 0 }]),
  );
  const openBy = { open: 0, in_progress: 0, on_hold: 0 };
  let basedOn = 0;
  let noAsset = 0;
  let pruned = 0;
  let imported = 0;
  for (const wo of workOrders) {
    const line = counts.get(wo.type) as WoTypeLine;
    const done = reachedAt(wo, "done", byWo);
    const closed = reachedAt(wo, "closed", byWo);
    const created = inPeriod(wo.created_at, period);
    const isDone = inPeriod(done.at, period);
    const isClosed = inPeriod(closed.at, period);
    const open = OPEN_STATUSES.includes(wo.status);
    if (!created && !isDone && !isClosed && !open) continue;
    basedOn += 1;
    if (wo.asset_id === null) noAsset += 1;
    if ((isDone && !done.fromTransition) || (isClosed && !closed.fromTransition)) {
      // an import brings no transitions: that is not a pruned history (contracts §82)
      if (wo.external_ref) imported += 1;
      else pruned += 1;
    }
    if (created) line.created += 1;
    if (isDone) line.done += 1;
    if (isClosed) line.closed += 1;
    if (open) {
      line.open_now += 1;
      openBy[wo.status as keyof typeof openBy] += 1;
    }
  }
  const lines = [...counts.values()];
  const total: WoTypeLine = { type: "total", created: 0, done: 0, closed: 0, open_now: 0 };
  for (const l of lines) {
    total.created += l.created;
    total.done += l.done;
    total.closed += l.closed;
    total.open_now += l.open_now;
  }
  return {
    lines: [...lines, total],
    open_by_status: openBy,
    completeness: {
      based_on: basedOn,
      gaps: gaps([
        ["no_asset", noAsset],
        ["imported_history", imported],
        ["history_pruned", pruned],
      ]),
    },
  };
}

/**
 * The «Quick fix» row of the work orders table (contracts §169.5): the same counts as a type's row,
 * over the quick fixes alone. A quick fix is a corrective work order, so the Total row is not
 * changed and the row is read «of which».
 */
export function quickFixLine(
  workOrders: readonly WoRow[],
  transitions: readonly TransitionRow[],
  period: Period,
): Omit<WoTypeLine, "type"> {
  const own = workOrders.filter((wo) => wo.quick_fix === true);
  const { created, done, closed, open_now } = workOrderBlock(own, transitions, period).lines.at(
    -1,
  ) as WoTypeLine;
  return { created, done, closed, open_now };
}

// ----- done without scan (contracts §89) -----

export interface DoneWithoutScan {
  /** Work orders done in the period that asked for a scan before Done. */
  asked: number;
  /** Of those, the ones whose close nobody confirmed — by type, and the total. */
  by_type: Record<WoType | "total", number>;
}

/**
 * The «Done without scan» column of the work orders block (contracts §89.1): per type, the work
 * orders done in the period (as the block dates them) that asked for a scan before Done and have
 * no live close confirmation — neither scanned nor confirmed by hand. The page shows the column
 * only when some work order done in the period asked for one.
 */
export function doneWithoutScan(
  workOrders: readonly WoRow[],
  transitions: readonly TransitionRow[],
  facts: ReadonlyMap<string, readonly ScanFact[]>,
  period: Period,
): DoneWithoutScan {
  const byWo = transitionsByWo(transitions);
  const by_type = Object.fromEntries([...WO_TYPES, "total"].map((k) => [k, 0])) as Record<
    WoType | "total",
    number
  >;
  let asked = 0;
  for (const wo of workOrders) {
    if (!scanNeeds(wo.require_scan).close || wo.asset_id === null) continue;
    if (!inPeriod(reachedAt(wo, "done", byWo).at, period)) continue;
    asked += 1;
    if (momentMark(facts.get(wo.id) ?? [], "close") !== "missing") continue;
    by_type[wo.type] += 1;
    by_type.total += 1;
  }
  return { asked, by_type };
}

// ----- requests -----

export const REQUEST_STATUS_ORDER: readonly RequestStatus[] = [
  "new",
  "accepted",
  "merged",
  "rejected",
];

export interface RequestBlock {
  by_status: Record<RequestStatus, number>;
  total: number;
  completeness: Completeness;
}

/** Requests created in the period by their status now. */
export function requestBlock(requests: readonly RequestRow[], period: Period): RequestBlock {
  const by: Record<RequestStatus, number> = { new: 0, accepted: 0, merged: 0, rejected: 0 };
  let total = 0;
  let noAsset = 0;
  for (const r of requests) {
    if (!inPeriod(r.created_at, period)) continue;
    total += 1;
    by[r.status] += 1;
    if (r.asset_id === null) noAsset += 1;
  }
  return {
    by_status: by,
    total,
    completeness: { based_on: total, gaps: gaps([["no_asset", noAsset]]) },
  };
}

// ----- PM on time -----

export interface PmBlock {
  on_time: number;
  late: number;
  /** Open PM work orders whose due date has passed (today, whatever the period). */
  open_past_due: number;
  completeness: Completeness;
}

/**
 * Generated PM work orders (`source_pm_id`) done in the period: on time when done on or before
 * `due_at` (contracts §24), late otherwise; one without a due date is not counted either way.
 */
export function pmBlock(
  workOrders: readonly WoRow[],
  transitions: readonly TransitionRow[],
  period: Period,
  now: number,
): PmBlock {
  const byWo = transitionsByWo(transitions);
  let onTime = 0;
  let late = 0;
  let noDue = 0;
  let basedOn = 0;
  let openPastDue = 0;
  for (const wo of workOrders) {
    if (wo.source_pm_id === null) continue;
    if (OPEN_STATUSES.includes(wo.status) && wo.due_at !== null && wo.due_at < now)
      openPastDue += 1;
    const done = reachedAt(wo, "done", byWo);
    if (!inPeriod(done.at, period) || done.at === null) continue;
    basedOn += 1;
    if (wo.due_at === null) {
      noDue += 1;
      continue;
    }
    if (done.at <= wo.due_at) onTime += 1;
    else late += 1;
  }
  return {
    on_time: onTime,
    late,
    open_past_due: openPastDue,
    completeness: { based_on: basedOn, gaps: gaps([["no_due_date", noDue]]) },
  };
}

// ----- downtime by asset -----

export interface AssetHours {
  asset_id: string;
  hours: number;
  stops: number;
}

export interface DowntimeBlock {
  top: AssetHours[];
  total_hours: number;
  completeness: Completeness;
}

export const TOP_N = 10;

/** The assets with the most downtime inside the period (§29 `overlapMs`), the top ten. */
export function downtimeBlock(
  events: readonly DowntimeEvent[],
  period: Period,
  now: number,
): DowntimeBlock {
  const byAsset = new Map<string, AssetHours>();
  let stops = 0;
  let ongoing = 0;
  let totalMs = 0;
  for (const e of events) {
    if (e.deleted || e.asset_id === "") continue;
    const ms = overlapMs(e, period.from, period.to, now);
    if (ms <= 0) continue;
    stops += 1;
    if (e.ended_at === null) ongoing += 1;
    totalMs += ms;
    const row = byAsset.get(e.asset_id) ?? { asset_id: e.asset_id, hours: 0, stops: 0 };
    row.hours += ms / HOUR_MS;
    row.stops += 1;
    byAsset.set(e.asset_id, row);
  }
  const top = [...byAsset.values()]
    .sort((a, b) => b.hours - a.hours || b.stops - a.stops || a.asset_id.localeCompare(b.asset_id))
    .slice(0, TOP_N);
  return {
    top,
    total_hours: totalMs / HOUR_MS,
    completeness: { based_on: stops, gaps: gaps([["ongoing", ongoing]]) },
  };
}

// ----- downtime by reason (contracts §86.2) -----

export interface ReasonHours {
  /** A built-in reason's code, or `def:<id>` of a configurable one (`DOWNTIME_DEF_PREFIX`). */
  key: string;
  /** The words the row shows: the built-in reason's, or the def's label. */
  label: string;
  hours: number;
  stops: number;
}

export interface DowntimeReasonBlock {
  rows: ReasonHours[];
  total_hours: number;
  completeness: Completeness;
}

/**
 * The downtime inside the period (§29 `overlapMs`) by reason: the built-in ones by their code, a
 * stop that names a configurable reason (`other` with `reason_def_id`) by the def's label — two defs
 * of one label (a site's and an org-wide one) are one row. `labelOf` gives the words of a stop's
 * reason (`downtimeReasonText`). The most hours first; the same stops and hours as `downtimeBlock`.
 */
export function downtimeReasonBlock(
  events: readonly DowntimeEvent[],
  labelOf: (e: DowntimeEvent) => { key: string; label: string },
  period: Period,
  now: number,
): DowntimeReasonBlock {
  const byKey = new Map<string, ReasonHours>();
  let stops = 0;
  let ongoing = 0;
  let totalMs = 0;
  for (const e of events) {
    if (e.deleted || e.asset_id === "") continue;
    const ms = overlapMs(e, period.from, period.to, now);
    if (ms <= 0) continue;
    stops += 1;
    if (e.ended_at === null) ongoing += 1;
    totalMs += ms;
    const { key, label } = labelOf(e);
    const row = byKey.get(key) ?? { key, label, hours: 0, stops: 0 };
    row.hours += ms / HOUR_MS;
    row.stops += 1;
    byKey.set(key, row);
  }
  const rows = [...byKey.values()].sort(
    (a, b) => b.hours - a.hours || b.stops - a.stops || a.label.localeCompare(b.label),
  );
  return {
    rows,
    total_hours: totalMs / HOUR_MS,
    completeness: { based_on: stops, gaps: gaps([["ongoing", ongoing]]) },
  };
}

// ----- parts consumed -----

export interface PartUse {
  part_id: string;
  /** Units taken minus units returned. */
  qty: number;
  /** Σ qty × the cost at the time, over the movements that carried one. */
  cost: number;
}

export interface PartsBlock {
  top: PartUse[];
  total_cost: number;
  completeness: Completeness;
}

/** Consumption movements in the period (returns subtracted), the top ten parts by cost. */
export function partsBlock(movements: readonly MovementInput[], period: Period): PartsBlock {
  const byPart = new Map<string, PartUse>();
  let basedOn = 0;
  let noCost = 0;
  let total = 0;
  for (const m of movements) {
    if (!m.live || !inPeriod(m.at, period)) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    basedOn += 1;
    const row = byPart.get(m.part_id) ?? { part_id: m.part_id, qty: 0, cost: 0 };
    row.qty += -m.delta;
    if (m.unit_cost_at === null) noCost += 1;
    else {
      // contracts §67.2: each line to the cent (a unit price has up to four places)
      const line = lineCost(-m.delta, m.unit_cost_at);
      row.cost += line;
      total += line;
    }
    byPart.set(m.part_id, row);
  }
  const top = [...byPart.values()]
    .sort((a, b) => b.cost - a.cost || b.qty - a.qty || a.part_id.localeCompare(b.part_id))
    .slice(0, TOP_N);
  return {
    top,
    total_cost: total,
    completeness: { based_on: basedOn, gaps: gaps([["no_unit_cost", noCost]]) },
  };
}

// ----- stale stock (contracts §72.2) -----

/** What the Stale stock block needs of a part. */
export interface StalePartInput {
  id: string;
  site_id: string;
  code: string | null;
  name: string;
  unit: string;
  unit_cost: number | null;
}

export interface StaleBlock {
  rows: StaleRow<StalePartInput>[];
  /** Σ value of the rows that have a unit cost, to the cent. */
  total_value: number;
  completeness: Completeness;
}

/**
 * Stale stock at `now`: the parts with stock on hand and no live movement since the start of the
 * day `days − 1` days back on their site's calendar (`cutoffOf`), the largest value first.
 * Based on the parts with stock on hand; a stale part without a unit cost is a gap (value 0).
 */
export function staleBlock(
  parts: readonly StalePartInput[],
  movements: readonly MovementInput[],
  cutoffOf: (siteId: string) => number,
  now: number,
): StaleBlock {
  const live = movements
    .filter((m) => m.live)
    .map((m) => ({ part_id: m.part_id, storeroom_id: m.site_id, delta: m.delta, at: m.at }));
  const stock = stockByPart(live);
  const last = lastMovementByPart(live);
  const rows = staleStock(parts, stock, last, (p) => cutoffOf(p.site_id), now);
  let onHand = 0;
  for (const p of parts) {
    let sum = 0;
    for (const qty of stock.get(p.id)?.values() ?? []) sum += qty;
    if (sum > 0) onHand += 1;
  }
  return {
    rows,
    total_value: staleTotal(rows),
    completeness: {
      based_on: onHand,
      gaps: gaps([["no_unit_cost", rows.filter((r) => r.value === null).length]]),
    },
  };
}

// ----- labour and cost by asset (contracts §40, feature-detected) -----

export interface AssetLabor {
  asset_id: string;
  hours: number;
  cost: number;
  entries: number;
}

export interface LaborBlock {
  top: AssetLabor[];
  total_hours: number;
  total_cost: number;
  completeness: Completeness;
}

/** Labour entries worked in the period, by the work order's asset: hours and cost, the top ten by hours. */
export function laborBlock(
  entries: readonly LaborRow[],
  workOrders: readonly WoRow[],
  period: Period,
): LaborBlock {
  const woById = new Map(workOrders.map((w) => [w.id, w]));
  const byAsset = new Map<string, AssetLabor>();
  let basedOn = 0;
  let noRate = 0;
  let noAsset = 0;
  let hours = 0;
  let cost = 0;
  for (const e of entries) {
    if (!e.live || !inPeriod(e.worked_on, period)) continue;
    basedOn += 1;
    const h = e.minutes / 60;
    hours += h;
    if (e.rate_at === null) noRate += 1;
    else cost += h * e.rate_at;
    const asset = woById.get(e.work_order_id)?.asset_id ?? null;
    if (asset === null) {
      noAsset += 1;
      continue;
    }
    const row = byAsset.get(asset) ?? { asset_id: asset, hours: 0, cost: 0, entries: 0 };
    row.hours += h;
    row.cost += e.rate_at === null ? 0 : h * e.rate_at;
    row.entries += 1;
    byAsset.set(asset, row);
  }
  const top = [...byAsset.values()]
    .sort((a, b) => b.hours - a.hours || b.cost - a.cost || a.asset_id.localeCompare(b.asset_id))
    .slice(0, TOP_N);
  return {
    top,
    total_hours: hours,
    total_cost: cost,
    completeness: {
      based_on: basedOn,
      gaps: gaps([
        ["no_rate", noRate],
        ["no_asset", noAsset],
      ]),
    },
  };
}

// ----- labour by person and day (contracts §64.5) -----

export interface PersonDayLabor {
  person_id: string;
  /** The start of the day in the report's zone. */
  day: number;
  hours: number;
  cost: number;
  entries: number;
}

export interface LaborByPersonBlock {
  /** Every person and day of the period with live labour, by day then person id. */
  rows: PersonDayLabor[];
  total_hours: number;
  total_cost: number;
  completeness: Completeness;
}

/**
 * Labour entries worked in the period by person and day (the day worked, in the report's zone):
 * hours, cost and entries — every row, not a top ten (a timesheet).
 */
export function laborByPersonBlock(
  entries: readonly LaborRow[],
  period: Period,
  timeZone: string,
): LaborByPersonBlock {
  const zone = pmZone(timeZone);
  const byKey = new Map<string, PersonDayLabor>();
  let basedOn = 0;
  let noRate = 0;
  let hours = 0;
  let cost = 0;
  for (const e of entries) {
    if (!e.live || !inPeriod(e.worked_on, period)) continue;
    basedOn += 1;
    const h = e.minutes / 60;
    const c = e.rate_at === null ? 0 : h * e.rate_at;
    if (e.rate_at === null) noRate += 1;
    hours += h;
    cost += c;
    const day = dayStartOf(e.worked_on, zone);
    const key = `${e.person_id}|${day}`;
    const row = byKey.get(key) ?? { person_id: e.person_id, day, hours: 0, cost: 0, entries: 0 };
    row.hours += h;
    row.cost += c;
    row.entries += 1;
    byKey.set(key, row);
  }
  const rows = [...byKey.values()].sort(
    (a, b) => a.day - b.day || a.person_id.localeCompare(b.person_id),
  );
  return {
    rows,
    total_hours: hours,
    total_cost: cost,
    completeness: { based_on: basedOn, gaps: gaps([["no_rate", noRate]]) },
  };
}

/**
 * The Labour by person table: by person (their name) then day; the day as `YYYY-MM-DD` in the
 * zone (shown and written alike), hours and cost as plain numbers — the cost to the cent (§67.2).
 */
export function laborByPersonTable(
  block: LaborByPersonBlock,
  nameOf: (personId: string) => string,
  timeZone: string,
  headers: { person: string; day: string; hours: string; cost: string; entries: string },
): ReportTable {
  const zone = pmZone(timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dayText = (ms: number) => {
    const w = wallOf(ms, zone);
    return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
  };
  const rows = block.rows
    .map((r) => ({ r, name: nameOf(r.person_id) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.r.day - b.r.day)
    .map(({ r, name }) => [
      name,
      dayText(r.day),
      plainCell(r.hours, 2),
      moneyText(r.cost),
      String(r.entries),
    ]);
  return {
    columns: [headers.person, headers.day, headers.hours, headers.cost, headers.entries],
    rows,
  };
}

export interface AssetCost {
  asset_id: string;
  labor: number;
  parts: number;
  other: number;
  total: number;
}

export interface CostBlock {
  top: AssetCost[];
  total: number;
  completeness: Completeness;
}

/**
 * Total cost by asset in the period: labour (hours × the rate at the time), parts (consumption
 * minus returns at the cost at the time) and other costs, each through the work order's asset;
 * the top ten by total.
 */
export function costBlock(
  entries: readonly LaborRow[],
  movements: readonly MovementInput[],
  costs: readonly CostRow[],
  workOrders: readonly WoRow[],
  period: Period,
): CostBlock {
  const woById = new Map(workOrders.map((w) => [w.id, w]));
  const byAsset = new Map<string, AssetCost>();
  const row = (asset: string): AssetCost => {
    const r = byAsset.get(asset) ?? { asset_id: asset, labor: 0, parts: 0, other: 0, total: 0 };
    byAsset.set(asset, r);
    return r;
  };
  let basedOn = 0;
  let noRate = 0;
  let noCost = 0;
  let noAsset = 0;
  for (const e of entries) {
    if (!e.live || !inPeriod(e.worked_on, period)) continue;
    basedOn += 1;
    if (e.rate_at === null) {
      noRate += 1;
      continue;
    }
    const asset = woById.get(e.work_order_id)?.asset_id ?? null;
    if (asset === null) noAsset += 1;
    else row(asset).labor += (e.minutes / 60) * e.rate_at;
  }
  for (const m of movements) {
    if (!m.live || !inPeriod(m.at, period)) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    basedOn += 1;
    if (m.unit_cost_at === null) {
      noCost += 1;
      continue;
    }
    const asset = m.work_order_id ? (woById.get(m.work_order_id)?.asset_id ?? null) : null;
    if (asset === null) noAsset += 1;
    else row(asset).parts += lineCost(-m.delta, m.unit_cost_at);
  }
  for (const c of costs) {
    if (!c.live || !inPeriod(c.at, period)) continue;
    basedOn += 1;
    const asset = woById.get(c.work_order_id)?.asset_id ?? null;
    if (asset === null) noAsset += 1;
    else row(asset).other += c.amount;
  }
  let total = 0;
  for (const r of byAsset.values()) {
    r.total = r.labor + r.parts + r.other;
    total += r.total;
  }
  const top = [...byAsset.values()]
    .sort((a, b) => b.total - a.total || a.asset_id.localeCompare(b.asset_id))
    .slice(0, TOP_N);
  return {
    top,
    total,
    completeness: {
      based_on: basedOn,
      gaps: gaps([
        ["no_rate", noRate],
        ["no_unit_cost", noCost],
        ["no_asset", noAsset],
      ]),
    },
  };
}

// ----- reliability (contracts §55) -----

export interface ReliabilityBlock extends ReliabilityReport {
  completeness: Completeness;
  /** Contracts §154.4: fixes of the period that came back within 90 days (`repeatCount`). */
  repeats: number;
}

/**
 * The site's reliability over the period (cut at now), by machine (`byMachine`, the owner
 * 2026-09-29): the figures summed over the machines of `assets` (the site's assets — a stop on a
 * sub-assembly or a position is its machine's), the ten machines with the most breakdown time, the
 * top problem codes. Based on the failures (breakdown stops that start in the period); the ongoing
 * ones count up to now; the stops without a reason are named (`unspecified`, contracts §144), in no
 * figure.
 */
export function reliabilityBlock(
  events: readonly DowntimeEvent[],
  workOrders: readonly ReliabilityWorkOrder[],
  assets: readonly ReliabilityAsset[],
  period: Period,
  now: number,
  plannedDefs: ReadonlySet<string> = new Set(),
): ReliabilityBlock {
  // Contracts §86.2: a stop with a configurable reason marked planned reads as the built-in
  // `planned` (`stopsOf` → `reliabilityReason`).
  const scoped = byMachine(stopsOf(events, plannedDefs), workOrders, assets, null);
  const report = reliabilityReport(scoped.stops, scoped.workOrders, scoped.assetIds, period, now);
  const repeats = repeatCount(scoped.workOrders, period, now);
  const to = Math.min(period.to, now);
  let ongoing = 0;
  for (const e of events) {
    if (e.deleted || e.reason !== "breakdown" || e.ended_at !== null) continue;
    if (e.started_at >= period.from && e.started_at < to) ongoing += 1;
  }
  return {
    ...report,
    repeats,
    completeness: {
      based_on: report.figures.failures,
      gaps: gaps([
        ["ongoing", ongoing],
        ["unspecified", report.unspecified.stops],
      ]),
    },
  };
}

/** `12.5`, `—` stays empty: hours for a CSV cell. */
function hoursCell(ms: number | null): string {
  if (ms === null) return "";
  const h = ms / HOUR_MS;
  return Number.isInteger(h) ? String(h) : h.toFixed(2);
}

/** `99.2`: availability in percent for a CSV cell. */
function percentCell(value: number | null): string {
  if (value === null) return "";
  const p = value * 100;
  return Number.isInteger(p) ? String(p) : p.toFixed(1);
}

/**
 * The rows of the Reliability table as shown and exported: the ten assets, then the site's total
 * (`totalLabel`); hours with two decimals, availability in percent, an empty cell for "—".
 */
export function reliabilityRows(
  block: ReliabilityBlock,
  assetName: (id: string) => string,
  totalLabel: string,
): string[][] {
  const row = (label: string, f: ReliabilityBlock["figures"]): string[] => [
    label,
    String(f.failures),
    hoursCell(f.downtime_ms),
    hoursCell(f.mtbf_ms),
    hoursCell(f.mttr_ms),
    percentCell(f.availability),
  ];
  return [
    ...block.assets.map((a) => row(assetName(a.asset_id), a)),
    row(totalLabel, block.figures),
  ];
}

// ----- CSV of what is shown -----

/** A table as the page shows it and as the CSV writes it. */
export type { ReportTable };

/** UTF-8 with a BOM (Excel), CRLF, quoted where needed — the server's export convention (§30). */
export function reportCsv(table: ReportTable): Blob {
  const written = table.csv ?? table;
  const text = formatCsv([written.columns, ...written.rows]);
  return new Blob([`﻿${text}`], { type: "text/csv;charset=utf-8" });
}

/** `12`, `2.50`: a number of a report table — plain digits and a dot, never a unit. */
export function plainCell(n: number, digits = 1): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

/**
 * The Parts table (contracts §42, §59.3): shown with the unit beside the quantity ("11
 * cartridge"); the CSV writes the quantity alone and the unit in a column of its own; the cost to
 * the cent (§67.2: `308.00`). `headers` are the page's words for Part, Quantity, Unit and Cost.
 */
export function partsTable(
  top: readonly PartUse[],
  partOf: (partId: string) => { label: string; unit: string } | undefined,
  headers: { part: string; quantity: string; unit: string; cost: string },
): ReportTable {
  const lines = top.map((r) => {
    const part = partOf(r.part_id);
    return {
      label: part?.label ?? r.part_id,
      qty: plainCell(r.qty, 3),
      unit: part?.unit ?? "",
      cost: moneyText(r.cost),
    };
  });
  return {
    columns: [headers.part, headers.quantity, headers.cost],
    rows: lines.map((l) => [l.label, `${l.qty} ${l.unit}`.trim(), l.cost]),
    csv: {
      columns: [headers.part, headers.quantity, headers.unit, headers.cost],
      rows: lines.map((l) => [l.label, l.qty, l.unit, l.cost]),
    },
  };
}

/**
 * The Labour table (contracts §42, §40): by asset, hours with two decimals, the cost to the cent
 * (§67.2: `306.00`, not `306`). `headers` are the page's words for Asset, Labour (h), Labour cost
 * and Entries.
 */
export function labourTable(
  block: LaborBlock,
  assetName: (assetId: string) => string,
  headers: { asset: string; hours: string; cost: string; entries: string },
): ReportTable {
  return {
    columns: [headers.asset, headers.hours, headers.cost, headers.entries],
    rows: block.top.map((r) => [
      assetName(r.asset_id),
      plainCell(r.hours, 2),
      moneyText(r.cost),
      String(r.entries),
    ]),
  };
}

/**
 * The Cost table (contracts §42, §40): by asset, labour, parts, other and the total, each to the
 * cent (§67.2: `2200.00`). `headers` are the page's words for Asset, Labour, Parts, Other and
 * Total.
 */
export function costTable(
  block: CostBlock,
  assetName: (assetId: string) => string,
  headers: { asset: string; labor: string; parts: string; other: string; total: string },
): ReportTable {
  return {
    columns: [headers.asset, headers.labor, headers.parts, headers.other, headers.total],
    rows: block.top.map((r) => [
      assetName(r.asset_id),
      moneyText(r.labor),
      moneyText(r.parts),
      moneyText(r.other),
      moneyText(r.total),
    ]),
  };
}

/**
 * The Stale stock table (contracts §72.2): part, on hand with its unit (the CSV: the quantity
 * alone, the unit in its own column, §59.3), the value to the cent (§67.2; empty without a unit
 * cost), the last movement as a date of the part's site (`dateOf`).
 */
export function staleTable(
  block: StaleBlock,
  dateOf: (ms: number, siteId: string) => string,
  headers: { part: string; onHand: string; unit: string; value: string; last: string },
  never: string,
): ReportTable {
  const lines = block.rows.map((r) => ({
    label: r.part.code ? `${r.part.code} · ${r.part.name}` : r.part.name,
    qty: plainCell(r.on_hand, 3),
    unit: r.part.unit,
    value: r.value === null ? "" : moneyText(r.value),
    last: r.last_movement === null ? null : dateOf(r.last_movement, r.part.site_id),
  }));
  return {
    columns: [headers.part, headers.onHand, headers.value, headers.last],
    rows: lines.map((l) => [l.label, `${l.qty} ${l.unit}`.trim(), l.value, l.last ?? never]),
    csv: {
      columns: [headers.part, headers.onHand, headers.unit, headers.value, headers.last],
      rows: lines.map((l) => [l.label, l.qty, l.unit, l.value, l.last ?? ""]),
    },
  };
}

/** `lkup-report-work-orders-2026-09-01-2026-09-30.csv` from the period's days in the zone. */
export function reportFileName(block: string, period: Period, timeZone: string): string {
  const day = (ms: number): string => {
    const w = wallOf(ms, pmZone(timeZone));
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
  };
  // The end is exclusive: the last day is the one before it.
  return `lkup-report-${block}-${day(period.from)}-${day(period.to - 1)}.csv`;
}

/** Statuses in the order the tables list them (the open ones first). */
export const WO_STATUS_ORDER: readonly WoStatus[] = WO_STATUSES;
