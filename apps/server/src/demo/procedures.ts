// The demo plant's procedure library (contracts §53; plan.ts places it): an org-wide lockout /
// tagout procedure ending in a signature, and the plant's emergency stop and door guard test with
// sections, conditional items (a note and a photo shown only on Fail) and a required signature,
// which the monthly "Test the emergency stops and the door guards" schedule takes from today on —
// the history keeps the schedule's own checklist, the next generation copies the procedure. Pure,
// like the rest of the plan: no randomness at all (so no draw on the plan's RNG stream), ids
// derived from the seed and a key, the ops committed after everything else so no earlier op
// changes its id.

import type { ChecklistItem } from "@lkup/schema";
import { create, type PlannedOp, type Planner, update } from "./plan.ts";

export interface DemoProcedure {
  key: string;
  /** Null = org-wide; else the demo site. */
  orgWide: boolean;
  title: string;
  description: string;
  items: readonly ChecklistItem[];
  /** The demo schedule (a `DEMO_PM` key) that takes this procedure from the seeding day on. */
  schedule?: string;
}

export const DEMO_PROCEDURES: readonly DemoProcedure[] = [
  {
    key: "loto",
    orgWide: true,
    title: "Lockout / tagout before work",
    description:
      "Before any work inside a guard or on a drive: stop, isolate, lock, release stored energy, try to start.",
    items: [
      { id: "before", label: "Before you start", kind: "section" },
      { id: "stop", label: "Machine stopped at the HMI and the line lead told", kind: "pass_fail" },
      { id: "lock", label: "Main isolator off and locked with your own lock", kind: "pass_fail" },
      { id: "air", label: "Air dumped and the gauge reads zero", kind: "pass_fail" },
      { id: "try", label: "Start button tried: the machine does not move", kind: "pass_fail" },
      { id: "lock_no", label: "Lock number", kind: "text", required: true },
      { id: "signoff", label: "Sign-off", kind: "section" },
      { id: "sign", label: "Technician", kind: "signature", required: true },
    ],
  },
  {
    key: "guards",
    orgWide: false,
    title: "Emergency stop and door guard test",
    description:
      "Every emergency stop and every door switch of the machine, one by one, with the line empty.",
    schedule: "pm_safety",
    items: [
      { id: "estops", label: "Emergency stops", kind: "section" },
      {
        id: "estop",
        label: "Every emergency stop stops the machine",
        kind: "pass_fail",
        required: true,
      },
      {
        id: "estop_note",
        label: "Which stop failed and what was done",
        kind: "text",
        required: true,
        show_if: { item: "estop", answer: "fail" },
      },
      { id: "doors", label: "Door guards", kind: "section" },
      {
        id: "door",
        label: "Every door switch stops the machine",
        kind: "pass_fail",
        required: true,
        fail_creates_wo: true,
      },
      {
        id: "door_photo",
        label: "Photo of the faulty door switch",
        kind: "photo",
        required: true,
        show_if: { item: "door", answer: "fail" },
      },
      {
        id: "reset",
        label: "Reset works only with the doors closed",
        kind: "pass_fail",
        required: true,
      },
      { id: "signoff", label: "Sign-off", kind: "section" },
      { id: "sign", label: "Technician", kind: "signature", required: true },
    ],
  },
];

/** A week before the seeding day the manager wrote the procedures. */
const WRITTEN_DAYS_AGO = 7;

export interface ProcedurePlan {
  ops: PlannedOp[];
  /** Procedure id by `DemoProcedure.key`. */
  ids: Record<string, string>;
}

/**
 * The procedures and the schedule update that points `pm_safety` at its procedure, in commit
 * order. Needs the schedules planned first (`Planner.scheduleIds`).
 */
export function planProcedures(p: Planner): ProcedurePlan {
  const ops: PlannedOp[] = [];
  const ids: Record<string, string> = {};
  const manager = p.person("manager");
  DEMO_PROCEDURES.forEach((spec, index) => {
    const at = p.localAt(-WRITTEN_DAYS_AGO, 14, index * 20);
    const id = p.id(at, `procedure|${spec.key}`);
    ids[spec.key] = id;
    ops.push(
      create("procedure", id, at, {
        site_id: spec.orgWide ? null : p.base.siteId,
        title: spec.title,
        description: spec.description,
        checklist: { version: 1, items: spec.items.map((item) => ({ ...item })) },
        active: true,
        created_by: manager,
      }),
    );
  });
  for (const spec of DEMO_PROCEDURES) {
    if (!spec.schedule) continue;
    const scheduleId = p.scheduleIds.get(spec.schedule);
    if (!scheduleId) throw new Error(`demo plan: unknown schedule ${spec.schedule}`);
    ops.push(update("pm_schedule", scheduleId, p.now, { procedure_id: ids[spec.key] }));
  }
  return { ops, ids };
}
