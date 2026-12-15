// Labour and cost of the demo plant (contracts §40; plan.ts places it): hourly rates on the three
// technicians, one labour entry per finished work order (the assignee's time between start and
// done, holds taken out), a second technician as a helper on the longer jobs with an entry of
// their own, and a few additional costs — the contractor's invoice on the jobs a contractor did,
// the vendor's bearing rebuild on the motor replacement. Content and the planning of it; the
// planner collects what `work()` finished in `Planner.doneWork` and this runs last, so every
// earlier op keeps its id.

import { instantOf, wallOf } from "@lkup/schema";
import { DEMO_SITE } from "./content.ts";
import { append, type PlannedOp, type Planner, update } from "./plan.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TZ = DEMO_SITE.timezone;

/** USD per hour (the demo org's currency), by the person's content key. Operators have none. */
export const DEMO_HOURLY_RATES: Readonly<Record<string, number>> = {
  tech_tom: 38,
  tech_luis: 34,
  tech_kim: 36,
};

const TECHNICIANS = Object.keys(DEMO_HOURLY_RATES);

/** A job longer than this (net of holds) gets a helper. */
export const HELPER_FROM_MS = 2 * HOUR;

/** The vendor's invoice on the motor replacement (contracts §37's work order). */
export const DEMO_REPLACEMENT_COST = {
  label: "Bearing rebuild (vendor)",
  amount: 640,
  note: "Old index servo motor to the vendor for a bearing rebuild; back on the shelf as a spare.",
} as const;

/** The contractor's invoice on the jobs a contractor did (`action` starts with "Contractor"). */
export const DEMO_CONTRACTOR_COST = {
  label: "Contractor",
  /** Whole tens between these, in the org's currency. */
  amount: [380, 1_450] as const,
  notes: [
    "Invoice attached to the purchase order.",
    "Two people, half a day, travel included.",
    "Called out the same day; weekend rate.",
  ],
} as const;

/** What `work()` finished: enough to say who worked how long on which work order. */
export interface DoneWork {
  woId: string;
  /** The assignee's content key. */
  assignee: string;
  start: number;
  done: number;
  /** How long the work order stood on hold between start and done. */
  heldMs: number;
  /** What the technician wrote; a contractor's job starts with "Contractor". */
  action?: string;
  /** `replacement` for the motor swap of contracts §37. */
  key?: string;
}

export interface LaborPlanSummary {
  labor_entries: number;
  additional_costs: number;
  helpers: number;
}

/** The start of the day `ms` falls on, in the site's zone: what `worked_on` holds. */
export function dayOf(ms: number): number {
  const w = wallOf(ms, TZ);
  return instantOf({ ...w, h: 0, mi: 0, s: 0, ms: 0 }, TZ);
}

/** Whole minutes in steps of five, at least a quarter of an hour, at most a day. */
function minutesOf(ms: number): number {
  const rounded = Math.round(ms / MIN / 5) * 5;
  return Math.min(1_440, Math.max(15, rounded));
}

/** The other technician who helps: never the assignee, picked by the seed. */
function helperFor(p: Planner, assignee: string): string | null {
  const others = TECHNICIANS.filter((key) => key !== assignee);
  return others.length === 0 ? null : p.rng.pick(others);
}

/**
 * Labour entries, helpers and additional costs for everything `work()` finished. Runs after the
 * rest of the plan (the planner's counter and PRNG carry on from there).
 */
export function planLabor(p: Planner): LaborPlanSummary {
  const summary: LaborPlanSummary = { labor_entries: 0, additional_costs: 0, helpers: 0 };
  const siteId = p.base.siteId;
  const entry = (
    at: number,
    w: DoneWork,
    personKey: string,
    minutes: number,
    note?: string,
  ): PlannedOp => {
    summary.labor_entries += 1;
    return append("labor_entry", p.next(at, "labor"), at, p.person(personKey), {
      site_id: siteId,
      work_order_id: w.woId,
      person_id: p.person(personKey),
      minutes,
      rate_at: DEMO_HOURLY_RATES[personKey] ?? null,
      worked_on: dayOf(w.done),
      note,
    });
  };
  const cost = (
    at: number,
    w: DoneWork,
    by: string,
    fields: { label: string; amount: number; note?: string },
  ): PlannedOp => {
    summary.additional_costs += 1;
    return append("additional_cost", p.next(at, "cost"), at, p.person(by), {
      site_id: siteId,
      work_order_id: w.woId,
      amount: fields.amount,
      label: fields.label,
      note: fields.note,
    });
  };

  for (const w of p.doneWork) {
    const net = Math.max(0, w.done - w.start - w.heldMs);
    const ops: PlannedOp[] = [entry(w.done + 2 * MIN, w, w.assignee, minutesOf(net))];
    if (net >= HELPER_FROM_MS) {
      const helper = helperFor(p, w.assignee);
      if (helper) {
        summary.helpers += 1;
        // Named at the start of the job; the helper's time is about six tenths of the assignee's.
        p.step(w.start, update("work_order", w.woId, w.start, { helper_ids: [p.person(helper)] }));
        ops.push(entry(w.done + 3 * MIN, w, helper, minutesOf(net * 0.6)));
      }
    }
    if (w.action?.startsWith("Contractor")) {
      const [lo, hi] = DEMO_CONTRACTOR_COST.amount;
      ops.push(
        cost(w.done + 4 * MIN, w, w.assignee, {
          label: DEMO_CONTRACTOR_COST.label,
          amount: p.between(lo / 10, hi / 10) * 10,
          note: p.rng.pick(DEMO_CONTRACTOR_COST.notes),
        }),
      );
    }
    if (w.key === "replacement") {
      ops.push(cost(w.done + 4 * MIN, w, w.assignee, DEMO_REPLACEMENT_COST));
    }
    p.step(w.done + 2 * MIN, ...ops);
  }
  return summary;
}
