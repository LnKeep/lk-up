// «Check due» (contracts §171): the moments at which a machine's operator check is asked — the start
// of a shift, the end of a shift, a washdown, a stop — and what is due now. Pure and offline: one
// reader over the rows a replica holds (the machine's check, its site's shifts and zone, its stops,
// its washdown comments, its checks), run on every phone; no job, no state, no notification. «Due» is
// computed, never stored (171.1 c). The server's digest runs the same functions (8b).
//
// A moment is an instant with its kind(s) and a window: a check made from `from` answers it, one made
// by `by` is on time. Each kind has its own window (the table of 171.3); a stop of 15 minutes or
// more holds everything back until it ends (171.3, «Nothing is due while a long stop lasts»).
// The same moments give the manager's counts (`checkCounts`, 8b): asked, on time, missed.

import { pmZone, wallOf } from "./pm.ts";
import { isoWeekdayOf, isShiftDays, isShiftTime, shiftSpanOn } from "./shifts.ts";

/** The moments a check can be asked at (contracts §171.2), in the order the editor lists them. */
export const CHECK_MOMENTS = ["shift_start", "shift_end", "washdown_done", "after_stop"] as const;
export type CheckMoment = (typeof CHECK_MOMENTS)[number];

/** N, the minutes a check may take: 60 unless the procedure says otherwise (5–480). */
export const CHECK_MISSED_MIN_DEFAULT = 60;
export const CHECK_MISSED_MIN_MIN = 5;
export const CHECK_MISSED_MIN_MAX = 480;

/** A stop of this length or more is a *long* stop; a shorter one is ignored (contracts §171.3). */
export const CHECK_STOP_MIN_MS = 15 * 60_000;

/** The moments looked at: the 7 days before now (a Friday washdown still asks on Monday). */
export const CHECK_LOOKBACK_DAYS = 7;

/** `procedure.check_when` (contracts §171.2): the moments, when they last changed, N. */
export interface CheckWhen {
  /** 1–4 distinct moments. */
  moments: CheckMoment[];
  /** Unix ms of the last change of `moments`: a moment before it asks nothing. */
  since: number;
  /** N, 5–480; absent = `CHECK_MISSED_MIN_DEFAULT`. */
  missed_min?: number;
}

/**
 * `procedure.check_when` as the readers take it: the moments in the editor's order (a kind this
 * build does not know is skipped), `since`, and N when it is a whole number of 5–480. Anything
 * else — not an object, no known moment, no usable `since` — is `null`: asked by hand only.
 */
export function checkWhenOf(value: unknown): CheckWhen | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.moments)) return null;
  const moments = CHECK_MOMENTS.filter((m) => (raw.moments as unknown[]).includes(m));
  if (moments.length === 0) return null;
  if (typeof raw.since !== "number" || !Number.isFinite(raw.since)) return null;
  const when: CheckWhen = { moments, since: raw.since };
  const n = raw.missed_min;
  if (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= CHECK_MISSED_MIN_MIN &&
    n <= CHECK_MISSED_MIN_MAX
  ) {
    when.missed_min = n;
  }
  return when;
}

/** N in minutes. */
export function checkMissedMin(when: Pick<CheckWhen, "missed_min">): number {
  return when.missed_min ?? CHECK_MISSED_MIN_DEFAULT;
}

/** A shift as the reader needs it: the start and end wall clock and the ISO weekdays it starts on. */
export interface CheckShift {
  starts: string;
  ends: string;
  days: readonly number[];
}

/** A stop of the machine itself: `ended_at` null while it lasts. Any `source`. */
export interface CheckStop {
  started_at: number;
  ended_at: number | null;
}

export interface CheckMomentsInput {
  /** The machine's check moments (`checkWhenOf(procedure.check_when)`). */
  when: CheckWhen;
  now: number;
  /** The machine's site zone. */
  zone: string;
  /** The live shifts of the machine's site. */
  shifts: readonly CheckShift[];
  /** The machine's live stops. */
  stops: readonly CheckStop[];
  /** `at` of every live washdown comment on the machine. */
  washdowns: readonly number[];
  /** `at` of every live check of the machine, by any procedure. */
  checks: readonly number[];
  /** The machine's status: a `retired` or `down` machine is never asked. */
  status?: string | null;
}

