// Meter analytics and PM by meter (contracts §54), shared by the server's generator and the web
// app. Pure: live readings in, numbers out — no clock, no state.
//
// - The **total** of a counter is its running value across resets: the readings in `read_at`
//   order (the id breaks a tie, so the order of arrival never matters), the first reading's value
//   as the baseline, and every later reading adding what the counter gained since the one before
//   it. A `reset` reading starts a new segment that adds to the total reached at the reset — the
//   counter restarted from zero, so the reading's own value is gained (never less than zero). A
//   counter that went down without a reset (possible only once a reset between was retracted) is
//   read the same way. The total never goes down along the readings. A retracted reading counts
//   for nothing (a retract row is the corrected reading, the repo's retract-as-copy convention).
// - The **rate** is the total gained per day over the readings of the last 30 days before the
//   latest one: at least two readings a day or more apart, else there is no rate ("not enough
//   readings").
// - The **forecast** of a value is the latest reading's time + (value − total) / rate.
// - A meter schedule is **due** when the total reaches `meter_due − meter_lead`; generating its
//   work order moves `meter_due` on by whole intervals until it is above the total (a jump over
//   several intervals makes one work order, decision 5 of Part X).

import { SYSTEM_ACTOR_ID } from "./ids.ts";

const DAY_MS = 86_400_000;

/** Days of readings the rate looks at, back from the latest reading. */
export const METER_RATE_WINDOW_DAYS = 30;

/** A reading as the analytics need it; a retracted one (`retracted: true`) counts for nothing. */
export interface MeterPoint {
  id: string;
  value: number;
  read_at: number;
  reset?: boolean;
  retracted?: boolean;
}

