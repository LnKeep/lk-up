// The asset's linear value (plan 6.1 П3; contracts §102.2): the purchase cost written off in equal
// parts over the expected life, month by month — no accounting, no salvage value. Pure: days in,
// cents out. A month counts once its day comes round again (clamped to the month's last day:
// bought on 31 January, the first month is done on 28 or 29 February); the value is worked out in
// integer cents and rounded once, so it never goes below zero, never above the cost, and never goes
// up as the days pass.

import { isPartsUse, roundMoney, type WorkOrderTotals, workOrderTotals } from "./labor.ts";
import type { StateLike } from "./report-data/state.ts";
import {
  EXPECTED_LIFE_MONTHS_MAX,
  EXPECTED_LIFE_MONTHS_MIN,
  PURCHASE_COST_MAX,
} from "./tables/core.ts";
import { isCalendarDate } from "./zod/skills.ts";

/** The three purchase columns of an asset (contracts §102.1), as the row holds them. */
export interface PurchaseFacts {
  purchase_cost?: number | null;
  purchase_date?: string | null;
  expected_life_months?: number | null;
}

export interface AssetValue {
  /** The purchase cost to the cent. */
  cost: number;
  /** What is left of it today, to the cent: 0 ≤ value ≤ cost. */
  value: number;
  /** Whole months used so far (0 before the purchase day), at most the life. */
  months: number;
  life_months: number;
  /** The life is over: the value is 0. */
  fully_used: boolean;
  /** The purchase day is still to come: the value is the cost. */
  not_yet: boolean;
  /** What one month takes off, to the cent. */
  monthly: number;
}

function parts(day: string): [number, number, number] {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return [y, m, d];
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Whole calendar months completed from `from` to `to` (both `YYYY-MM-DD`): a month counts on the
 * same day of a later month, or on that month's last day when it is shorter. 0 when `to` is on or
 * before `from`, or either is not a real date.
 */
export function monthsElapsed(from: string, to: string): number {
  if (!isCalendarDate(from) || !isCalendarDate(to) || to <= from) return 0;
  const [fy, fm, fd] = parts(from);
  const [ty, tm, td] = parts(to);
  let months = (ty - fy) * 12 + (tm - fm);
  if (td < Math.min(fd, daysInMonth(ty, tm))) months -= 1;
  return Math.max(0, months);
}

/** Whether `n` is an expected life the schema accepts: a whole number 1–1200. */
export function isExpectedLife(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= EXPECTED_LIFE_MONTHS_MIN &&
    n <= EXPECTED_LIFE_MONTHS_MAX
  );
}

/** Whether `n` is a purchase cost the schema accepts: a finite amount 0…`PURCHASE_COST_MAX`. */
export function isPurchaseCost(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= PURCHASE_COST_MAX;
}

/**
 * The asset's straight-line value on `today` (`YYYY-MM-DD`, the day in the asset's site zone):
 * null unless the cost, the purchase day and the life are all set and valid. The value is
 * cost × (life − months used) / life in integer cents, rounded once.
 */
export function assetValue(facts: PurchaseFacts, today: string): AssetValue | null {
  const { purchase_cost: cost, purchase_date: day, expected_life_months: life } = facts;
  if (!isPurchaseCost(cost) || !isCalendarDate(day) || !isExpectedLife(life)) return null;
  const cents = Math.round(cost * 100);
  const months = Math.min(monthsElapsed(day, today), life);
  const valueCents = Math.round((cents * (life - months)) / life);
  return {
    cost: cents / 100,
    value: valueCents / 100,
    months,
    life_months: life,
    fully_used: months >= life,
    not_yet: isCalendarDate(today) && today < day,
    monthly: Math.round(cents / life) / 100,
  };
}

// ----- maintenance spent (contracts §102.3, §155.4) -----

/** The §40 totals of every live work order of an asset, summed: labour, parts, other. */
export interface MaintenanceTotals {
  work_orders: number;
  labor_cost: number;
  parts_cost: number;
  other_cost: number;
  total: number;
  /** A labour entry without a rate or a movement without a unit cost. */
  incomplete: boolean;
}

/** What a rollup may be narrowed or regrouped by (contracts §155.4). */
export interface MaintenanceOptions {
  /**
   * `[from, to)` in unix ms: only the rows dated in it count — a labour entry by the day worked, a
   * movement by its time, another cost by `at`. Absent = all time.
   */
  window?: { from: number; to: number };
  /** The key a work order's asset is summed under (the machine it belongs to); the asset itself when absent. */
  groupBy?: (assetId: string) => string;
}

