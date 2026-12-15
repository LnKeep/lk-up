// The work order timer and the estimate in the app (contracts §64), as pure functions over the
// replica: the running timers of a work order and of a person, who may run or stop which timer
// (the matrix repeated in the UI), the elapsed time as `h:mm`, the writes of a status change
// (Start starts the actor's timer; Hold and Done stop it and log its time — one `writeMany` with
// the status), the days of a long run for the check form, the estimate text («Estimate 1:30 ·
// Logged 2:15») and the suggestion from the schedule's last done work orders; contracts §74.3:
// the candidates of «Typical: 1:20 — average of 7 similar (same procedure)».

import {
  type Actor,
  canWrite,
  ESTIMATE_MIN_MAX,
  type EstimateSample,
  estimateSuggestion,
  formatDuration,
  isLongRun,
  LABOR_MINUTES_MAX,
  type ReadContext,
  type Row,
  type RunDay,
  type SimilarCandidate,
  similarEstimate,
  splitRun,
  type WoStatus,
} from "@lkup/schema";
import {
  type EditableState,
  type EntityState,
  type LocalWrite,
  type TimerRow,
  timerStopWrites,
  timersIn,
} from "@lkup/sync";
import { mayLogTime } from "./labor.ts";

/** The running timers among the states, oldest start first. */
export function runningTimers(rows: Iterable<EntityState>): TimerRow[] {
  return timersIn(rows)
    .filter((t) => t.started_at !== null)
    .sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0) || a.id.localeCompare(b.id));
}

/** The person's running timer, wherever it runs (one per person), or null. */
export function runningTimerOf(
  rows: Iterable<EntityState>,
  personId: string | null,
): TimerRow | null {
  if (!personId) return null;
  return runningTimers(rows).find((t) => t.person_id === personId) ?? null;
}

/** The person's timer row on a work order (running or not), or null. */
export function timerOn(
  rows: Iterable<EntityState>,
  workOrderId: string,
  personId: string | null,
): TimerRow | null {
  if (!personId) return null;
  return (
    timersIn(rows).find((t) => t.work_order_id === workOrderId && t.person_id === personId) ?? null
  );
}

/** Whole minutes elapsed since the start (never negative), for the ticking display. */
export function elapsedMinutes(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / 60_000));
}

/** `0:42`, `12:05`: the running timer's text (hours are not capped at a day). */
export function elapsedText(startedAt: number, now: number): string {
  return formatDuration(elapsedMinutes(startedAt, now));
}

function parentCtx(wo: EditableState): ReadContext {
  const row: Row = { id: wo.entity_id, ...wo.fields };
  return {
    parent: (entity, id) => (entity === "work_order" && id === wo.entity_id ? row : undefined),
  };
}

function timerRowFor(wo: EditableState, personId: string): Row {
  return {
    site_id: wo.fields.site_id,
    work_order_id: wo.entity_id,
    person_id: personId,
    started_at: null,
  };
}

/**
 * Whether the actor runs a timer of their own on the work order (contracts §64): they may log their
 * own time on it (`mayLogTime`, technician and up — the section is not for operators) and the
 * matrix lets them write their timer.
 */
export function mayRunTimer(actor: Actor | null, wo: EditableState): boolean {
  if (!actor || !mayLogTime(actor, wo, actor.person_id)) return false;
  const row = timerRowFor(wo, actor.person_id);
  return canWrite(actor, "work_timer", "create", row, undefined, parentCtx(wo)).ok;
}

/** Whether the actor may stop this timer: their own, or anyone's for managers and up. */
export function mayStopTimer(actor: Actor | null, wo: EditableState, timer: TimerRow): boolean {
  if (!actor) return false;
  const row: Row = {
    ...timerRowFor(wo, timer.person_id),
    id: timer.id,
    started_at: timer.started_at,
  };
  return canWrite(actor, "work_timer", "update", row, { started_at: null }, parentCtx(wo)).ok;
}

/** What a status change does to the actor's timer on the work order. */
export interface StatusTimerArgs {
  to: WoStatus;
  actor: Actor | null;
  wo: EditableState;
  /** The actor's timer row on this work order, if any. */
  mine: TimerRow | null;
  /** The actor's running timer anywhere, if any. */
  running: TimerRow | null;
  /** The id of the actor's timer on this work order (derived from the pair). */
  id: string;
  now: number;
  timeZone: string;
  rateAt: number | null;
}

/**
 * The timer writes that ride with a status change (contracts §64.2, as landed): Start does not
 * start a timer — a person starts one with Start timer (the integrator, 30.09: an automatic run
 * next to time logged by hand counted the same work twice); Hold and Done stop the actor's
 * running timer on this work order and log its time — unless the run is over 12 hours, which is
 * left running for the person to check (the timer row asks). Nothing else moves a timer.
 */
export function statusTimerWrites(args: StatusTimerArgs): LocalWrite[] {
  const { to, actor, mine, now } = args;
  if (!actor) return [];
  if (to === "on_hold" || to === "done") {
    if (mine?.started_at == null || isLongRun(mine.started_at, now)) return [];
    return timerStopWrites({
      timer: mine,
      stoppedAt: now,
      timeZone: args.timeZone,
      rateAt: args.rateAt,
    });
  }
  return [];
}

/** One day of a long run in the check form: as computed, then as the person corrects it. */
export interface LongRunDay extends RunDay {
  /** Its place in the run (a 25-hour day is two entries of one day): the row's key. */
  seq: number;
  /** Whole hours and minutes as typed (the phone's number pad has no colon). */
  hours: string;
  mins: string;
}

