// «Same as last time» (contracts §154; plan F.4): when a work order or a request is made on a
// machine, was the same thing fixed lately? And how often does a problem come back? Pure functions
// over the work orders as the reliability figures read them (`ReliabilityWorkOrder`, §55), already
// moved to their machine by `byMachine`, the same on the device (its replica, offline too) and
// wherever else a figure of repeats is needed. The form, the machine card and Reliability all ask
// these two functions — the definition of a repeat lives here and nowhere else.
//
// An occurrence is a fix that happened: a live work order of an asset that is done or closed, has
// the time it was closed, and is corrective or carries a problem code. Its time is `closed_at`.
// Contracts §169.4 adds the same kind of rule for remarks: three on one machine within 14 days.

import {
  cutPeriod,
  machineOf,
  type ReliabilityAsset,
  type ReliabilityPeriod,
  type ReliabilityWorkOrder,
} from "./reliability.ts";

const DAY_MS = 86_400_000;

/** The same machine and the same problem code within this many days is a repeat. */
export const REPEAT_CODE_DAYS = 90;
/** With no code to compare, the same machine within this many days is worth a notice. */
export const REPEAT_MACHINE_DAYS = 30;

/** What the form shows: the earlier work order, how it matched and how long ago it was fixed. */
export interface RepeatMatch {
  work_order_id: string;
  /** `same_code`: the machine and the problem code; `same_machine`: the machine only. */
  kind: "same_code" | "same_machine";
  /** When it was closed (unix ms). */
  at: number;
  /** Whole 24 h periods between `at` and now; 0 = today. */
  days: number;
}

export interface RepeatQuery {
  /** The machine the new work order or request is on. */
  machine_id: string;
  /** The new work order's problem code, or null when it has none yet (both create forms). */
  problem_code_id: string | null;
  now: number;
}

interface Occurrence {
  id: string;
  machine_id: string;
  problem_code_id: string | null;
  at: number;
}

/** The fix a work order stands for, or null when it is not one (not done, removed, no time). */
function occurrenceOf(w: ReliabilityWorkOrder): Occurrence | null {
  if (w.deleted || w.asset_id === null) return null;
  if (w.status !== "done" && w.status !== "closed") return null;
  if (w.closed_at === null || !Number.isFinite(w.closed_at)) return null;
  if (w.type !== "corrective" && w.problem_code_id === null) return null;
  return { id: w.id, machine_id: w.asset_id, problem_code_id: w.problem_code_id, at: w.closed_at };
}