export const NO_MAINTENANCE: MaintenanceTotals = {
  work_orders: 0,
  labor_cost: 0,
  parts_cost: 0,
  other_cost: 0,
  total: 0,
  incomplete: false,
};

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A live appended row (not retracted, not a retraction). */
function liveRow(row: StateLike): boolean {
  return row.cls === "row" && row.retracted_by === null && !row.fields.retracts;
}

/**
 * The maintenance spent per asset: for each live work order with a main asset, §40's
 * `workOrderTotals` over its live labour entries, its consumption and return movements and its
 * live additional costs (rounded per work order as the work order page shows them), then summed
 * by `asset_id` — or by `groupBy(asset_id)`, the machine, for a machine's card with its parts.
 * A work order of any status counts; a deleted one does not. With a `window` only the rows dated
 * in it count, so the sum of consecutive windows is the all-time sum, to a cent per work order.
 */
export function maintenanceByAsset(
  workOrders: Iterable<StateLike>,
  labor: Iterable<StateLike>,
  movements: Iterable<StateLike>,
  costs: Iterable<StateLike>,
  options: MaintenanceOptions = {},
): Map<string, MaintenanceTotals> {
  const { window, groupBy } = options;
  const inWindow = (at: number | null): boolean =>
    window === undefined || (at !== null && at >= window.from && at < window.to);
  const assetOf = new Map<string, string>();
  for (const wo of workOrders) {
    if (wo.cls !== "editable" || wo.fields.deleted_at != null) continue;
    const asset = wo.fields.asset_id;
    if (typeof asset === "string" && asset !== "") {
      assetOf.set(wo.entity_id, groupBy ? groupBy(asset) : asset);
    }
  }
  interface Lines {
    labor: Array<{ minutes: number; rate_at: number | null }>;
    parts: Array<{ delta: number; reason: string; unit_cost_at: number | null }>;
    costs: Array<{ amount: number }>;
  }
  const byWo = new Map<string, Lines>();
  const linesOf = (woId: unknown): Lines | null => {
    if (typeof woId !== "string" || !assetOf.has(woId)) return null;
    let lines = byWo.get(woId);
    if (!lines) {
      lines = { labor: [], parts: [], costs: [] };
      byWo.set(woId, lines);
    }
    return lines;
  };
  for (const row of labor) {
    if (!liveRow(row)) continue;
    const minutes = finite(row.fields.minutes);
    if (minutes === null || !inWindow(finite(row.fields.worked_on) ?? finite(row.fields.at)))
      continue;
    const lines = linesOf(row.fields.work_order_id);
    if (lines) lines.labor.push({ minutes, rate_at: finite(row.fields.rate_at) });
  }
  for (const row of movements) {
    if (row.cls !== "row" || row.retracted_by !== null || !isPartsUse(row.fields.reason)) continue;
    const delta = finite(row.fields.delta);
    if (delta === null || !inWindow(finite(row.fields.at))) continue;
    const lines = linesOf(row.fields.work_order_id);
    if (lines) {
      lines.parts.push({
        delta,
        reason: String(row.fields.reason),
        unit_cost_at: finite(row.fields.unit_cost_at),
      });
    }
  }
  for (const row of costs) {
    if (!liveRow(row)) continue;
    const amount = finite(row.fields.amount);
    if (amount === null || !inWindow(finite(row.fields.at))) continue;
    const lines = linesOf(row.fields.work_order_id);
    if (lines) lines.costs.push({ amount });
  }
  const out = new Map<string, MaintenanceTotals>();
  for (const [woId, asset] of assetOf) {
    const lines = byWo.get(woId);
    const t: WorkOrderTotals | null = lines
      ? workOrderTotals(lines.labor, lines.parts, lines.costs)
      : null;
    const prev = out.get(asset) ?? NO_MAINTENANCE;
    out.set(asset, {
      work_orders: prev.work_orders + 1,
      labor_cost: roundMoney(prev.labor_cost + (t?.labor_cost ?? 0)),
      parts_cost: roundMoney(prev.parts_cost + (t?.parts_cost ?? 0)),
      other_cost: roundMoney(prev.other_cost + (t?.other_cost ?? 0)),
      total: roundMoney(prev.total + (t?.total ?? 0)),
      incomplete: prev.incomplete || (t?.incomplete ?? false),
    });
  }
  return out;
}
