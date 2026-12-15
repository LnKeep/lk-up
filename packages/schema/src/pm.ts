// PM calendar arithmetic (plan 3.3 item 7, contracts §24), shared by the server's generator and
// the web app's preview. Pure: `Intl` for the site's IANA timezone, no dependencies.
//
// Dates are computed on the site's wall clock: a due date keeps its local time of day, days and
// weeks add local calendar days (a DST change does not move 23:59 to 00:59), and month and year
// steps clamp to the last day of the month (31 Jan + 1 month = 28/29 Feb). A fixed schedule's
// dates are counted from `start_at` — the n-th date is `start + n × interval`, clamped on its own —
// so a short month never drags the following dates (31 Jan, 28 Feb, 31 Mar, 30 Apr, …).

import type { PmIntervalUnit, PmMode } from "./zod/enums.ts";

const DAY_MS = 86_400_000;
const PM_UNITS: readonly string[] = ["day", "week", "month", "year"];

/** The answers `pmZone` already got from `Intl`, by the name asked about. */
const zoneAnswers = new Map<string, string>();
/** Names are the sites' zones (a handful); a flood of bad ones only restarts the cache. */
const ZONE_ANSWERS_MAX = 512;

/**
 * The zone itself when `Intl` knows it, else UTC (a site with a bad timezone still works). Asked
 * once per name: building an `Intl.DateTimeFormat` to check a zone costs tens of microseconds, and
 * the export and the reports ask for every cell they date (contracts §75.2: 50 000 checks made the
 * export of 10 000 work orders take ~4 s).
 */
export function pmZone(timeZone: unknown): string {
  if (typeof timeZone !== "string" || timeZone === "") return "UTC";
  const known = zoneAnswers.get(timeZone);
  if (known !== undefined) return known;
  let zone = "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    zone = timeZone;
  } catch {
    // unknown to Intl: UTC
  }
  if (zoneAnswers.size >= ZONE_ANSWERS_MAX) zoneAnswers.clear();
  zoneAnswers.set(timeZone, zone);
  return zone;
}

/** A wall-clock reading: calendar date and time of day in some zone (month 1–12). */
export interface WallTime {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  ms: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

/** The wall clock of the instant `ms` in `timeZone`. */
export function wallOf(ms: number, timeZone: string): WallTime {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(ms)) parts[p.type] = p.value;
  const year = Number(parts.year);
  return {
    y: parts.era === "BC" ? 1 - year : year,
    mo: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour) % 24,
    mi: Number(parts.minute),
    s: Number(parts.second),
    ms: ((ms % 1000) + 1000) % 1000,
  };
}

function wallAsUtc(w: WallTime): number {
  const t = new Date(0);
  t.setUTCFullYear(w.y, w.mo - 1, w.d);
  t.setUTCHours(w.h, w.mi, w.s, w.ms);
  return t.getTime();
}

/** How far the zone's wall clock is ahead of UTC at the instant `ms`. */
function offsetAt(ms: number, timeZone: string): number {
  return wallAsUtc(wallOf(ms, timeZone)) - ms;
}

/**
 * The instant a wall-clock reading names in `timeZone`. A reading that happens twice (the hour
 * repeated when clocks go back) is the earlier instant; a reading that never happens (skipped when
 * clocks go forward) moves forward by the gap — `Temporal`'s "compatible" choice.
 */
export function instantOf(w: WallTime, timeZone: string): number {
  const wall = wallAsUtc(w);
  const candidates = [
    wall - offsetAt(wall - DAY_MS, timeZone),
    wall - offsetAt(wall + DAY_MS, timeZone),
  ];
  const valid = candidates.filter((c) => wallAsUtc(wallOf(c, timeZone)) === wall);
  if (valid.length > 0) return Math.min(...valid);
  return Math.max(...candidates);
}

function daysInMonth(y: number, mo: number): number {
  const t = new Date(0);
  t.setUTCFullYear(y, mo, 0);
  return t.getUTCDate();
}

/**
 * The calendar date `n` units after `(y, mo, d)`; month and year steps land on `anchorDay`
 * clamped to the length of the target month.
 */