/** The days of a run for the check form, pre-filled with the computed minutes. */
export function longRunDays(startedAt: number, now: number, timeZone: string): LongRunDay[] {
  return splitRun(startedAt, now, timeZone).map((d, seq) => ({
    ...d,
    seq,
    hours: String(Math.floor(d.minutes / 60)),
    mins: String(d.minutes % 60),
  }));
}

export type LongRunProblem = "day_invalid" | "nothing";

const WHOLE = /^\d{1,4}$/;

/**
 * The corrected days as minutes: each day 0–1440 (0 = nothing that day), at least a minute in
 * all; the problem otherwise.
 */
export function checkLongRun(
  days: readonly LongRunDay[],
): { days: RunDay[] } | { problem: LongRunProblem; index?: number } {
  const out: RunDay[] = [];
  let total = 0;
  for (const [index, d] of days.entries()) {
    const h = d.hours.trim() === "" ? 0 : WHOLE.test(d.hours.trim()) ? Number(d.hours) : null;
    const m = d.mins.trim() === "" ? 0 : WHOLE.test(d.mins.trim()) ? Number(d.mins) : null;
    if (h === null || m === null || m > 59) return { problem: "day_invalid", index };
    const minutes = h * 60 + m;
    if (minutes > LABOR_MINUTES_MAX) return { problem: "day_invalid", index };
    total += minutes;
    if (minutes > 0) out.push({ worked_on: d.worked_on, minutes });
  }
  if (total < 1) return { problem: "nothing" };
  return { days: out };
}

// ----- the estimate (contracts §64.4) -----

const EST_MINUTES = /^(\d{1,5})$/;
const EST_H_MM = /^(\d{1,3}):([0-5]\d)$/;

/**
 * An estimate as typed: whole minutes (`45`) or `h:mm` (`1:30`), spaces around ignored, 1–10080
 * minutes (a week). Null when empty; undefined when it is not one.
 */
export function parseEstimate(text: string): number | null | undefined {
  const s = text.trim();
  if (s === "") return null;
  let minutes: number | null = null;
  const m = EST_MINUTES.exec(s);
  if (m) minutes = Number(m[1]);
  else {
    const h = EST_H_MM.exec(s);
    if (h) minutes = Number(h[1]) * 60 + Number(h[2]);
  }
  if (minutes === null || minutes < 1 || minutes > ESTIMATE_MIN_MAX) return undefined;
  return minutes;
}

/** An estimate as the form shows it: `1:30`, or empty for none. */
export function estimateText(minutes: number | null): string {
  return minutes === null ? "" : formatDuration(minutes);
}

/** `estimate_min` of a record, or null. */
export function estimateOf(fields: Readonly<Record<string, unknown>>): number | null {
  const v = fields.estimate_min;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * The samples for the suggestion: the done or closed work orders of the schedule (newest first by
 * when they were closed) with the minutes of their live labour entries.
 */
export function estimateSamples(
  workOrders: readonly EditableState[],
  scheduleId: string,
  minutesByWo: ReadonlyMap<string, number>,
): EstimateSample[] {
  const out: EstimateSample[] = [];
  for (const wo of workOrders) {
    const f = wo.fields;
    if (f.source_pm_id !== scheduleId || f.deleted_at != null) continue;
    if (f.status !== "done" && f.status !== "closed") continue;
    const closedAt = typeof f.closed_at === "number" ? f.closed_at : Number(f.updated_at ?? 0);
    out.push({ closed_at: closedAt, minutes: minutesByWo.get(wo.entity_id) ?? 0 });
  }
  return out;
}

/** Live labour minutes per work order (retracted entries and their tombstones left out). */
export function laborMinutesByWo(rows: Iterable<EntityState>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.cls !== "row" || r.retracted_by !== null || r.fields.retracts) continue;
    const wo = r.fields.work_order_id;
    const minutes = r.fields.minutes;
    if (typeof wo !== "string" || typeof minutes !== "number") continue;
    out.set(wo, (out.get(wo) ?? 0) + minutes);
  }
  return out;
}

/** A string field, or null. */
function textOf(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * Contracts §74.3: every done or closed live work order with the minutes of its live labour and
 * what the tiers compare — its schedule, procedure, asset, type and its asset's category
 * (`categoryOfAsset`); newest first by when it was closed.
 */
export function similarCandidates(
  workOrders: readonly EditableState[],
  minutesByWo: ReadonlyMap<string, number>,
  categoryOfAsset: (assetId: string) => string | null,
): SimilarCandidate[] {
  const out: SimilarCandidate[] = [];
  for (const wo of workOrders) {
    const f = wo.fields;
    if (f.deleted_at != null) continue;
    if (f.status !== "done" && f.status !== "closed") continue;
    const assetId = textOf(f, "asset_id");
    out.push({
      id: wo.entity_id,
      closed_at: typeof f.closed_at === "number" ? f.closed_at : Number(f.updated_at ?? 0),
      minutes: minutesByWo.get(wo.entity_id) ?? 0,
      source_pm_id: textOf(f, "source_pm_id"),
      procedure_id: textOf(f, "procedure_id"),
      asset_id: assetId,
      asset_category_id: assetId ? categoryOfAsset(assetId) : null,
      type: textOf(f, "type"),
    });
  }
  return out.sort((a, b) => b.closed_at - a.closed_at);
}

export { estimateSuggestion, similarEstimate };
