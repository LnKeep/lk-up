// The work order timer and the estimate (contracts §64, decisions 7–8), pure: the key of a
// person's timer on a work order, how a run turns into labour entries — the elapsed time rounded
// up to whole minutes (at least one), split by the days of the site's zone it touched, no entry
// longer than a labour entry may be — the 12-hour rule, and the estimate the work order form
// suggests from the schedule's last done work orders. Shared by the web app and the tests.

import { addToDate, instantOf, pmZone, wallOf } from "./pm.ts";
import { LABOR_MINUTES_MAX } from "./tables/labor.ts";

const MINUTE_MS = 60_000;

/** A run longer than this asks to confirm or correct the minutes before they are written. */
export const TIMER_LONG_RUN_MS = 12 * 60 * MINUTE_MS;

/** How far in the future (of the op's own clock) a timer's start may lie: a slow phone clock. */
export const TIMER_FUTURE_MAX_MS = 5 * MINUTE_MS;

/** How many done work orders of the same schedule the suggestion averages. */
export const ESTIMATE_SUGGESTION_RUNS = 5;

/**
 * The key a timer's id is derived from (`derivedUlid(timerIdTime(workOrderId), key)`): one row
 * per work order and person, the same on every device.
 */
export function timerKey(workOrderId: string, personId: string): string {
  return `timer|${workOrderId}|${personId}`;
}

/** Whole minutes of a run, rounded up, at least one (a run of 10 seconds is a minute). */
export function runMinutes(startedAt: number, stoppedAt: number): number {
  const ms = Math.max(0, stoppedAt - startedAt);
  return Math.max(1, Math.ceil(ms / MINUTE_MS));
}

/** Whether a run is long enough to be checked by a person before it is written. */
export function isLongRun(startedAt: number, stoppedAt: number): boolean {
  return stoppedAt - startedAt > TIMER_LONG_RUN_MS;
}

/** The start of the calendar day of `ms` in the zone (what `labor_entry.worked_on` holds). */
export function dayStartOf(ms: number, timeZone: string): number {
  const zone = pmZone(timeZone);
  const w = wallOf(ms, zone);
  return instantOf({ y: w.y, mo: w.mo, d: w.d, h: 0, mi: 0, s: 0, ms: 0 }, zone);
}

/** The start of the next calendar day after the day of `ms` in the zone. */
function nextDayStart(ms: number, timeZone: string): number {
  const zone = pmZone(timeZone);
  const w = wallOf(ms, zone);
  const next = addToDate(w, 1, "day");
  return instantOf({ ...next, h: 0, mi: 0, s: 0, ms: 0 }, zone);
}

/** One labour entry of a run: the day (its start in the site's zone) and the minutes. */
export interface RunDay {
  worked_on: number;
  minutes: number;
}

/**
 * The labour entries of a run from `startedAt` to `stoppedAt` in the site's zone: one per day the
 * run touched (a run over midnight makes two), minutes allotted by the cumulative rounding up so
 * they sum to `runMinutes` exactly; a day that gets no whole minute of its own is left out, and a
 * day longer than a labour entry may be (a 25-hour day when the clocks go back) is written as two
 * entries of the same day.
 */
export function splitRun(startedAt: number, stoppedAt: number, timeZone: string): RunDay[] {
  const end = Math.max(startedAt, stoppedAt);
  const days: RunDay[] = [];
  let from = startedAt;
  let counted = 0;
  while (from < end) {
    const day = dayStartOf(from, timeZone);
    const next = nextDayStart(from, timeZone);
    const to = Math.min(end, next > from ? next : end);
    const upTo = Math.ceil((to - startedAt) / MINUTE_MS);
    const minutes = upTo - counted;
    counted = upTo;
    if (minutes > 0) days.push({ worked_on: day, minutes });
    from = to;
  }
  if (days.length === 0) days.push({ worked_on: dayStartOf(startedAt, timeZone), minutes: 1 });
  const out: RunDay[] = [];
  for (const d of days) {
    let left = d.minutes;
    while (left > LABOR_MINUTES_MAX) {
      out.push({ worked_on: d.worked_on, minutes: LABOR_MINUTES_MAX });
      left -= LABOR_MINUTES_MAX;
    }
    out.push({ worked_on: d.worked_on, minutes: left });
  }
  return out;
}

/** A done work order of the schedule, for the suggestion: when it was done and its minutes. */
export interface EstimateSample {
  closed_at: number;
  /** Σ minutes of its live labour entries; 0 = none (left out). */
  minutes: number;
}