/** Totals are kept to six decimals, so a sum of readings typed with decimals does not drift. */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function byReadAt(a: MeterPoint, b: MeterPoint): number {
  return a.read_at - b.read_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The live readings in `read_at` order, each with the counter's running total at it. */
export function counterTotals<T extends MeterPoint>(
  readings: readonly T[],
): Array<T & { total: number }> {
  const sorted = readings
    .filter((r) => r.retracted !== true && Number.isFinite(r.value) && Number.isFinite(r.read_at))
    .sort(byReadAt);
  const out: Array<T & { total: number }> = [];
  // total = base + (value − origin) inside a segment; a new segment starts at a reset.
  let base = 0;
  let origin = 0;
  let prev: { value: number; total: number } | null = null;
  for (const r of sorted) {
    if (prev !== null && (r.reset === true || r.value < prev.value)) {
      base = prev.total;
      origin = Math.min(0, r.value);
    }
    const total = round6(base + (r.value - origin));
    out.push({ ...r, total });
    prev = { value: r.value, total };
  }
  return out;
}

/** The counter's total now (at its latest reading); null without readings. */
export function counterTotal(readings: readonly MeterPoint[]): number | null {
  const totals = counterTotals(readings);
  return totals.at(-1)?.total ?? null;
}

/**
 * The total gained per day over the readings of the last 30 days before the latest one; null
 * with fewer than two readings in that window or when they span less than a day.
 */
export function meterRate(readings: readonly MeterPoint[]): number | null {
  const totals = counterTotals(readings);
  const last = totals.at(-1);
  if (!last) return null;
  const from = last.read_at - METER_RATE_WINDOW_DAYS * DAY_MS;
  const first = totals.find((r) => r.read_at >= from);
  if (!first || first === last) return null;
  const days = (last.read_at - first.read_at) / DAY_MS;
  if (days < 1) return null;
  return (last.total - first.total) / days;
}

/**
 * When the counter is expected to reach `value`: the latest reading's time + (value − total) /
 * rate (in the past when the total is beyond it already); null without a rate or when the counter
 * has not moved over the window.
 */
export function meterForecast(readings: readonly MeterPoint[], value: number): number | null {
  const totals = counterTotals(readings);
  const last = totals.at(-1);
  const rate = meterRate(readings);
  if (!last || rate === null || rate <= 0) return null;
  return Math.round(last.read_at + ((value - last.total) / rate) * DAY_MS);
}

/** The first reading at which the total reaches `threshold`, or undefined. */
export function meterCrossing<T extends MeterPoint & { total: number }>(
  totals: readonly T[],
  threshold: number,
): T | undefined {
  return totals.find((r) => r.total >= threshold);
}

/**
 * The next `meter_due` once the work order of `due` is generated: `due` plus whole intervals, the
 * first value above `total` (at least one interval on).
 */
export function meterDueAfter(due: number, interval: number, total: number): number {
  let k = Math.max(1, Math.floor((total - due) / interval) + 1);
  let next = round6(due + k * interval);
  while (next <= total) {
    k += 1;
    next = round6(due + k * interval);
  }
  return next;
}

/** A meter schedule's trigger as the generator and the screens read it (contracts §54). */
export interface PmMeterPlan {
  meter_id: string;
  interval: number;
  /** Null until the first run writes the total + the interval. */
  due: number | null;
  lead: number;
  active: boolean;
  last_work_order_id: string | null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Whether a schedule's fields say `mode: "meter"`. */
export function isMeterSchedule(fields: Readonly<Record<string, unknown>>): boolean {
  return fields.mode === "meter";
}

/**
 * Reads a `mode: "meter"` schedule's trigger; null for a calendar schedule or one whose meter
 * fields cannot drive it (no meter, a missing or non-positive interval).
 */
export function pmMeterPlanOf(fields: Readonly<Record<string, unknown>>): PmMeterPlan | null {
  if (!isMeterSchedule(fields)) return null;
  const meterId = fields.meter_id;
  const interval = fields.meter_interval;
  if (typeof meterId !== "string" || meterId === "" || !finite(interval) || interval <= 0) {
    return null;
  }
  const lead = finite(fields.meter_lead) && fields.meter_lead > 0 ? fields.meter_lead : 0;
  return {
    meter_id: meterId,
    interval,
    due: finite(fields.meter_due) ? fields.meter_due : null,
    lead,
    active: fields.active !== false,
    last_work_order_id:
      typeof fields.last_work_order_id === "string" ? fields.last_work_order_id : null,
  };
}

/** The value the schedule waits for: `meter_due`, else the total + the interval (null: unknown). */
export function pmMeterDue(plan: PmMeterPlan, total: number | null): number | null {
  if (plan.due !== null) return plan.due;
  return total === null ? null : round6(total + plan.interval);
}

/**
 * The next `count` due values of a meter schedule as a preview: the current one, then one
 * interval apart.
 */
export function pmMeterUpcoming(due: number, interval: number, count = 5): number[] {
  return Array.from({ length: count }, (_, i) => round6(due + i * interval));
}

// ----- A reading from a LineKeeper On device (contracts §195) ----------------------------------

/** The start of the note the bridge writes on a device's reading (§150.3, §195): the device's name follows. */
export const LK_READING_NOTE_PREFIX = "From LineKeeper device ";

/** The note of a device's reading: `From LineKeeper device <name>` (the name already one line). */
export function lkReadingNote(deviceName: string): string {
  return `${LK_READING_NOTE_PREFIX}${deviceName}`;
}

/**
 * The device a reading is from (contracts §195): `{ name }` for a reading by the system actor whose
 * note is a device's (`lkReadingNote`), else null — a person's reading, or anything else the server
 * wrote on its own (its readings made before the note named the device among them: «Server»).
 */
export function lkReadingDevice(
  by: string | null | undefined,
  note: string | null | undefined,
): { name: string } | null {
  if (by !== SYSTEM_ACTOR_ID || typeof note !== "string") return null;
  if (!note.startsWith(LK_READING_NOTE_PREFIX)) return null;
  const name = note.slice(LK_READING_NOTE_PREFIX.length).trim();
  return name === "" ? null : { name };
}
