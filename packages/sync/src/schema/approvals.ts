// Approvals of work orders and configurable hold reasons (contracts §78), checked on the authority
// only (plan 5.2), and the readers the web and the server share:
//   - `approval_required`: a move of `status` into `in_progress` (from `open` or `on_hold`; a
//     create straight into it too) is refused while the work order needs approval — judged on the
//     state the op lands on with the same `expectedCost` the card shows (`needsApprovalOf`). A work
//     order already `in_progress` whose cost grows is not stopped.
//   - `approval_too_late`: no approval row of any decision on a `done` or `closed` work order;
//     `approval_site_mismatch`: the row's `site_id` is the work order's (the read predicate's
//     denormalised copy).
//   - `hold_reason_label_taken`: a configurable hold reason's label is unique among the live defs of
//     its scope (the site, or the whole organization), in any case.
//   - `hold_reason_def_needs_other` / `hold_reason_out_of_scope`: an op that writes a non-null
//     `hold_reason_def_id` lands on `status = on_hold` with `hold_reason = other`, and the def is
//     the work order's site's or an org-wide one. Leaving `on_hold` clears it (the web writes null);
//     an op that does not write the column (an old phone) is never judged by it — the screens show
//     a def only on a work order held with `other`.
//   - `transition_reason_def_needs_other` / `transition_reason_def_out_of_scope` (contracts §112.3):
//     a `wo_status_transition` that names a `reason_def_id` is a move into `on_hold` with `other`,
//     and the def is the transition's work order's site's or an org-wide one. A def that is not in
//     state is the FK invariant's; one deleted meanwhile is accepted (the same offline race as the
//     work order's own update in the same push); a retract and an op without the column are never
//     judged.

import {
  type ApprovalDecision,
  type ApprovalLine,
  approvalOverOf,
  type CostLine,
  expectedCost,
  isPartsUse,
  type LaborLine,
  needsApproval,
  type PartsLine,
  workOrderTotals,
} from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const APPROVAL_REQUIRED = "approval_required";
export const APPROVAL_TOO_LATE = "approval_too_late";
export const APPROVAL_SITE_MISMATCH = "approval_site_mismatch";
export const HOLD_REASON_LABEL_TAKEN = "hold_reason_label_taken";
export const HOLD_REASON_DEF_NEEDS_OTHER = "hold_reason_def_needs_other";
export const HOLD_REASON_OUT_OF_SCOPE = "hold_reason_out_of_scope";
export const TRANSITION_REASON_DEF_NEEDS_OTHER = "transition_reason_def_needs_other";
export const TRANSITION_REASON_DEF_OUT_OF_SCOPE = "transition_reason_def_out_of_scope";

const DECISIONS: ReadonlySet<string> = new Set(["requested", "approved", "rejected"]);

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A live fact of its own: not cancelled, and not itself a retract row. */
function liveRow(s: EntityState): s is Extract<EntityState, { cls: "row" }> {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** The live approval rows of one work order, as the rule reads them (any order). */
export function approvalLinesOf(scan: StateScan, workOrderId: string): ApprovalLine[] {
  const out: ApprovalLine[] = [];
  for (const s of scan("approval")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    const decision = s.fields.decision;
    if (typeof decision !== "string" || !DECISIONS.has(decision)) continue;
    out.push({
      id: s.entity_id,
      decision: decision as ApprovalDecision,
      amount: num(s.fields.amount),
      at: num(s.fields.at) ?? 0,
      hlc: s.hlc,
    });
  }
  return out;
}

/** The organization's threshold (`settings.approval_over`), or null: approvals off. */
export function approvalThresholdOf(scan: StateScan): number | null {
  for (const o of scan("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null)
      return approvalOverOf(o.fields.settings);
  }
  return null;
}

/**
 * The expected cost of a work order (contracts §78.1) from state: the §40 totals of its live
 * labour entries, parts movements and additional costs, plus the rest of `fields.estimate_min` at
 * the assignee's `hourly_rate` (`fields` is the work order as it is or will be).
 */
export function expectedCostOf(
  scan: StateScan,
  lookup: StateLookup,
  workOrderId: string,
  fields: Fields,
): number {
  const labor: LaborLine[] = [];
  for (const s of scan("labor_entry")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    const minutes = num(s.fields.minutes);
    if (minutes !== null) labor.push({ minutes, rate_at: num(s.fields.rate_at) });
  }
  const parts: PartsLine[] = [];
  for (const s of scan("inventory_movement")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    const delta = num(s.fields.delta);
    if (delta === null || !isPartsUse(s.fields.reason)) continue;
    parts.push({
      delta,
      reason: String(s.fields.reason),
      unit_cost_at: num(s.fields.unit_cost_at),
    });
  }
  const costs: CostLine[] = [];
  for (const s of scan("additional_cost")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    const amount = num(s.fields.amount);
    if (amount !== null) costs.push({ amount });
  }
  const assignee =
    typeof fields.assignee_id === "string" ? lookup("person", fields.assignee_id) : undefined;
  const rate = assignee?.cls === "editable" ? num(assignee.fields.hourly_rate) : null;
  return expectedCost(workOrderTotals(labor, parts, costs), {
    estimate_min: num(fields.estimate_min),
    hourly_rate: rate,
  });
}

/** What the rule says about one work order: the threshold, the expected cost, the verdict. */
export interface ApprovalVerdict {
  /** Null: approvals are off (the cost is then not computed and reads 0). */
  threshold: number | null;
  cost: number;
  needed: boolean;
  /** The live approval rows of the work order. */
  rows: ApprovalLine[];
}

/** Whether the work order `fields` (as it is or will be) needs approval now (contracts §78.1). */
export function needsApprovalOf(
  scan: StateScan,
  lookup: StateLookup,
  workOrderId: string,
  fields: Fields,
): ApprovalVerdict {
  const threshold = approvalThresholdOf(scan);
  const rows = approvalLinesOf(scan, workOrderId);
  if (threshold === null) return { threshold, cost: 0, needed: false, rows };
  const cost = expectedCostOf(scan, lookup, workOrderId, fields);
  return { threshold, cost, needed: needsApproval(threshold, cost, rows), rows };
}

/**
 * Contracts §78.3: a start (`status → in_progress` from `open` or `on_hold`, or a create in
 * `in_progress`) is refused `approval_required` while the work order needs approval, judged on the
 * record the op lands on.
 */
export const approvalRequiredInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  if (patch.status !== "in_progress") return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const from = now.status ?? "open";
    if (from !== "open" && from !== "on_hold") return null;
  }
  const merged: Fields = { ...now, ...patch };
  return needsApprovalOf(scan, lookup, op.entity_id, merged).needed ? APPROVAL_REQUIRED : null;
};