export function addToDate(
  date: { y: number; mo: number; d: number },
  n: number,
  unit: PmIntervalUnit,
  anchorDay: number = date.d,
): { y: number; mo: number; d: number } {
  if (unit === "day" || unit === "week") {
    const t = new Date(0);
    t.setUTCFullYear(date.y, date.mo - 1, date.d + (unit === "week" ? 7 * n : n));
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
  const months = unit === "year" ? 12 * n : n;
  const index = date.y * 12 + (date.mo - 1) + months;
  const y = Math.floor(index / 12);
  const mo = index - y * 12 + 1;
  return { y, mo, d: Math.min(anchorDay, daysInMonth(y, mo)) };
}

/** `ms` moved by `n` units on the zone's calendar, keeping its local time of day. */
export function addInterval(ms: number, n: number, unit: PmIntervalUnit, timeZone: string): number {
  const w = wallOf(ms, timeZone);
  return instantOf({ ...w, ...addToDate(w, n, unit) }, timeZone);
}

/** The `n`-th date of a fixed schedule: `start + n × interval` on the zone's calendar. */
export function occurrenceAt(
  startAt: number,
  n: number,
  count: number,
  unit: PmIntervalUnit,
  timeZone: string,
): number {
  if (n <= 0) return startAt;
  const w = wallOf(startAt, timeZone);
  return instantOf({ ...w, ...addToDate(w, n * count, unit, w.d) }, timeZone);
}

const APPROX_UNIT_MS: Record<PmIntervalUnit, number> = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30.436875 * DAY_MS,
  year: 365.2425 * DAY_MS,
};

/**
 * A rough length of "every `count` `unit`" in ms (a month is 30.44 days), to compare intervals of
 * different units — "monthly is longer than weekly" (contracts §98).
 */
export function pmIntervalMs(count: number, unit: PmIntervalUnit): number {
  return APPROX_UNIT_MS[unit] * count;
}

/** The first date of a fixed schedule beyond `bound`: strictly after it, or at or after it. */
function occurrenceBeyond(
  startAt: number,
  bound: number,
  count: number,
  unit: PmIntervalUnit,
  timeZone: string,
  inclusive: boolean,
): number {
  const beyond = (at: number) => (inclusive ? at >= bound : at > bound);
  if (beyond(startAt)) return startAt;
  let n = Math.max(0, Math.floor((bound - startAt) / (APPROX_UNIT_MS[unit] * count)) - 2);
  while (n > 0 && beyond(occurrenceAt(startAt, n, count, unit, timeZone))) n -= 1;
  let at = occurrenceAt(startAt, n, count, unit, timeZone);
  while (!beyond(at)) {
    n += 1;
    at = occurrenceAt(startAt, n, count, unit, timeZone);
  }
  return at;
}

/** The first date of a fixed schedule strictly after `after` (the start itself when later). */
export function occurrenceAfter(
  startAt: number,
  after: number,
  count: number,
  unit: PmIntervalUnit,
  timeZone: string,
): number {
  return occurrenceBeyond(startAt, after, count, unit, timeZone, false);
}

/** The first date of a fixed schedule at or after `from` (`from` itself when it is a date). */
export function occurrenceFrom(
  startAt: number,
  from: number,
  count: number,
  unit: PmIntervalUnit,
  timeZone: string,
): number {
  return occurrenceBeyond(startAt, from, count, unit, timeZone, true);
}

/**
 * When the work order of `due` appears: the start (00:00 site time) of the day `leadDays`
 * calendar days before the due date — lead 3 on a Friday due date is Tuesday morning, lead 0 is
 * the morning of the due day.
 */
export function leadStart(due: number, leadDays: number, timeZone: string): number {
  const w = wallOf(due, timeZone);
  const day = addToDate(w, -leadDays, "day");
  return instantOf({ ...day, h: 0, mi: 0, s: 0, ms: 0 }, timeZone);
}

/**
 * A floating schedule's next due date: the day the work was done plus the interval, at the time
 * of day of `start_at`. When that is not after `after` (the occurrence just done — a lead longer
 * than the interval and the work done early) it keeps adding intervals, so every occurrence has
 * its own date.
 */