/**
 * «Last 5 took 1:20 on average» (contracts §64.4): the average logged minutes of the schedule's
 * last `ESTIMATE_SUGGESTION_RUNS` done work orders that have labour, newest first, rounded to a
 * whole minute; null when none has any.
 */
export function estimateSuggestion(
  samples: readonly EstimateSample[],
): { minutes: number; runs: number } | null {
  const withTime = samples
    .filter((s) => Number.isFinite(s.minutes) && s.minutes > 0)
    .sort((a, b) => b.closed_at - a.closed_at)
    .slice(0, ESTIMATE_SUGGESTION_RUNS);
  if (withTime.length === 0) return null;
  const sum = withTime.reduce((acc, s) => acc + s.minutes, 0);
  return { minutes: Math.max(1, Math.round(sum / withTime.length)), runs: withTime.length };
}

// ----- contracts §74.3: the estimate from similar work orders -----

/** A tier needs at least this many done work orders with labour… */
export const SIMILAR_MIN_SAMPLES = 3;
/** …and averages at most this many, newest first. */
export const SIMILAR_MAX_SAMPLES = 10;

/**
 * What makes a done work order «similar» (contracts §74.3), tried in this order: the same PM
 * schedule; the same procedure and asset; the same procedure; the same asset and type; the same
 * asset category and type.
 */
export const SIMILAR_TIERS = [
  "schedule",
  "procedure_asset",
  "procedure",
  "asset_type",
  "category_type",
] as const;
export type SimilarTier = (typeof SIMILAR_TIERS)[number];

/** The work order the estimate is for: what the tiers compare (null = not known / none). */
export interface SimilarTarget {
  /** Its own id, left out of the samples (an existing work order); null for a new one. */
  id?: string | null;
  source_pm_id: string | null;
  procedure_id: string | null;
  asset_id: string | null;
  /** The category of its asset. */
  asset_category_id: string | null;
  type: string | null;
}

/** A done or closed work order with the minutes of its live labour. */
export interface SimilarCandidate extends EstimateSample {
  id: string;
  source_pm_id: string | null;
  procedure_id: string | null;
  asset_id: string | null;
  asset_category_id: string | null;
  type: string | null;
}

/** Equal and known: two unknowns are never «the same». */
function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === "string" && a !== "" && a === b;
}

/** Whether `c` is similar to `target` by `tier`. */
export function similarBy(tier: SimilarTier, target: SimilarTarget, c: SimilarCandidate): boolean {
  switch (tier) {
    case "schedule":
      return same(target.source_pm_id, c.source_pm_id);
    case "procedure_asset":
      return same(target.procedure_id, c.procedure_id) && same(target.asset_id, c.asset_id);
    case "procedure":
      return same(target.procedure_id, c.procedure_id);
    case "asset_type":
      return same(target.asset_id, c.asset_id) && same(target.type, c.type);
    case "category_type":
      return same(target.asset_category_id, c.asset_category_id) && same(target.type, c.type);
  }
}

/**
 * The samples of the first tier with at least `SIMILAR_MIN_SAMPLES` done work orders that have
 * labour (the candidates are done or closed already; minutes ≤ 0 and the target itself are left
 * out), newest first by `closed_at`, at most `SIMILAR_MAX_SAMPLES`; null when no tier has enough.
 */
export function similarSamples(
  target: SimilarTarget,
  candidates: readonly SimilarCandidate[],
): { tier: SimilarTier; samples: SimilarCandidate[] } | null {
  const withTime = candidates
    .filter(
      (c) =>
        Number.isFinite(c.minutes) && c.minutes > 0 && (target.id == null || c.id !== target.id),
    )
    .sort((a, b) => b.closed_at - a.closed_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const tier of SIMILAR_TIERS) {
    const matching = withTime.filter((c) => similarBy(tier, target, c));
    if (matching.length >= SIMILAR_MIN_SAMPLES) {
      return { tier, samples: matching.slice(0, SIMILAR_MAX_SAMPLES) };
    }
  }
  return null;
}

/**
 * «Typical: 1:20 — average of 7 similar (same procedure)» (contracts §74.3): the average minutes
 * of `similarSamples`, rounded to a whole minute (at least one), with how many and the tier.
 */
export function similarEstimate(
  target: SimilarTarget,
  candidates: readonly SimilarCandidate[],
): { minutes: number; runs: number; tier: SimilarTier } | null {
  const found = similarSamples(target, candidates);
  if (!found) return null;
  const sum = found.samples.reduce((acc, s) => acc + s.minutes, 0);
  return {
    minutes: Math.max(1, Math.round(sum / found.samples.length)),
    runs: found.samples.length,
    tier: found.tier,
  };
}
