// The work order timer (contracts §64, decision 7; plan 6.1 П1): a person's `work_timer` row on a
// work order (one per pair, its id derived from the pair) holds `started_at` while it runs.
//
// **Start** writes the row (a create the first time, else an update) with `started_at` = now.
// **Stop** writes the run's labour entries — the elapsed time rounded up to whole minutes, one
// entry per day of the site's zone the run touched (`splitRun`) — and then clears `started_at`,
// all in one `writeMany`. Every op of a stop carries the op metadata key `_run` = the `started_at`
// it ends (a `_`-prefixed key: signed with the op, stripped before the schema, the matrix and the
// merge). On the authority it makes the stop conditional: each labour entry and the timer update
// are refused `timer_not_running` unless that very run is still running — so two devices that stop
// the same run (the person's phone offline and a manager on the desktop) never log its time twice;
// the client drops that refusal silently (`quietTimerRefusal`), as it does a create of a timer row
// another device of the same person created first (`already_exists`).
//
// The authority also keeps **one running timer per person** (`timer_running`), **one row per work
// order and person** (`timer_duplicate`) and a start no more than `TIMER_FUTURE_MAX_MS` after the
// op's own clock (`timer_in_future`; the op's clock is itself held to the server's by the HLC
// drift check, and judging by it keeps a replay deterministic).

import { type RunDay, splitRun, TIMER_FUTURE_MAX_MS, timerKey } from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { derivedUlid } from "../derived.ts";
import { parseHlc } from "../hlc.ts";
import { entityFields, type Op, type Payload } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";
import { ulidTime } from "../ulid.ts";

/** The op metadata key of a stop: the `started_at` of the run it ends. */
export const TIMER_RUN_KEY = "_run";

export const TIMER_RUNNING = "timer_running";
export const TIMER_DUPLICATE = "timer_duplicate";
export const TIMER_IN_FUTURE = "timer_in_future";
export const TIMER_NOT_RUNNING = "timer_not_running";

/** The id of a person's timer on a work order: the same on every device, from the pair. */
export function timerId(workOrderId: string, personId: string): Promise<string> {
  return derivedUlid(ulidTime(workOrderId), timerKey(workOrderId, personId));
}

/** A timer as the writers need it. */
export interface TimerRow {
  id: string;
  site_id: string;
  work_order_id: string;
  person_id: string;
  /** Null while stopped. */
  started_at: number | null;
}

/** A live `work_timer` state as a `TimerRow`, or null. */
export function timerOf(state: EntityState | undefined): TimerRow | null {
  if (state?.cls !== "editable" || state.fields.deleted_at != null) return null;
  const f = state.fields;
  if (
    typeof f.site_id !== "string" ||
    typeof f.work_order_id !== "string" ||
    typeof f.person_id !== "string"
  )
    return null;
  return {
    id: state.entity_id,
    site_id: f.site_id,
    work_order_id: f.work_order_id,
    person_id: f.person_id,
    started_at: typeof f.started_at === "number" ? f.started_at : null,
  };
}

/** Every live timer in a scan of `work_timer`. */
export function timersIn(rows: Iterable<EntityState>): TimerRow[] {
  const out: TimerRow[] = [];
  for (const s of rows) {
    const t = timerOf(s);
    if (t) out.push(t);
  }
  return out;
}

/** The start: a create of the pair's row the first time (`existing` null), else an update. */
export function timerStartWrites(args: {
  id: string;
  existing: TimerRow | null;
  siteId: string;
  workOrderId: string;
  personId: string;
  now: number;
}): LocalWrite[] {
  if (args.existing) {
    return [
      {
        entity: "work_timer",
        entity_id: args.id,
        kind: "update",
        payload: { started_at: args.now },
      },
    ];
  }
  return [
    {
      entity: "work_timer",
      entity_id: args.id,
      kind: "create",
      payload: {
        site_id: args.siteId,
        work_order_id: args.workOrderId,
        person_id: args.personId,
        started_at: args.now,
      },
    },
  ];
}

/**
 * The stop of a running timer: its labour entries (`days`, by default the run split by the site's
 * days up to `stoppedAt`; a day of 0 minutes is skipped), then `started_at: null` — each marked
 * with the run it ends. `rateAt` is the person's hourly rate in the replica now (null when none).
 * An entry carries `note` when one is given. Nothing for a timer that is not running.
 */
