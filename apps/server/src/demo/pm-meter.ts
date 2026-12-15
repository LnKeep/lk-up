// The demo plant's meter schedule (contracts §54; plan.ts places it): "Filler gearbox oil change"
// every 500 h on the filler's Run hours counter (contracts §38's meter with 90 days of readings).
// No randomness at all — nothing is drawn from the plan's stream, so every other op keeps its id
// and the golden reports do not move: the schedule is created after the history (in the plan's
// tail), with its first due value the next 500 above the counter's total with the lead still
// ahead, so the plant opens with the forecast on the schedule and the meter pages and no work
// order yet; the next reading past `due − lead` brings one.

import { create, type PlannedOp, type Planner } from "./plan.ts";

export const DEMO_METER_PM = {
  key: "pm_filler_gearbox_oil",
  title: "Filler gearbox oil change",
  description:
    "Drain the main gearbox while warm, clean the magnetic plug, refill with ISO VG 220 to the sight glass.",
  asset: "pl_filling",
  /** The meter of `DEMO_METERS` it follows. */
  meter: "meter_hours",
  interval: 500,
  lead: 40,
  assignee: "tech_luis",
  priority: "medium",
  /** Days before the seeding day the manager created it. */
  created_days_ago: 21,
  checklist: [
    { id: "m1", label: "Magnetic plug clean, no chips", kind: "pass_fail", fail_creates_wo: true },
    { id: "m2", label: "Oil at the sight glass mark after refill", kind: "pass_fail" },
    { id: "m3", label: "Oil drained", kind: "number", unit: "L", min: 18, max: 24 },
  ],
} as const;

/** The first due value: the next whole interval above the total, with the lead still ahead. */
export function demoMeterDue(total: number, interval: number, lead: number): number {
  let due = Math.ceil(total / interval) * interval;
  while (due - lead <= total) due += interval;
  return due;
}

/**
 * The schedule's create op (for the plan's tail): on `meterId`, whose total at the seeding time is
 * `total`.
 */
export function planMeterSchedule(p: Planner, meterId: string, total: number): PlannedOp {
  const spec = DEMO_METER_PM;
  const at = p.localAt(-spec.created_days_ago, 9, 20);
  return create("pm_schedule", p.id(at, `pm|${spec.key}`), at, {
    site_id: p.base.siteId,
    asset_id: p.asset(spec.asset),
    title: spec.title,
    description: spec.description,
    priority: spec.priority,
    assignee_id: p.person(spec.assignee),
    // the calendar fields stay filled and are ignored for a meter schedule (the form's 1 / year)
    interval_count: 1,
    interval_unit: "year",
    start_at: at,
    lead_days: 3,
    mode: "meter",
    meter_id: meterId,
    meter_interval: spec.interval,
    meter_due: demoMeterDue(total, spec.interval, spec.lead),
    meter_lead: spec.lead,
    checklist: { version: 1, items: spec.checklist.map((i) => ({ ...i })) },
    active: true,
  });
}
