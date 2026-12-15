// PM that caught nothing (contracts §157; plan F.7): which preventive schedules ran again and again
// and found nothing, and which machines kept breaking down although their PM ran on time. One pure
// function over the PM runs as the replica gives them (a work order with `source_pm_id`, with the
// three facts the reader counts for it) and the machine's stops as the reliability figures read them
// (`ReliabilityStop`, §55, already moved to their machines by `byMachine`), the same on the device
// and wherever else the figure is needed. The number of breakdowns is Reliability's own
// (`assetSums`); nothing here defines a failure of its own.
//
// «Found nothing» is read conservatively: whatever is doubtful counts as a finding, so a schedule is
// called quiet only when nothing at all points the other way (§157.1).

import {
  assetSums,
  cutPeriod,
  type ReliabilityPeriod,
  type ReliabilityStop,
} from "./reliability.ts";

/** A schedule needs at least this many finished runs in the period before it can be called quiet. */
export const PM_QUIET_MIN_RUNS = 3;
/** A machine needs at least this many breakdowns in the period to be listed. */
export const PM_BREAKDOWNS_MIN = 2;

/** One run of a PM schedule: its work order and what the reader found on it. */
export interface PmRun {
  id: string;
  schedule_id: string;
  /** The run's asset moved to its machine (`machineOf`); null = the run has no asset. */
  machine_id: string | null;
  due_at: number | null;
  /** When it reached Done; null while it is open, in progress or on hold (or removed). */
  done_at: number | null;
  /** Live checklist answers that failed: `pass = false`, or a reading outside its item's limits. */
  failed_items: number;
  /** Live work orders made from it: follow-ups, correctives (also the server's), children, linked correctives. */
  made_orders: number;
  /** Parts it issued (net) or reserved. */
  parts: number;
}

/** Whether the run found something: a failed item, a work order made from it, or a part. */
export function runFound(run: Pick<PmRun, "failed_items" | "made_orders" | "parts">): boolean {
  return run.failed_items > 0 || run.made_orders > 0 || run.parts > 0;
}

/** A schedule all of whose runs in the period found nothing. */
export interface QuietSchedule {
  schedule_id: string;
  /** The machine of its latest finished run in the period; null = that run has no asset. */
  machine_id: string | null;
  /** Its runs finished in the period (at least `PM_QUIET_MIN_RUNS`). */
  runs: number;
  /** The machine's breakdowns in the period (information; 0 without a machine). */
  breakdowns: number;
}

/** A machine that broke down at least twice although its PM ran on schedule. */
export interface BreakingMachine {
  machine_id: string;
  /** Its PM runs finished in the period. */
  runs: number;
  breakdowns: number;
}

export interface PmCaughtNothing {
  /** By machine, then schedule id. */
  schedules: QuietSchedule[];
  /** By machine id. */
  machines: BreakingMachine[];
  /** PM runs finished in the period: what the block is based on. */
  finished: number;
  /** Schedules whose finished runs all found nothing but number fewer than `PM_QUIET_MIN_RUNS`. */
  unjudged: number;
}

export interface PmCaughtNothingInput {
  /** Every PM run of the scope, finished or not (an open one can make a machine's PM late). */
  runs: readonly PmRun[];
  /** The scope's stops, already moved to their machines (`byMachine`). */
  stops: readonly ReliabilityStop[];
  /** `[from, to)`, cut at `now` here. */
  period: ReliabilityPeriod;
  now: number;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Byte order: the same answer on every device, whatever its locale. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The quiet schedules and the machines that broke down despite their PM (contracts §157.2–157.3).
 * A run is **finished in the period** when its Done time lies in `[from, min(to, now))`.
 * - A schedule is quiet with at least `PM_QUIET_MIN_RUNS` such runs, none of which found anything;
 *   with fewer (and none found anything) it is counted in `unjudged`.
 * - A machine is listed with at least `PM_BREAKDOWNS_MIN` breakdowns (`assetSums` failures) and its PM
 *   on schedule: at least one run finished in the period, none finished after its due time, and none
 *   still unfinished at the end of the period with a due time before it.
 */
export function pmCaughtNothing(input: PmCaughtNothingInput): PmCaughtNothing {
  const p = cutPeriod(input.period, input.now);
  const finishedIn = (r: PmRun): r is PmRun & { done_at: number } =>
    r.done_at !== null && Number.isFinite(r.done_at) && r.done_at >= p.from && r.done_at < p.to;

  const bySchedule = new Map<string, Array<PmRun & { done_at: number }>>();
  const byMachineRuns = new Map<string, PmRun[]>();
  let finished = 0;
  for (const r of input.runs) {
    if (r.machine_id !== null) push(byMachineRuns, r.machine_id, r);
    if (!finishedIn(r)) continue;
    finished += 1;
    push(bySchedule, r.schedule_id, r);
  }

  const breakdowns = new Map<string, number>();
  const breakdownsOf = (machine: string): number => {
    let n = breakdowns.get(machine);
    if (n === undefined) {
      n = assetSums(input.stops, machine, input.period, input.now).failures;
      breakdowns.set(machine, n);
    }
    return n;
  };

  const schedules: QuietSchedule[] = [];
  let unjudged = 0;
  for (const [scheduleId, list] of bySchedule) {
    if (list.some(runFound)) continue;
    if (list.length < PM_QUIET_MIN_RUNS) {
      unjudged += 1;
      continue;
    }
    // The latest finished run says where the schedule is now (a schedule moved to another asset).
    let latest = list[0] as PmRun & { done_at: number };
    for (const r of list) {
      if (r.done_at > latest.done_at || (r.done_at === latest.done_at && r.id > latest.id))
        latest = r;
    }
    schedules.push({
      schedule_id: scheduleId,
      machine_id: latest.machine_id,
      runs: list.length,
      breakdowns: latest.machine_id === null ? 0 : breakdownsOf(latest.machine_id),
    });
  }
  schedules.sort(
    (a, b) =>
      byText(a.machine_id ?? "", b.machine_id ?? "") || byText(a.schedule_id, b.schedule_id),
  );

  const machines: BreakingMachine[] = [];
  for (const [machineId, list] of byMachineRuns) {
    const count = breakdownsOf(machineId);
    if (count < PM_BREAKDOWNS_MIN) continue;
    const done = list.filter(finishedIn);
    if (done.length === 0) continue;
    if (done.some((r) => r.due_at !== null && r.done_at > r.due_at)) continue;
    const overdue = list.some(
      (r) => (r.done_at === null || r.done_at >= p.to) && r.due_at !== null && r.due_at < p.to,
    );
    if (overdue) continue;
    machines.push({ machine_id: machineId, runs: done.length, breakdowns: count });
  }
  machines.sort((a, b) => byText(a.machine_id, b.machine_id));

  return { schedules, machines, finished, unjudged };
}