/** One moment: an instant with the kinds it carries, and the window of the check that answers it. */
export interface CheckMomentAt {
  /** The instant (unix ms). */
  at: number;
  /** Every kind that falls at this instant, in the editor's order, each once. */
  kinds: CheckMoment[];
  /** A live check made from here answers it. */
  from: number;
  /** A check made by here is on time; with none by here the moment is missed (`checkCounts`). */
  by: number;
}

const DAY_MS = 86_400_000;

function dateOf(ms: number, zone: string): string {
  const w = wallOf(ms, zone);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}`;
}

function addDays(date: string, n: number): string {
  const [y = 1970, mo = 1, d = 1] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  const pad = (v: number, width = 2) => String(v).padStart(width, "0");
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

interface Stretch {
  start: number;
  /** `Infinity` while the machine is still stopped. */
  end: number;
}

/**
 * The long stops (contracts §171.3): overlapping (and touching) stops are one, a stop of 15 minutes
 * or more — or one that is still going — counts, a shorter one is ignored entirely. Oldest first.
 */
export function longStops(stops: readonly CheckStop[]): Stretch[] {
  const sorted = stops
    .filter(
      (s) =>
        Number.isFinite(s.started_at) &&
        (s.ended_at === null || (Number.isFinite(s.ended_at) && s.ended_at >= s.started_at)),
    )
    .map((s) => ({ start: s.started_at, end: s.ended_at ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Stretch[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged.filter(
    (s) => s.end === Number.POSITIVE_INFINITY || s.end - s.start >= CHECK_STOP_MIN_MS,
  );
}

interface Candidate {
  t: number;
  kinds: Set<CheckMoment>;
  from: number;
  by: number;
}

/**
 * The moments of a machine in the 7 days up to now (contracts §171.3), oldest first, none before
 * `when.since`, none later than now. A moment inside a long stop — or one still unanswered, with its
 * window open, when a long stop starts — moves to the stop's end and is answered as `after_stop` is
 * (a check in the stop's last N minutes counts); while the stop lasts it is not a moment at all.
 * Moments at one instant are one, carrying every kind.
 */
export function checkMoments(input: CheckMomentsInput): CheckMomentAt[] {
  const { when, now } = input;
  if (input.status === "retired" || input.status === "down") return [];
  const asks = new Set<CheckMoment>(when.moments);
  const n = checkMissedMin(when) * 60_000;
  const floor = Math.max(when.since, now - CHECK_LOOKBACK_DAYS * DAY_MS);
  const stops = longStops(input.stops);
  const candidates: Candidate[] = [];
  const add = (t: number, kind: CheckMoment, from: number, by: number) => {
    if (!Number.isFinite(t) || t < floor || t > now) return;
    candidates.push({ t, kinds: new Set([kind]), from, by });
  };

  if (asks.has("shift_start") || asks.has("shift_end")) {
    const zone = pmZone(input.zone);
    const today = dateOf(now, zone);
    // A run that starts up to 8 days back may still be inside the look-back; one that starts
    // tomorrow cannot have an instant before now, but costs nothing to ask.
    for (let i = -(CHECK_LOOKBACK_DAYS + 1); i <= 1; i++) {
      const date = addDays(today, i);
      const weekday = isoWeekdayOf(date);
      for (const shift of input.shifts) {
        if (!isShiftTime(shift.starts) || !isShiftTime(shift.ends) || !isShiftDays(shift.days)) {
          continue;
        }
        if (!shift.days.includes(weekday)) continue;
        const span = shiftSpanOn(shift, date, zone);
        if (!span) continue;
        if (asks.has("shift_start")) add(span.start, "shift_start", span.start, span.start + n);
        if (asks.has("shift_end")) {
          const at = Math.max(span.end - n, span.start);
          add(at, "shift_end", at, span.end);
        }
      }
    }
  }
  if (asks.has("washdown_done")) {
    for (const at of input.washdowns) add(at, "washdown_done", at, at + n);
  }
  if (asks.has("after_stop")) {
    for (const stop of stops) {
      if (stop.end === Number.POSITIVE_INFINITY) continue;
      add(stop.end, "after_stop", Math.max(stop.start, stop.end - n), stop.end + n);
    }
  }

  const answered = (from: number, until: number) =>
    input.checks.some((c) => c >= from && c <= until);
  const kept: Candidate[] = [];
  for (const cand of candidates) {
    let alive = true;
    for (const stop of stops) {
      const inside = cand.t >= stop.start && cand.t < stop.end;
      const cut = cand.t < stop.start && stop.start < cand.by && !answered(cand.from, stop.start);
      if (!inside && !cut) continue;
      if (stop.end === Number.POSITIVE_INFINITY) {
        alive = false;
        break;
      }
      cand.t = stop.end;
      cand.from = Math.max(stop.start, stop.end - n);
      cand.by = stop.end + n;
    }
    if (alive && cand.t <= now) kept.push(cand);
  }

  const byInstant = new Map<number, Candidate>();
  for (const cand of kept) {
    const same = byInstant.get(cand.t);
    if (!same) {
      byInstant.set(cand.t, cand);
      continue;
    }
    for (const kind of cand.kinds) same.kinds.add(kind);
    same.from = Math.min(same.from, cand.from);
    same.by = Math.max(same.by, cand.by);
  }
  return [...byInstant.values()]
    .sort((a, b) => a.t - b.t)
    .map((c) => ({
      at: c.t,
      kinds: CHECK_MOMENTS.filter((m) => c.kinds.has(m)),
      from: c.from,
      by: c.by,
    }));
}

/** What is due now: the kinds oldest first, each once, and since when. */
export interface CheckDue {
  /** «Check due: after washdown, shift start» — the kinds of the moments due, oldest first. */
  kinds: CheckMoment[];
  /** The oldest due instant. */
  since: number;
  /** The moments due, oldest first. */
  moments: CheckMomentAt[];
}

/**
 * What is due at `now` (contracts §171.3): the moments whose instant has come and which no live
 * check at or after their `from` answered — a late check clears them too. `null` when nothing is.
 */
export function checkDueAt(
  moments: readonly CheckMomentAt[],
  checks: readonly number[],
  now: number,
): CheckDue | null {
  const due = moments
    .filter((m) => m.at <= now && !checks.some((c) => c >= m.from))
    .sort((a, b) => a.at - b.at);
  const first = due[0];
  if (!first) return null;
  const kinds: CheckMoment[] = [];
  for (const m of due) for (const k of m.kinds) if (!kinds.includes(k)) kinds.push(k);
  return { kinds, since: first.at, moments: due };
}

/** `checkMoments` then `checkDueAt` over the same checks: the one call the scan and the facts make. */
export function checkDue(input: CheckMomentsInput): CheckDue | null {
  return checkDueAt(checkMoments(input), input.checks, input.now);
}

/** The counts of a period (contracts §171.3, «Verdict of a moment»): every moment asked, and how it went. */
export interface CheckCounts {
  /** Every moment whose instant falls in the period. */
  asked: number;
  /** Answered: a live check between the moment's `from` and its `by`. */
  onTime: number;
  /** Its `by` has passed and no check was made between `from` and `by` (a later check clears the scan, not this). */
  missed: number;
}

/**
 * The verdicts of `moments` at `now` (contracts §171.3). **On time** = a check made from the moment's
 * `from` to its `by`; **missed** = `by` has passed with none (a check made after `by` cleared the
 * scan but the moment stays missed); otherwise it is *pending* — asked, still within its minutes, so
 * `asked − onTime − missed`. `within` picks the moments of a period by their instant (the site's
 * day, the digest's window); all of them count without it. One check answers every moment it falls
 * in, so two moments with one check between them are two asked, two on time. Pure.
 */
export function checkCounts(
  moments: readonly CheckMomentAt[],
  checks: readonly number[],
  now: number,
  within: (at: number) => boolean = () => true,
): CheckCounts {
  const counts: CheckCounts = { asked: 0, onTime: 0, missed: 0 };
  for (const m of moments) {
    if (m.at > now || !within(m.at)) continue;
    counts.asked += 1;
    if (checks.some((c) => c >= m.from && c <= m.by)) counts.onTime += 1;
    else if (m.by < now) counts.missed += 1;
  }
  return counts;
}

/** The sum of two periods' counts (a site's machines add up). */
export function addCheckCounts(a: CheckCounts, b: CheckCounts): CheckCounts {
  return { asked: a.asked + b.asked, onTime: a.onTime + b.onTime, missed: a.missed + b.missed };
}
