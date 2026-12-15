// Shifts and rosters (contracts §88), pure: when a shift of a site runs on a day — its start on
// that day's wall clock in the site's zone and its end the same day, or the next day for a night
// shift — and how long that is in real minutes (a night across a clock change is 7 or 9 hours,
// not 8); which shifts a roster puts a person on for a day; and **`capacityOn(person, day)`**, the
// one place a day's capacity is computed: the length of the person's shifts that day when a
// roster line is in force, 0 on a day off of their shift, else §81's rule (the person's hours per
// week, or the organization's default, shared evenly by the working days). §81's load and its
// Reports block read capacity through it alone.

import { dayCapacityMin, weeklyCapacityMinOf, workDaysOf } from "./capacity.ts";
import { instantOf, pmZone } from "./pm.ts";

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether a value is a wall-clock time `HH:MM` (00:00–23:59). */
export function isShiftTime(value: unknown): value is string {
  return typeof value === "string" && TIME.test(value);
}

/** Minutes after midnight of a `HH:MM` time; null when malformed. */
export function shiftTimeMin(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = TIME.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Whether a value is a real calendar date `YYYY-MM-DD` (no 2026-02-30). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return (
    t.getUTCFullYear() === Number(m[1]) &&
    t.getUTCMonth() + 1 === Number(m[2]) &&
    t.getUTCDate() === Number(m[3])
  );
}

/** Whether a value is a list of shift days: distinct ISO weekdays 1–7, at least one. */
export function isShiftDays(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 7 &&
    value.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) &&
    new Set(value).size === value.length
  );
}

/** Whether the shift ends the next day: its end is not after its start (equal = 24 hours). */
export function crossesMidnight(starts: string, ends: string): boolean {
  const s = shiftTimeMin(starts);
  const e = shiftTimeMin(ends);
  return s !== null && e !== null && e <= s;
}

function parts(date: string): { y: number; mo: number; d: number } | null {
  const m = DATE.exec(date);
  return m && isIsoDate(date) ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
}

