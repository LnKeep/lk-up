// The demo's estimates (contracts §64): two schedules say how long their work takes, and the work
// orders they generated carry the same estimate (the generator copies it) — so the card shows
// «Estimate 0:45 · Logged 0:50» and the work order form suggests the average of the last five.
// No draws on any stream and no op of its own: the fixed numbers ride in the schedules' and the
// generated work orders' creates, so every op keeps its id, its place and the plan its op count
// (the report goldens' `blocks.json` counts the ops).

/** The schedules that carry an estimate, in minutes (keys of `DEMO_PM`). */
export const DEMO_ESTIMATES: Readonly<Record<string, number>> = {
  pm_rotor_lube: 45,
  pm_heaters: 90,
};
