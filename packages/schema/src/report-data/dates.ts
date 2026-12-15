// Calendar buckets the list filters share (contracts §56): today, this week, the next N days and
// a period of creation, each on the site's calendar (a work order's due date is the end of a day
// in its site's zone, contracts §20). Pure; bounds are computed once per zone and filter pass.

import { dateInZone, endOfDayMs } from "./zone.ts";

export const DAY_MS = 86_400_000;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` moved by `n` calendar days. */
export function addDays(date: string, n: number): string {
  const m = DATE.exec(date);
  if (!m) return date;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  const pad = (v: number, w = 2) => String(v).padStart(w, "0");
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Monday = 0 … Sunday = 6 of a `YYYY-MM-DD` date (ISO weeks). */
export function weekdayOf(date: string): number {
  const m = DATE.exec(date);
  if (!m) return 0;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return (day + 6) % 7;
}

/** The first millisecond of `date` in `zone`. */
export function startOfDayMs(date: string, zone: string): number | null {
  const before = endOfDayMs(addDays(date, -1), zone);
  return before === null ? null : before + 1;
}

export interface DayBounds {
  /** Today's first and last millisecond in the zone. */
  todayStart: number;
  todayEnd: number;
  /** Monday's first and Sunday's last millisecond of the week holding today. */
  weekStart: number;
  weekEnd: number;
  /** The last millisecond 7 and 30 days from today (the end of that day). */
  next7End: number;
  next30End: number;
}

/** The buckets of `now` on the zone's calendar. */
export function dayBounds(now: number, zone: string): DayBounds {
  const today = dateInZone(now, zone);
  const monday = addDays(today, -weekdayOf(today));
  const end = (date: string) => endOfDayMs(date, zone) ?? now;
  const start = (date: string) => startOfDayMs(date, zone) ?? now;
  return {
    todayStart: start(today),
    todayEnd: end(today),
    weekStart: start(monday),
    weekEnd: end(addDays(monday, 6)),
    next7End: end(addDays(today, 7)),
    next30End: end(addDays(today, 30)),
  };
}

/** A memo of `dayBounds` per zone for one filter pass. */
export function boundsCache(now: number): (zone: string) => DayBounds {
  const cache = new Map<string, DayBounds>();
  return (zone) => {
    let b = cache.get(zone);
    if (!b) {
      b = dayBounds(now, zone);
      cache.set(zone, b);
    }
    return b;
  };
}

/** The presets of a period filter: the last N days. */
export const PERIOD_PRESETS = ["7d", "30d", "90d", "365d"] as const;

export type Period =
  | { kind: "last"; days: number }
  | { kind: "range"; from: string | null; to: string | null };

/** `30d` → the last 30 days; `2026-09-01..2026-09-30` (either end may be empty) → a range. */
export function parsePeriod(value: string): Period | null {
  const last = /^(\d{1,4})d$/.exec(value);
  if (last) {
    const days = Number(last[1]);
    return days > 0 ? { kind: "last", days } : null;
  }
  const range = /^(\d{4}-\d{2}-\d{2})?\.\.(\d{4}-\d{2}-\d{2})?$/.exec(value);
  if (!range || (!range[1] && !range[2])) return null;
  return { kind: "range", from: range[1] ?? null, to: range[2] ?? null };
}

/** `2026-09-01..2026-09-30` from two date inputs; null when both are empty. */
export function formatRange(from: string, to: string): string | null {
  if (!from && !to) return null;
  return `${from}..${to}`;
}

/**
 * Whether an instant falls in a period: the last N days up to `now`, or a range of whole days on
 * the zone's calendar (both ends included).
 */
export function periodMatcher(period: Period, now: number): (ms: number, zone: string) => boolean {
  if (period.kind === "last") {
    const since = now - period.days * DAY_MS;
    return (ms) => ms >= since;
  }
  const cache = new Map<string, [number, number]>();
  return (ms, zone) => {
    let bounds = cache.get(zone);
    if (!bounds) {
      const from = period.from ? (startOfDayMs(period.from, zone) ?? 0) : 0;
      const to = period.to
        ? (endOfDayMs(period.to, zone) ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER;
      bounds = [from, to];
      cache.set(zone, bounds);
    }
    return ms >= bounds[0] && ms <= bounds[1];
  };
}
