// Parts beyond the stock sum (contracts §72), pure, for the web (the part page, the parts list,
// Reports → Stale stock), the server (the export, the `stock_low` notice) and the tests: the
// maximum and the reorder quantity (§72.1), stale stock — stock on hand that has not moved for N
// days of the site's calendar (§72.2) — and the units the form offers, with the rule that a count
// unit takes whole numbers only (§72.3).

import { lineCost } from "./money.ts";
import { addToDate, instantOf, pmZone, wallOf } from "./pm.ts";
import { isLiveMovement, type StockByPart, type StockMovement, stockOf } from "./stock.ts";

// ----- 72.1 the maximum and the reorder quantity -----

/** What the reorder rules need of a part. */
export interface ReorderPart {
  min_qty: number | null;
  max_qty: number | null;
}

const finite = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/**
 * The authority's `part_max_below_min` (contracts §72.1): both set and the maximum below the
 * minimum. Equal is allowed (order exactly back to the minimum).
 */
export function maxBelowMin(minQty: number | null | undefined, maxQty: number | null | undefined) {
  return finite(minQty) && finite(maxQty) && maxQty < minQty;
}

/**
 * The quantity to order (contracts §72.1): nothing while the stock on hand is above the minimum
 * (or the part has none); at or below it, up to the maximum when the part has one, else back to
 * the minimum (the hint of before). Null when there is nothing to order.
 */
export function reorderQty(onHand: number, part: ReorderPart): number | null {
  if (!finite(part.min_qty) || !finite(onHand) || onHand > part.min_qty) return null;
  const target = finite(part.max_qty) ? part.max_qty : part.min_qty;
  const qty = tidy(target - onHand);
  return qty > 0 ? qty : null;
}

/** «Over max» (contracts §72.1): the part has a maximum and more than it on hand. */
export function isOverMax(onHand: number, maxQty: number | null): boolean {
  return finite(maxQty) && finite(onHand) && onHand > maxQty;
}

// ----- 72.2 stale stock -----

/** The «Not moved for» choices of the parts list (days); the default first. */
export const STALE_DAYS_CHOICES = [180, 90, 365] as const;
export const STALE_DAYS_DEFAULT = 180;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What the stale rules need of a movement: a stock row with its time. */
export interface DatedMovement extends StockMovement {
  at: number;
}

/**
 * The time of each part's latest movement, any reason, over the live rows (a corrected mistake
 * and its correction moved nothing). A part that never moved is absent. An opening stock is a
 * movement like any other.
 */
export function lastMovementByPart(movements: Iterable<DatedMovement>): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of movements) {
    if (!isLiveMovement(m) || !finite(m.at)) continue;
    const prev = out.get(m.part_id);
    if (prev === undefined || m.at > prev) out.set(m.part_id, m.at);
  }
  return out;
}

/**
 * The first instant that still counts as «moved» for «not moved for `days` days» at `now`: the
 * start of the day `days − 1` days before today on the site's calendar. A part last moved before
 * it has gone `days` whole days of the site without a movement (today counts as one of them).
 */
export function staleCutoff(now: number, days: number, timeZone: string): number {
  const zone = pmZone(timeZone);
  const whole = Math.max(1, Math.floor(days));
  const today = wallOf(now, zone);
  const day = addToDate(today, -(whole - 1), "day");
  return instantOf({ ...day, h: 0, mi: 0, s: 0, ms: 0 }, zone);
}

/** Whether a part with `onHand` and its last movement is stale against `cutoff`. */
export function isStale(onHand: number, lastMovement: number | null, cutoff: number): boolean {
  if (!finite(onHand) || onHand <= 0) return false;
  return lastMovement === null || lastMovement < cutoff;
}

/** What a stale row needs of a part. */
export interface StalePart {
  id: string;
  code: string | null;
  name: string;
  unit: string;
  unit_cost: number | null;
}

/** One line of Reports → Stale stock (contracts §72.2). */
export interface StaleRow<P extends StalePart = StalePart> {
  part: P;
  on_hand: number;
  /** On hand × unit cost to the cent (§67.2); null without a unit cost. */
  value: number | null;
  /** The latest live movement, or null when the part never moved. */
  last_movement: number | null;
  /** Whole days since the last movement at `now` (null when it never moved). */
  idle_days: number | null;
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * The stale parts (contracts §72.2): stock on hand above zero and no live movement since the
 * cutoff (one for all, or per part — each site has its own calendar), by value (the largest
 * first, parts without a cost last), then on hand, then code.
 */
export function staleStock<P extends StalePart>(
  parts: Iterable<P>,
  stock: StockByPart,
  lastMovement: ReadonlyMap<string, number>,
  cutoff: number | ((part: P) => number),
  now: number,
): StaleRow<P>[] {
  const out: StaleRow<P>[] = [];
  for (const part of parts) {
    const onHand = stockOf(stock, part.id);
    const last = lastMovement.get(part.id) ?? null;
    if (!isStale(onHand, last, typeof cutoff === "number" ? cutoff : cutoff(part))) continue;
    out.push({
      part,
      on_hand: onHand,
      value: finite(part.unit_cost) ? lineCost(onHand, part.unit_cost) : null,
      last_movement: last,
      idle_days: last === null ? null : Math.max(0, Math.floor((now - last) / DAY_MS)),
    });
  }
  return out.sort(
    (a, b) =>
      (b.value ?? -1) - (a.value ?? -1) ||
      b.on_hand - a.on_hand ||
      collator.compare(a.part.code ?? "￿", b.part.code ?? "￿") ||
      collator.compare(a.part.name, b.part.name) ||
      (a.part.id < b.part.id ? -1 : a.part.id > b.part.id ? 1 : 0),
  );
}

/** Σ value of the rows (each already to the cent), to the cent. */
export function staleTotal(rows: readonly StaleRow[]): number {
  let sum = 0;
  for (const r of rows) if (r.value !== null) sum += r.value;
  return Math.round(sum * 100) / 100;
}

// ----- 72.3 units -----

/** The units the part form offers (a datalist: the unit stays free text). */
export const COMMON_PART_UNITS = [
  "pc",
  "pair",
  "set",
  "box",
  "pack",
  "roll",
  "m",
  "mm",
  "ft",
  "in",
  "L",
  "mL",
  "gal",
  "kg",
  "g",
  "lb",
  "h",
] as const;

/** Units that count things: their quantities are whole numbers (contracts §72.3). */
export const COUNT_PART_UNITS = ["pc", "pair", "set", "box", "pack", "roll"] as const;

const COUNT_SET: ReadonlySet<string> = new Set(COUNT_PART_UNITS);

/** Whether `unit` counts things (any case, edge spaces ignored): `pc`, `Box`, ` set `. */
export function isCountUnit(unit: string | null | undefined): boolean {
  return typeof unit === "string" && COUNT_SET.has(unit.trim().toLowerCase());
}