function nextDay(p: { y: number; mo: number; d: number }) {
  const t = new Date(Date.UTC(p.y, p.mo - 1, p.d + 1));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** The ISO weekday (1 = Monday … 7 = Sunday) of a `YYYY-MM-DD` date; 0 when malformed. */
export function isoWeekdayOf(date: string): number {
  const p = parts(date);
  if (!p) return 0;
  const day = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
  return day === 0 ? 7 : day;
}

/** What a shift is made of, as these functions read it. */
export interface ShiftTimes {
  starts: string;
  ends: string;
}

/** One run of a shift: from its start to its end, unix ms. */
export interface ShiftSpan {
  start: number;
  end: number;
}

/**
 * The run of a shift that starts on `date` in `zone`: the start on that day's wall clock, the end
 * the same day or (a night shift) the next. A wall-clock time the zone skips when clocks go
 * forward moves forward by the gap and a repeated one is its first pass (`instantOf`, Temporal's
 * «compatible»), so the length is the real time between the two. Null for malformed input.
 */
export function shiftSpanOn(shift: ShiftTimes, date: string, zone: string): ShiftSpan | null {
  const day = parts(date);
  const s = shiftTimeMin(shift.starts);
  const e = shiftTimeMin(shift.ends);
  if (!day || s === null || e === null) return null;
  const tz = pmZone(zone);
  const endDay = e <= s ? nextDay(day) : day;
  const start = instantOf({ ...day, h: Math.floor(s / 60), mi: s % 60, s: 0, ms: 0 }, tz);
  const end = instantOf({ ...endDay, h: Math.floor(e / 60), mi: e % 60, s: 0, ms: 0 }, tz);
  return { start, end };
}

/** The real minutes of the run of a shift that starts on `date` in `zone` (0 when malformed). */
export function shiftLengthMin(shift: ShiftTimes, date: string, zone: string): number {
  const span = shiftSpanOn(shift, date, zone);
  return span ? Math.max(0, Math.round((span.end - span.start) / 60_000)) : 0;
}

// ----- rosters -----

/** A shift as the roster reads it (a deleted one is left out by `makeRoster`). */
export interface RosterShift extends ShiftTimes {
  id: string;
  site_id: string;
  name: string;
  days: readonly number[];
}

/** A roster line as the roster reads it. */
export interface RosterLine {
  person_id: string;
  shift_id: string;
  from_date: string;
  to_date: string | null;
}

/** The live shifts and roster lines, and the zone of a site. */
export interface Roster {
  shifts: ReadonlyMap<string, RosterShift>;
  /** Person id → their live lines whose shift is live. */
  lines: ReadonlyMap<string, readonly RosterLine[]>;
  zoneOf(siteId: string): string;
}

/** An empty roster: every day falls back to §81's rule. */
export const NO_ROSTER: Roster = {
  shifts: new Map(),
  lines: new Map(),
  zoneOf: () => "UTC",
};

type Fields = Readonly<Record<string, unknown>>;

function text(f: Fields, key: string): string | null {
  const v = f[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * A roster from replica rows (`fields` of live and deleted `shift` and `shift_assignment` rows):
 * deleted shifts and lines are left out, and so are lines of a shift that is gone or malformed.
 */
export function makeRoster(
  shiftRows: Iterable<{ id: string; fields: Fields }>,
  lineRows: Iterable<{ id: string; fields: Fields }>,
  zoneOf: (siteId: string) => string,
): Roster {
  const shifts = new Map<string, RosterShift>();
  for (const { id, fields: f } of shiftRows) {
    if (f.deleted_at != null) continue;
    const site = text(f, "site_id");
    if (!site || !isShiftTime(f.starts) || !isShiftTime(f.ends) || !isShiftDays(f.days)) continue;
    shifts.set(id, {
      id,
      site_id: site,
      name: text(f, "name") ?? "",
      starts: f.starts,
      ends: f.ends,
      days: [...f.days].sort((a, b) => a - b),
    });
  }
  const lines = new Map<string, RosterLine[]>();
  for (const { fields: f } of lineRows) {
    if (f.deleted_at != null) continue;
    const person = text(f, "person_id");
    const shiftId = text(f, "shift_id");
    const from = text(f, "from_date");
    if (!person || !shiftId || !isIsoDate(from) || !shifts.has(shiftId)) continue;
    const to = isIsoDate(f.to_date) ? f.to_date : null;
    const list = lines.get(person) ?? [];
    list.push({ person_id: person, shift_id: shiftId, from_date: from, to_date: to });
    lines.set(person, list);
  }
  return { shifts, lines, zoneOf };
}

/** Whether a roster line is in force on `date` (`from_date` ≤ date ≤ `to_date`, open-ended). */
export function lineInForce(line: RosterLine, date: string): boolean {
  return line.from_date <= date && (line.to_date === null || date <= line.to_date);
}

/** The person's roster lines in force on `date`. */
export function linesOn(roster: Roster, personId: string, date: string): RosterLine[] {
  return (roster.lines.get(personId) ?? []).filter((l) => lineInForce(l, date));
}

/** The shifts a person works that start on `date` (a line in force, the weekday among its days). */
export function shiftsOn(roster: Roster, personId: string, date: string): RosterShift[] {
  const weekday = isoWeekdayOf(date);
  const out: RosterShift[] = [];
  for (const line of linesOn(roster, personId, date)) {
    const s = roster.shifts.get(line.shift_id);
    if (s?.days.includes(weekday) && !out.includes(s)) out.push(s);
  }
  return out;
}

/** The shifts a person is rostered on at some day of `dates` (whether they run that day or not). */
export function shiftsOfPerson(
  roster: Roster,
  personId: string,
  dates: readonly string[],
): RosterShift[] {
  const out: RosterShift[] = [];
  for (const line of roster.lines.get(personId) ?? []) {
    if (!dates.some((d) => lineInForce(line, d))) continue;
    const s = roster.shifts.get(line.shift_id);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

// ----- capacity -----

/** A person as capacity reads them. */
export interface CapacityPerson {
  id: string;
  weekly_capacity_min: number | null;
}

/** What capacity reads besides the person: `org.settings` and the roster (none = §81's rule). */
export interface CapacityContext {
  settings: unknown;
  roster?: Roster | null;
}

/**
 * Where a day's capacity comes from: `week` — §81's share of the hours per week; `shift` — the
 * length of the person's shifts that day; `day_off` — a roster line is in force but none of its
 * shifts runs that day.
 */
export type CapacityBasis = "week" | "shift" | "day_off";

export interface DayCapacity {
  minutes: number;
  basis: CapacityBasis;
  /** The shifts that make it (`shift` only), in the roster's order. */
  shift_ids: string[];
}

/**
 * Contracts §88.1: a person's capacity on `date` (`YYYY-MM-DD`). With a roster line in force that
 * day: the real length of each of their shifts starting that day in its site's zone, added up (a
 * night shift counts on the day it starts; two shifts the same day add up), or 0 when none runs
 * (a day off). Without one: §81's rule — the person's minutes per week (else the organization's
 * default hours) shared evenly by the organization's working days, 0 on the others.
 */
export function capacityOn(
  person: CapacityPerson,
  date: string,
  ctx: CapacityContext,
): DayCapacity {
  const roster = ctx.roster;
  if (roster && linesOn(roster, person.id, date).length > 0) {
    const shifts = shiftsOn(roster, person.id, date);
    if (shifts.length === 0) return { minutes: 0, basis: "day_off", shift_ids: [] };
    let minutes = 0;
    for (const s of shifts) minutes += shiftLengthMin(s, date, roster.zoneOf(s.site_id));
    return { minutes, basis: "shift", shift_ids: shifts.map((s) => s.id) };
  }
  const week = weeklyCapacityMinOf(person.weekly_capacity_min, ctx.settings);
  return {
    minutes: dayCapacityMin(week, isoWeekdayOf(date), workDaysOf(ctx.settings)),
    basis: "week",
    shift_ids: [],
  };
}

/**
 * A person's capacity over the days of a week: the days added up; a week with no roster line in
 * force on any day is exactly §81's hours per week (no rounding of the even shares).
 */
export function weekCapacityMin(
  person: CapacityPerson,
  days: readonly DayCapacity[],
  ctx: CapacityContext,
): number {
  if (days.every((d) => d.basis === "week")) {
    return weeklyCapacityMinOf(person.weekly_capacity_min, ctx.settings);
  }
  return days.reduce((sum, d) => sum + d.minutes, 0);
}

// ----- who is on now -----

/** A person on a shift at some instant. */
export interface OnShift {
  person_id: string;
  shift: RosterShift;
  /** The day the run started (`YYYY-MM-DD`, the site's). */
  date: string;
  span: ShiftSpan;
}

/**
 * Who is on now (contracts §88.2): every person whose shift run covers the instant `at` — a run
 * that started today or, for a night shift, yesterday, in the shift's site zone, with a roster
 * line in force on the day it started. `sites` limits the shifts (null = every site). Sorted by
 * the end of the run, then the person id.
 */
export function onShiftAt(
  roster: Roster,
  at: number,
  dateIn: (ms: number, zone: string) => string,
  sites: readonly string[] | null = null,
): OnShift[] {
  const out: OnShift[] = [];
  for (const [person, lines] of roster.lines) {
    const seen = new Set<string>();
    for (const line of lines) {
      const s = roster.shifts.get(line.shift_id);
      if (!s || seen.has(s.id)) continue;
      if (sites !== null && !sites.includes(s.site_id)) continue;
      const zone = roster.zoneOf(s.site_id);
      const today = dateIn(at, zone);
      const p = parts(today);
      if (!p) continue;
      const y = new Date(Date.UTC(p.y, p.mo - 1, p.d - 1));
      const pad = (n: number, w = 2) => String(n).padStart(w, "0");
      const yesterday = `${pad(y.getUTCFullYear(), 4)}-${pad(y.getUTCMonth() + 1)}-${pad(y.getUTCDate())}`;
      for (const date of [today, yesterday]) {
        if (!shiftsOn(roster, person, date).includes(s)) continue;
        const span = shiftSpanOn(s, date, zone);
        if (span && span.start <= at && at < span.end) {
          out.push({ person_id: person, shift: s, date, span });
          seen.add(s.id);
          break;
        }
      }
    }
  }
  return out.sort((a, b) => a.span.end - b.span.end || a.person_id.localeCompare(b.person_id));
}
