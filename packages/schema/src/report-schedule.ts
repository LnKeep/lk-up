// When a scheduled report goes out (contracts §91.3): weekly on a weekday or monthly on a day of
// the month, at a local time of a zone. Pure; the server's sweep asks for the latest run at or
// before now, the form shows the next one. Daylight saving: a local time that does not exist that
// day (the hour skipped in spring) runs at the first instant after the gap; a local time that
// happens twice (the hour repeated in autumn) runs at its first pass. The server derives a sending's id
// from the schedule and the run, so each run is sent once.

import { dateInZone, safeZone, zoneOffset } from "./report-data/zone.ts";
import {
  REPORT_SCHEDULE_FREQUENCIES,
  REPORT_SCHEDULE_MONTH_DAY_MAX,
  REPORT_SCHEDULE_RECIPIENTS_MAX,
  type ReportScheduleFrequency,
} from "./tables/reports.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** How late a run may still go out (the server was down, or email came on late). */
export const REPORT_SCHEDULE_CATCH_UP_MS = DAY_MS;

/** What decides the runs of a schedule. */
export interface ReportScheduleRule {
  frequency: ReportScheduleFrequency;
  /** Weekly: 1 = Monday … 7 = Sunday. */
  weekday: number | null;
  /** Monthly: 1–28. */
  month_day: number | null;
  /** Minutes after local midnight, 0–1439. */
  minute: number;
  timezone: string;
}

/** Whether `zone` is a time zone this runtime knows (`Intl`). */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "" || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

/**
 * The first field of a schedule that is wrong (`frequency`, `weekday`, `month_day`, `minute`,
 * `timezone`), or null. Weekly needs a weekday and no day of the month; monthly the reverse.
 */
export function reportScheduleRuleProblem(
  rule: Partial<Record<keyof ReportScheduleRule, unknown>>,
): keyof ReportScheduleRule | null {
  if (!(REPORT_SCHEDULE_FREQUENCIES as readonly unknown[]).includes(rule.frequency)) {
    return "frequency";
  }
  if (rule.frequency === "weekly") {
    if (!isInt(rule.weekday, 1, 7)) return "weekday";
    if (rule.month_day !== null && rule.month_day !== undefined) return "month_day";
  } else {
    if (!isInt(rule.month_day, 1, REPORT_SCHEDULE_MONTH_DAY_MAX)) return "month_day";
    if (rule.weekday !== null && rule.weekday !== undefined) return "weekday";
  }
  if (!isInt(rule.minute, 0, 1439)) return "minute";
  if (!isTimeZone(rule.timezone)) return "timezone";
  return null;
}

/** Whether `ids` is a list of 1 to `REPORT_SCHEDULE_RECIPIENTS_MAX` distinct non-empty strings. */
export function isRecipientList(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= REPORT_SCHEDULE_RECIPIENTS_MAX &&
    ids.every((id) => typeof id === "string" && id !== "" && id.length <= 64) &&
    new Set(ids).size === ids.length
  );
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(date: string): [number, number, number] {
  const m = DATE.exec(date);
  return [Number(m?.[1] ?? 1970), Number(m?.[2] ?? 1), Number(m?.[3] ?? 1)];
}

/** `YYYY-MM-DD` moved by `n` calendar days. */
function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The wall clock of `ms` in `zone` as a UTC-encoded number (`Date.UTC` of the local fields). */
function wallMs(ms: number, zone: string): number {
  return Math.floor(ms / 1000) * 1000 + zoneOffset(ms, zone);
}

/**
 * The instant the local `date` at `minute` happens in `zone`: its first pass when the clock goes
 * back over it, the end of the gap when the clock jumps over it.
 */
export function localInstant(date: string, minute: number, zone: string): number {
  const z = safeZone(zone);
  const [y, m, d] = parts(date);
  const wall = Date.UTC(y, m - 1, d) + minute * MINUTE_MS;
  // The offsets a day either side cover any single transition near the wall time.
  const before = zoneOffset(wall - DAY_MS, z);
  const after = zoneOffset(wall + DAY_MS, z);
  const candidates = [...new Set([wall - before, wall - after])].sort((a, b) => a - b);
  for (const t of candidates) if (wallMs(t, z) === wall) return t;
  // In a gap: the first instant whose wall clock is past the wall time.
  let lo = Math.min(...candidates);
  let hi = Math.max(...candidates);
  if (wallMs(lo, z) >= wall) return lo;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (mid === lo) break;
    if (wallMs(mid, z) >= wall) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Monday = 1 … Sunday = 7 of a `YYYY-MM-DD` date. */
export function isoWeekday(date: string): number {
  const [y, m, d] = parts(date);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 ? 7 : day;
}

/** Whether a schedule runs on the local `date`. */
function runsOn(rule: ReportScheduleRule, date: string): boolean {
  return rule.frequency === "weekly"
    ? isoWeekday(date) === rule.weekday
    : parts(date)[2] === rule.month_day;
}

/** The days a search looks at around a date: a month and a little more covers both kinds. */
const SEARCH_DAYS = 40;

/** The latest run at or before `now`; null only for a rule that never runs (a bad one). */
export function previousRun(rule: ReportScheduleRule, now: number): number | null {
  const zone = safeZone(rule.timezone);
  const today = dateInZone(now, zone);
  for (let i = -1; i <= SEARCH_DAYS; i++) {
    const date = addDays(today, -i);
    if (!runsOn(rule, date)) continue;
    const at = localInstant(date, rule.minute, zone);
    if (at <= now) return at;
  }
  return null;
}

/** The earliest run after `now`; null only for a rule that never runs. */
export function nextRun(rule: ReportScheduleRule, now: number): number | null {
  const zone = safeZone(rule.timezone);
  const today = dateInZone(now, zone);
  for (let i = -1; i <= SEARCH_DAYS; i++) {
    const date = addDays(today, i);
    if (!runsOn(rule, date)) continue;
    const at = localInstant(date, rule.minute, zone);
    if (at > now) return at;
  }
  return null;
}

/**
 * The run a sweep at `now` should send, or null: the latest run at or before `now`, if the
 * schedule existed by then (`since`, its creation or last change) and it is at most
 * `REPORT_SCHEDULE_CATCH_UP_MS` old.
 */
export function dueRun(rule: ReportScheduleRule, since: number, now: number): number | null {
  const at = previousRun(rule, now);
  if (at === null || at < since || now - at > REPORT_SCHEDULE_CATCH_UP_MS) return null;
  return at;
}
