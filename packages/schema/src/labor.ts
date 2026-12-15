// The cost of a work order (plan 4.4; contracts §40), shared by the web app's Time & cost section
// and the server's export: labour = Σ minutes / 60 × rate_at over the live labour entries, parts =
// what the work order's consumption and return movements cost (contracts §36; `unit_cost_at`),
// other = Σ amount of the live additional costs, total = the three — "incomplete" when an entry
// has no rate or a movement no unit cost. Pure: plain rows in, numbers out; money is rounded to
// cents once, at the end of each sum.

import { LABOR_MINUTES_MAX } from "./tables/labor.ts";

/** What a labour entry contributes: whole minutes and the rate copied when it was written. */
export interface LaborLine {
  minutes: number;
  rate_at: number | null;
}

/** What a movement of the work order contributes (contracts §36): its delta and unit cost. */
export interface PartsLine {
  delta: number;
  reason: string;
  unit_cost_at: number | null;
}

export interface CostLine {
  amount: number;
}

export interface WorkOrderTotals {
  /** Live labour entries and their minutes. */
  labor_entries: number;
  labor_minutes: number;
  /** Σ minutes / 60 × rate_at over the entries that have a rate. */
  labor_cost: number;
  /** An entry without a rate: the labour cost is short of it. */
  labor_incomplete: boolean;
  /** Live consumption and return movements of the work order. */
  parts_lines: number;
  /** Σ (−delta × unit_cost_at), each line to the cent: a consumption adds, a return takes away. */
  parts_cost: number;
  /** A movement without a unit cost. */
  parts_incomplete: boolean;
  other_entries: number;
  other_cost: number;
  total: number;
  /** Any of the three sums is short of something. */
  incomplete: boolean;
}

/** Money to cents (a sum of floats can carry 1e-15 of noise). */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The cost of `minutes` at `rate` per hour, to cents; null without a rate. */
export function laborCost(minutes: number, rate: number | null): number | null {
  if (rate === null || !Number.isFinite(rate) || !Number.isFinite(minutes)) return null;
  return roundMoney((minutes / 60) * rate);
}

/** Hours as a decimal, to two places (90 minutes → 1.5). */
export function hoursOf(minutes: number): number {
  return Math.round((minutes / 60) * 100) / 100;
}

/** Whether a movement counts as parts used on the work order (contracts §36). */
export function isPartsUse(reason: unknown): boolean {
  return reason === "consumption" || reason === "return";
}

/** The totals of one work order from its live rows (retracted ones left out by the caller). */
export function workOrderTotals(
  labor: Iterable<LaborLine>,
  parts: Iterable<PartsLine>,
  costs: Iterable<CostLine>,
): WorkOrderTotals {
  let labor_entries = 0;
  let labor_minutes = 0;
  let labor_cost = 0;
  let labor_incomplete = false;
  for (const line of labor) {
    if (!Number.isFinite(line.minutes)) continue;
    labor_entries += 1;
    labor_minutes += line.minutes;
    const cost = laborCost(line.minutes, line.rate_at);
    if (cost === null) labor_incomplete = true;
    else labor_cost += cost;
  }
  let parts_lines = 0;
  let parts_cost = 0;
  let parts_incomplete = false;
  for (const line of parts) {
    if (!isPartsUse(line.reason) || !Number.isFinite(line.delta)) continue;
    parts_lines += 1;
    if (line.unit_cost_at === null || !Number.isFinite(line.unit_cost_at)) {
      parts_incomplete = true;
      continue;
    }
    // contracts §67.2: each line to the cent (quantity × a unit price of up to four places)
    parts_cost += roundMoney(-line.delta * line.unit_cost_at);
  }
  let other_entries = 0;
  let other_cost = 0;
  for (const line of costs) {
    if (!Number.isFinite(line.amount)) continue;
    other_entries += 1;
    other_cost += line.amount;
  }
  labor_cost = roundMoney(labor_cost);
  parts_cost = roundMoney(parts_cost);
  other_cost = roundMoney(other_cost);
  return {
    labor_entries,
    labor_minutes,
    labor_cost,
    labor_incomplete,
    parts_lines,
    parts_cost,
    parts_incomplete,
    other_entries,
    other_cost,
    total: roundMoney(labor_cost + parts_cost + other_cost),
    incomplete: labor_incomplete || parts_incomplete,
  };
}

/** What `expectedCost` reads besides the totals (contracts §78.1). */
export interface ExpectedCostInput {
  /** The work order's estimate in minutes (contracts §64); null without one. */
  estimate_min: number | null;
  /** The assignee's `hourly_rate`; null without an assignee or a rate. */
  hourly_rate: number | null;
}

/**
 * The expected cost of a work order (contracts §78.1): its §40 `total` plus the time still to
 * go at the assignee's rate — `max(0, estimate_min − labor_minutes) / 60 × hourly_rate`, nothing
 * without an estimate, an assignee or a rate — to the cent. One function for the authority's
 * `approval_required`, the card and the server's approvals rule.
 */
export function expectedCost(
  totals: Pick<WorkOrderTotals, "total" | "labor_minutes">,
  input: ExpectedCostInput,
): number {
  const { estimate_min: estimate, hourly_rate: rate } = input;
  let remaining = 0;
  if (
    estimate !== null &&
    Number.isFinite(estimate) &&
    rate !== null &&
    Number.isFinite(rate) &&
    rate > 0
  ) {
    const minutes = Math.max(
      0,
      estimate - (Number.isFinite(totals.labor_minutes) ? totals.labor_minutes : 0),
    );
    remaining = (minutes / 60) * rate;
  }
  const total = Number.isFinite(totals.total) ? totals.total : 0;
  return roundMoney(total + remaining);
}

const MINUTES = /^(\d{1,4})$/;
const H_MM = /^(\d{1,2}):([0-5]\d)$/;

/**
 * A duration as a person types it: whole minutes (`45`, `90`) or `h:mm` (`1:30`); spaces around
 * are ignored. Null when it is neither, zero, or more than a day (`LABOR_MINUTES_MAX`).
 */
export function parseDuration(text: string): number | null {
  const s = text.trim();
  let minutes: number | null = null;
  const m = MINUTES.exec(s);
  if (m) minutes = Number(m[1]);
  else {
    const h = H_MM.exec(s);
    if (h) minutes = Number(h[1]) * 60 + Number(h[2]);
  }
  if (minutes === null || minutes < 1 || minutes > LABOR_MINUTES_MAX) return null;
  return minutes;
}

/** Minutes as `h:mm` (90 → `1:30`, 45 → `0:45`); `parseDuration` reads it back. */
export function formatDuration(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  const h = Math.floor(whole / 60);
  const mm = whole % 60;
  return `${h}:${String(mm).padStart(2, "0")}`;
}