/**
 * Contracts §78.2: an approval row sits on the work order's site and never on a finished one —
 * `approval_site_mismatch`, `approval_too_late`. A missing work order is the FK invariant's;
 * retracts are left alone.
 */
export const approvalInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const woId = op.payload.work_order_id;
  if (typeof woId !== "string") return null;
  const wo = lookup("work_order", woId);
  if (wo?.cls !== "editable") return null;
  if (op.payload.site_id !== wo.fields.site_id) return APPROVAL_SITE_MISMATCH;
  const status = wo.fields.status ?? "open";
  return status === "done" || status === "closed" ? APPROVAL_TOO_LATE : null;
};

/** How two hold reason labels compare: trimmed, any case. */
export function holdReasonLabelKey(label: unknown): string | null {
  return typeof label === "string" && label.trim() !== "" ? label.trim().toLowerCase() : null;
}

/**
 * Whether a live hold reason other than `exceptId` holds `label` in scope `siteId` (null = the
 * whole organization). A deleted one frees its label.
 */
export function holdReasonLabelTaken(
  scan: StateScan,
  label: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = holdReasonLabelKey(label);
  if (key === null) return false;
  for (const s of scan("hold_reason_def")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (holdReasonLabelKey(s.fields.label) === key) return true;
  }
  return false;
}

/** Contracts §78.5: one live label per scope (`hold_reason_label_taken`). */
export const holdReasonLabelInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("label" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return holdReasonLabelTaken(scan, record.label, site, op.entity_id)
    ? HOLD_REASON_LABEL_TAKEN
    : null;
};

/**
 * Contracts §78.5: an op that writes a non-null `hold_reason_def_id` lands on `on_hold` with
 * `hold_reason = other` (`hold_reason_def_needs_other`), and names a def of the work order's site
 * or an org-wide one (`hold_reason_out_of_scope`). A def that is not in state is the FK
 * invariant's; a def deleted meanwhile is accepted (an offline phone chose it).
 */
export const holdReasonDefInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const defId = patch.hold_reason_def_id;
  if (typeof defId !== "string") return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const merged: Fields = { ...now, ...patch };
  if ((merged.status ?? "open") !== "on_hold" || merged.hold_reason !== "other") {
    return HOLD_REASON_DEF_NEEDS_OTHER;
  }
  const def = lookup("hold_reason_def", defId);
  if (def?.cls !== "editable") return null;
  const site = def.fields.site_id ?? null;
  return site === null || site === merged.site_id ? null : HOLD_REASON_OUT_OF_SCOPE;
};

/**
 * Contracts §112.3: a transition that names a hold reason of the plant's own (`reason_def_id`) is
 * a move into `on_hold` with `reason = other` (`transition_reason_def_needs_other`) and the def is
 * of the work order's site or org-wide (`transition_reason_def_out_of_scope`). A def or a work
 * order that is not in state is the FK invariant's; a def deleted meanwhile is accepted (an
 * offline phone chose it, as for the work order's own update). Only an append is judged.
 */
export const transitionReasonDefInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const defId = op.payload.reason_def_id;
  if (typeof defId !== "string") return null;
  if (op.payload.to_status !== "on_hold" || op.payload.reason !== "other") {
    return TRANSITION_REASON_DEF_NEEDS_OTHER;
  }
  const def = lookup("hold_reason_def", defId);
  if (def?.cls !== "editable") return null;
  const site = def.fields.site_id ?? null;
  if (site === null) return null;
  const woId = op.payload.work_order_id;
  const wo = typeof woId === "string" ? lookup("work_order", woId) : undefined;
  if (wo?.cls !== "editable") return null;
  return site === wo.fields.site_id ? null : TRANSITION_REASON_DEF_OUT_OF_SCOPE;
};

/**
 * The label a work order's hold shows (contracts §78.5): its def's label when it is held with
 * `other` and names one in state (deleted ones too — the label of history), else null (the
 * built-in reason's words).
 */
export function holdReasonDefLabel(lookup: StateLookup, fields: Fields): string | null {
  if (fields.status !== "on_hold" || fields.hold_reason !== "other") return null;
  const id = fields.hold_reason_def_id;
  if (typeof id !== "string") return null;
  const def = lookup("hold_reason_def", id);
  if (def?.cls !== "editable") return null;
  return typeof def.fields.label === "string" && def.fields.label.trim() !== ""
    ? def.fields.label
    : null;
}