export function floatingNext(
  doneAt: number,
  startAt: number,
  after: number,
  count: number,
  unit: PmIntervalUnit,
  timeZone: string,
): number {
  const done = wallOf(doneAt, timeZone);
  const time = wallOf(startAt, timeZone);
  for (let k = 1; ; k += 1) {
    const date = addToDate(done, k * count, unit, done.d);
    const at = instantOf({ ...time, ...date }, timeZone);
    if (at > after) return at;
  }
}

/** A schedule as the calendar needs it; defaults of the table applied. */
export interface PmPlan {
  mode: PmMode;
  interval_count: number;
  interval_unit: PmIntervalUnit;
  start_at: number;
  lead_days: number;
  active: boolean;
  next_due_at: number | null;
  last_work_order_id: string | null;
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Reads a `pm_schedule` state's fields with the table defaults (`fixed`, three days of lead,
 * active); null when the fields cannot drive a calendar (a corrupt or future-schema row, or a
 * `mode: "meter"` schedule — its calendar fields are ignored, contracts §54).
 */
export function pmPlanOf(fields: Readonly<Record<string, unknown>>): PmPlan | null {
  if (fields.mode === "meter") return null;
  const unit = fields.interval_unit;
  if (typeof unit !== "string" || !PM_UNITS.includes(unit)) return null;
  if (!isInt(fields.interval_count, 1, 365)) return null;
  if (!isInt(fields.start_at, 0, Number.MAX_SAFE_INTEGER)) return null;
  const lead = fields.lead_days ?? 3;
  if (!isInt(lead, 0, 60)) return null;
  const next = fields.next_due_at;
  return {
    mode: fields.mode === "floating" ? "floating" : "fixed",
    interval_count: fields.interval_count,
    interval_unit: unit as PmIntervalUnit,
    start_at: fields.start_at,
    lead_days: lead,
    active: fields.active !== false,
    next_due_at: typeof next === "number" && Number.isFinite(next) ? next : null,
    last_work_order_id:
      typeof fields.last_work_order_id === "string" ? fields.last_work_order_id : null,
  };
}

/**
 * The due date the schedule waits for now: `next_due_at` when set; else, for a fixed schedule
 * that already generated work, its first date after the last generated one (a manager moved the
 * start, which clears `next_due_at`); else `start_at`.
 */
export function pmCurrentDue(plan: PmPlan, lastDue: number | null, timeZone: string): number {
  if (plan.next_due_at !== null) return plan.next_due_at;
  if (plan.mode === "fixed" && lastDue !== null && lastDue >= plan.start_at) {
    return occurrenceAfter(
      plan.start_at,
      lastDue,
      plan.interval_count,
      plan.interval_unit,
      timeZone,
    );
  }
  return plan.start_at;
}

/**
 * The fixed schedule's date after `due` once it is generated: the first calendar date after `due`
 * that is not before `now` — after a long stop the dates missed while the server was off are
 * skipped (one overdue work order). A date due at this very instant is not missed: it is today's
 * work, and the same run generates it because its lead window is open.
 */
export function pmFixedNext(plan: PmPlan, due: number, now: number, timeZone: string): number {
  const { start_at, interval_count, interval_unit } = plan;
  // Both are dates of one increasing calendar, so the later one is the first that satisfies both.
  return Math.max(
    occurrenceAfter(start_at, due, interval_count, interval_unit, timeZone),
    occurrenceFrom(start_at, now, interval_count, interval_unit, timeZone),
  );
}

/**
 * The next `count` due dates as a preview: the current due date, then the calendar for a fixed
 * schedule, or one interval apart for a floating one (as if each is done on its due day).
 */
export function pmUpcoming(
  plan: PmPlan,
  lastDue: number | null,
  timeZone: string,
  count = 5,
): number[] {
  const out: number[] = [];
  let due = pmCurrentDue(plan, lastDue, timeZone);
  for (let i = 0; i < count; i += 1) {
    out.push(due);
    due =
      plan.mode === "fixed"
        ? occurrenceAfter(plan.start_at, due, plan.interval_count, plan.interval_unit, timeZone)
        : floatingNext(due, plan.start_at, due, plan.interval_count, plan.interval_unit, timeZone);
  }
  return out;
}