export function timerStopWrites(args: {
  timer: TimerRow;
  stoppedAt: number;
  timeZone: string;
  rateAt: number | null;
  days?: readonly RunDay[];
  note?: string | null;
}): LocalWrite[] {
  const { timer } = args;
  if (timer.started_at === null) return [];
  const run = timer.started_at;
  const days = args.days ?? splitRun(run, args.stoppedAt, args.timeZone);
  const writes: LocalWrite[] = [];
  for (const day of days) {
    if (!(day.minutes > 0)) continue;
    const payload: Payload = {
      site_id: timer.site_id,
      work_order_id: timer.work_order_id,
      person_id: timer.person_id,
      minutes: day.minutes,
      rate_at: args.rateAt,
      worked_on: day.worked_on,
      [TIMER_RUN_KEY]: run,
    };
    if (args.note) payload.note = args.note;
    writes.push({ entity: "labor_entry", kind: "append", payload });
  }
  writes.push({
    entity: "work_timer",
    entity_id: timer.id,
    kind: "update",
    payload: { started_at: null, [TIMER_RUN_KEY]: run },
  });
  return writes;
}

// ----- the authority -----

function runOf(op: Op): number | undefined {
  const run = op.payload[TIMER_RUN_KEY];
  return typeof run === "number" ? run : undefined;
}

function liveTimers(scan: StateScan): TimerRow[] {
  return timersIn(scan("work_timer"));
}

/**
 * A `work_timer` create or update: one row per work order and person (`timer_duplicate`), a start
 * not after the op's clock + 5 minutes (`timer_in_future`), at most one running timer per person
 * (`timer_running`), and a marked stop only of the run it names (`timer_not_running`).
 */
export const workTimerInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const before = timerOf(current);
  const personId = typeof fields.person_id === "string" ? fields.person_id : before?.person_id;
  const workOrderId =
    typeof fields.work_order_id === "string" ? fields.work_order_id : before?.work_order_id;
  const run = runOf(op);
  if (run !== undefined && op.kind === "update" && before?.started_at !== run)
    return TIMER_NOT_RUNNING;
  if (op.kind === "create") {
    const twin = liveTimers(scan).find(
      (t) => t.id !== op.entity_id && t.work_order_id === workOrderId && t.person_id === personId,
    );
    if (twin) return TIMER_DUPLICATE;
  }
  const start = fields.started_at;
  if (typeof start !== "number") return null;
  let clock: number;
  try {
    clock = parseHlc(op.hlc).physical;
  } catch {
    return null; // the authority's own HLC check has answered already
  }
  if (start > clock + TIMER_FUTURE_MAX_MS) return TIMER_IN_FUTURE;
  const running = liveTimers(scan).find(
    (t) => t.id !== op.entity_id && t.person_id === personId && t.started_at !== null,
  );
  return running ? TIMER_RUNNING : null;
};

/**
 * A labour entry written by a stop (marked `_run`) goes in only while that run of the person's
 * timer on the work order is still running (`timer_not_running`); an unmarked entry is free.
 */
export const laborRunInvariant: Invariant = ({ op, scan }) => {
  if (op.kind !== "append") return null;
  const run = runOf(op);
  if (run === undefined) return null;
  const f = op.payload;
  const timer = liveTimers(scan).find(
    (t) => t.work_order_id === f.work_order_id && t.person_id === f.person_id,
  );
  return timer?.started_at === run ? null : TIMER_NOT_RUNNING;
};

/**
 * A refusal the client drops without asking: a stop's op refused because that run was already
 * stopped elsewhere (or never got in: the update of a row whose create was refused), and a timer row's create refused because another device of the same person
 * created the pair's row first (its derived id).
 */
export function quietTimerRefusal(op: Op, reason: string): boolean {
  // A stop of a run whose start never got in (refused `timer_running`) finds no row: `not_found`.
  if (reason === TIMER_NOT_RUNNING || reason === "not_found") {
    if (runOf(op) !== undefined) return true;
    // A later start of a timer whose row never got in (its create was refused `timer_running`
    // and that refusal is the one card the person sees): the update finds no row (the
    // integrator, 01.10 — a counterexample of the timer property with two devices of one person).
    return (
      reason === "not_found" &&
      op.entity === "work_timer" &&
      op.kind === "update" &&
      typeof op.payload.started_at === "number"
    );
  }
  return op.entity === "work_timer" && op.kind === "create" && reason === "already_exists";
}