/** Later first; the same time goes to the greater id (the later created). */
function newerFirst(a: Occurrence, b: Occurrence): number {
  return b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * The most recent earlier fix worth showing on a new work order or request: with a code, the most
 * recent of the machine with the same problem code within 90 days; otherwise (or when there is
 * none) the most recent of the machine, whatever its code, within 30 days; else null. Limits are
 * inclusive; a fix dated after `now` (a skewed clock) never matches.
 */
export function findRepeat(
  workOrders: readonly ReliabilityWorkOrder[],
  query: RepeatQuery,
): RepeatMatch | null {
  const mine: Occurrence[] = [];
  for (const w of workOrders) {
    const o = occurrenceOf(w);
    if (o !== null && o.machine_id === query.machine_id && o.at <= query.now) mine.push(o);
  }
  mine.sort(newerFirst);
  const within = (o: Occurrence, days: number) => query.now - o.at <= days * DAY_MS;
  const code = query.problem_code_id;
  const sameCode =
    code === null
      ? undefined
      : mine.find((o) => o.problem_code_id === code && within(o, REPEAT_CODE_DAYS));
  const hit = sameCode ?? mine.find((o) => within(o, REPEAT_MACHINE_DAYS));
  if (hit === undefined) return null;
  return {
    work_order_id: hit.id,
    kind: sameCode !== undefined ? "same_code" : "same_machine",
    at: hit.at,
    days: Math.floor((query.now - hit.at) / DAY_MS),
  };
}

/**
 * How many fixes in the period (cut at now) were a repeat: an occurrence with a problem code whose
 * predecessor — the previous occurrence of the same machine and code, by time then id — was fixed at
 * most 90 days before it. The predecessor may lie before the period. The first fix of a pair is not
 * a repeat; three fixes 30 days apart are two. Occurrences with no code are never repeats.
 */
export function repeatCount(
  workOrders: readonly ReliabilityWorkOrder[],
  period: ReliabilityPeriod,
  now: number,
): number {
  const p = cutPeriod(period, now);
  const groups = new Map<string, Occurrence[]>();
  for (const w of workOrders) {
    const o = occurrenceOf(w);
    if (o === null || o.problem_code_id === null) continue;
    const key = `${o.machine_id}\u0000${o.problem_code_id}`;
    const list = groups.get(key);
    if (list) list.push(o);
    else groups.set(key, [o]);
  }
  let repeats = 0;
  for (const list of groups.values()) {
    list.sort((a, b) => -newerFirst(a, b));
    for (let i = 1; i < list.length; i += 1) {
      const o = list[i];
      const before = list[i - 1];
      if (o === undefined || before === undefined) continue;
      if (o.at < p.from || o.at >= p.to) continue;
      if (o.at - before.at <= REPEAT_CODE_DAYS * DAY_MS) repeats += 1;
    }
  }
  return repeats;
}

// ----- remarks that come back (contracts §169.4) -----

/** Remarks on one machine within `REMARK_REPEAT_DAYS` days that make a work order worth suggesting. */
export const REMARK_REPEAT_COUNT = 3;
/** The window of the remark rule, in days; the limit is inclusive, as the rules above. */
export const REMARK_REPEAT_DAYS = 14;

/** A remark as the rule reads it: any state, live, on an asset. */
export interface RepeatRemark {
  id: string;
  asset_id: string | null;
  created_at: number;
}

/** A work order as the rule's cut reads it. */
export interface RepeatWorkOrder {
  asset_id: string | null;
  type: string;
  quick_fix: boolean;
  created_at: number | null;
  deleted: boolean;
}

/** One machine's remarks in the window. */
export interface RecentRemarks {
  count: number;
  /** The newest of them (the later id on a tie). */
  latest_id: string;
}

/** A machine the rule suggests a work order for. */
export interface RemarkRepeat {
  machine_id: string;
  /** `readable` + `hidden`. */
  count: number;
  /** The remarks the reader holds. */
  readable: number;
  /** Floor-only remarks the reader cannot read, known only as a number (contracts §165.2, §169.2). */
  hidden: number;
  /** The newest readable remark; null when `hidden` > 0 (the latest might be one they cannot read). */
  latest_id: string | null;
}

/**
 * The remarks of each machine inside the repeat window that came **after the machine's last real
 * work order** (the latest live corrective work order that is not a quick fix, by `created_at`): a
 * real work order, one made from a remark included, answers what was said before it, so the
 * suggestion does not stay after the manager did what it suggests. A remark on a position or a
 * sub-assembly counts for its machine (`machineOf`); a remark dated after `now` (a skewed clock)
 * never counts. Pure: the server runs it over the floor-only remarks, a device over what it holds.
 */
export function recentRemarks(
  remarks: readonly RepeatRemark[],
  workOrders: readonly RepeatWorkOrder[],
  assets: readonly ReliabilityAsset[],
  now: number,
): Map<string, RecentRemarks> {
  const tree = new Map(assets.map((a) => [a.id, a]));
  const cut = new Map<string, number>();
  for (const w of workOrders) {
    if (w.deleted || w.asset_id === null || w.quick_fix || w.type !== "corrective") continue;
    if (w.created_at === null || !Number.isFinite(w.created_at)) continue;
    const machine = machineOf(w.asset_id, tree);
    if (w.created_at > (cut.get(machine) ?? Number.NEGATIVE_INFINITY)) {
      cut.set(machine, w.created_at);
    }
  }
  const out = new Map<string, RecentRemarks & { at: number }>();
  for (const r of remarks) {
    if (r.asset_id === null || !Number.isFinite(r.created_at)) continue;
    if (r.created_at > now || now - r.created_at > REMARK_REPEAT_DAYS * DAY_MS) continue;
    const machine = machineOf(r.asset_id, tree);
    if (r.created_at <= (cut.get(machine) ?? Number.NEGATIVE_INFINITY)) continue;
    const had = out.get(machine);
    if (!had) {
      out.set(machine, { count: 1, latest_id: r.id, at: r.created_at });
    } else {
      had.count += 1;
      if (r.created_at > had.at || (r.created_at === had.at && r.id > had.latest_id)) {
        had.latest_id = r.id;
        had.at = r.created_at;
      }
    }
  }
  return new Map(
    [...out].map(([machine, v]) => [machine, { count: v.count, latest_id: v.latest_id }]),
  );
}

/**
 * The machines with three or more remarks in 14 days (contracts §169.4), most remarks first, then
 * the machine id. `remarks` are the ones the reader holds; `hidden` is the number of floor-only
 * remarks per machine the server counted for a manager (their replica holds none), already cut the
 * same way (`recentRemarks` over the floor-only remarks). Any state of the remark counts.
 */
export function remarkRepeats(
  remarks: readonly RepeatRemark[],
  workOrders: readonly RepeatWorkOrder[],
  assets: readonly ReliabilityAsset[],
  now: number,
  hidden: ReadonlyMap<string, number> = new Map(),
): RemarkRepeat[] {
  const mine = recentRemarks(remarks, workOrders, assets, now);
  const machines = new Set([...mine.keys(), ...hidden.keys()]);
  const out: RemarkRepeat[] = [];
  for (const machine of machines) {
    const readable = mine.get(machine)?.count ?? 0;
    const extra = Math.max(0, hidden.get(machine) ?? 0);
    if (readable + extra < REMARK_REPEAT_COUNT) continue;
    out.push({
      machine_id: machine,
      count: readable + extra,
      readable,
      hidden: extra,
      latest_id: extra === 0 ? (mine.get(machine)?.latest_id ?? null) : null,
    });
  }
  return out.sort((a, b) => b.count - a.count || (a.machine_id < b.machine_id ? -1 : 1));
}
