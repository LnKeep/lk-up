// The demo plant's round (contracts §62; plan.ts places it): this morning Kim walks the fillers of
// line 1 — one inspection work order over Filler 1 (the main asset), Filler 2 and Filler 3, with
// the round's own procedure. Filler 1 is answered in full; Filler 3's seal ring fails, which asks
// for a work order: the corrective for Filler 3 and the comment on the round, as the server's
// rule writes them (muted while the seeder writes history). Filler 2 waits. Deterministic from the
// seed: the minutes come from RO's **own** RNG stream (a derived seed, like `failure-codes.ts`),
// never from the plan's; the ops are committed after everything else with op ids of their own
// (`op|round|<n>`), so every earlier op keeps its id and its position.

import { createHash } from "node:crypto";
import type { ChecklistItem } from "@lkup/schema";
import { type AppendRow, type EditableState, mulberry32 } from "@lkup/sync";
import {
  commentWrite,
  correctiveWrite,
  type OutOfLimitsCase,
  outOfLimitsIds,
} from "../sync/out-of-limits.ts";
import { append, create, type PlannedOp, type Planner, update, woToken } from "./plan.ts";

const MIN = 60_000;

/** The round's procedure: one per filler, no conditions, a Fail on the seal asks for a work order. */
export const DEMO_ROUND_ITEMS: readonly ChecklistItem[] = [
  { id: "nozzle", label: "Nozzle clean, no drips", kind: "pass_fail", required: true },
  {
    id: "seal",
    label: "Seal ring intact",
    kind: "pass_fail",
    required: true,
    fail_creates_wo: true,
  },
  { id: "lift", label: "Lift returns in under 2 s", kind: "pass_fail", required: true },
  { id: "note", label: "Note", kind: "text" },
];

/** The fillers of the round in order: the main asset first. */
export const DEMO_ROUND_ASSETS = ["pl_filler_1", "pl_filler_2", "pl_filler_3"] as const;

export const DEMO_ROUND_TECH = "tech_kim";

/** A 32-bit seed from the plan's seed and a key: RO's own stream. */
function streamSeed(seed: number, key: string): number {
  return createHash("sha256").update(`ro|${seed}|${key}`).digest().readUInt32LE(0);
}

export interface RoundPlan {
  ops: PlannedOp[];
  ids: { procedure: string; work_order: string; corrective: string };
}

/**
 * The round's procedure, the work order and its two listed fillers, the start, Filler 1's answers,
 * Filler 3's failed seal and its corrective with the comment — in commit order, every op at or
 * before the seeding time. The round is planned after the newest work order of the history
 * (`latestWorkOrderAt`), so work order numbers still follow the creation time.
 */
export function planRound(p: Planner, latestWorkOrderAt: number): RoundPlan {
  const rng = mulberry32(streamSeed(p.seed, "round"));
  const ops: PlannedOp[] = [];
  const site = p.base.siteId;
  const manager = p.person("manager");
  const tech = p.person(DEMO_ROUND_TECH);
  const [f1, f2, f3] = DEMO_ROUND_ASSETS.map((key) => p.asset(key)) as [string, string, string];

  // The manager wrote the procedure a week ago.
  const writtenAt = p.localAt(-7, 15, 10);
  const procedureId = p.id(writtenAt, "round|procedure");
  const title = "Filler round";
  const checklist = { version: 1, items: DEMO_ROUND_ITEMS.map((item) => ({ ...item })) };
  ops.push(
    create("procedure", procedureId, writtenAt, {
      site_id: site,
      title,
      description: "Every filler of the station, one by one, after the morning wash.",
      checklist,
      active: true,
      created_by: manager,
    }),
  );
  // Planned this morning after the newest work order of the history, then walked: the minutes
  // between the steps share what is left until the seeding time.
  const plannedAt = Math.max(latestWorkOrderAt + MIN, p.now - (110 + rng.int(20)) * MIN);
  const steps = 9; // the start, six answers, the rule, and a margin before the seeding time
  const gap = Math.max(1_000, Math.floor((p.now - plannedAt) / (steps + 1)));
  const woId = p.id(plannedAt, "round|work_order");
  ops.push(
    create("work_order", woId, plannedAt, {
      type: "inspection",
      status: "open",
      site_id: site,
      asset_id: f1,
      title: "Filler round — line 1",
      priority: "medium",
      assignee_id: tech,
      due_at: p.endOfDay(0),
      procedure_id: procedureId,
      checklist_snapshot: { ...checklist, procedure_id: procedureId, procedure_title: title },
    }),
  );
  [f2, f3].forEach((assetId, i) => {
    const position = i + 1;
    ops.push(
      create("work_order_asset", p.id(plannedAt, `round|asset|${position}`), plannedAt, {
        site_id: site,
        work_order_id: woId,
        asset_id: assetId,
        position,
      }),
    );
  });

  // The first answer starts it (§60.1).
  let at = plannedAt + gap;
  ops.push(
    update("work_order", woId, at, { status: "in_progress" }),
    append("wo_status_transition", p.id(at, "round|start"), at, tech, {
      work_order_id: woId,
      from_status: "open",
      to_status: "in_progress",
    }),
  );
  const answer = (assetId: string, item: string, pass: boolean) => {
    at += gap - rng.int(Math.floor(gap / 4) + 1);
    return append("checklist_result", p.id(at, `round|answer|${assetId}|${item}`), at, tech, {
      work_order_id: woId,
      item_id: item,
      pass,
      // The main asset's answers carry no asset (as every answer before rounds).
      asset_id: assetId === f1 ? null : assetId,
    });
  };
  for (const item of ["nozzle", "seal", "lift"]) ops.push(answer(f1, item, true));
  ops.push(answer(f3, "nozzle", true));
  const failed = answer(f3, "seal", false);
  // The rule's ids derive from the answer's op id: fix it here.
  failed.op_id = p.id(at, "op|round|failed");
  ops.push(failed);

  const ids = outOfLimitsIds(woId, "seal", failed.op_id, at, f3);
  const row: AppendRow = {
    cls: "row",
    entity: "checklist_result",
    entity_id: failed.entity_id,
    op_id: failed.op_id,
    hlc: "",
    actor_id: tech,
    fields: { ...failed.payload },
    retracted_by: null,
  };
  const round: EditableState & { cls: "editable" } = {
    cls: "editable",
    entity: "work_order",
    entity_id: woId,
    fields: { number: woToken(woId), site_id: site, asset_id: f1, title: "Filler round — line 1" },
    _clocks: {},
  };
  const seal = DEMO_ROUND_ITEMS[1] as ChecklistItem;
  const c: OutOfLimitsCase = {
    row,
    workOrder: round,
    item: {
      id: seal.id,
      label: seal.label,
      kind: seal.kind,
      required: true,
      unit: null,
      min: null,
      max: null,
      fail_creates_wo: true,
      show_if: null,
    },
    reason: "failed",
    value: null,
    asset: "Filler 3",
    asset_id: f3,
    ids,
  };
  const ruleAt = at + Math.min(5_000, Math.floor(gap / 2));
  ops.push(correctiveWrite(c, ruleAt), commentWrite(c, woToken(ids.work_order), ruleAt));
  return { ops, ids: { procedure: procedureId, work_order: woId, corrective: ids.work_order } };
}
