// The first checklist answer starts the work order (contracts §60.1; plan 6.1 П1). On a work
// order in `open`, an answer by a person who may change its status rides in one `writeMany` with
// exactly what the Start button writes: the `work_order` update `status: in_progress` and its
// `wo_status_transition open → in_progress` (`woStatusWrites`, the one builder Start and the
// checklist share). Every later answer finds the work order no longer `open` and writes the answer
// only; so do people who may answer but not change the status (the matrix: `canWrite` with the
// status patch).
//
// **The marker.** Both ops of an auto-start carry the op metadata key `_auto: "checklist"` (a
// `_`-prefixed payload key: signed with the op, stripped before the schema, the matrix and the
// merge — `isMetaKey` — so a server that does not know it accepts the op as a plain Start). On the
// authority it makes the start conditional: the update is refused `auto_start_not_open` unless the
// work order is still `open` (someone started, held or closed it meanwhile — a held one is not
// resumed by an answer), and the transition is refused `transition_not_applied` unless the work
// order's status is `in_progress` as set by this node before this op (the update of the same
// batch). On the client a refusal of a marked op for one of those reasons is dropped silently
// (`quietAutoStartRefusal`, the policy's `quietRefusal`): the answer stands, Needs attention never
// shows it.

import { type Actor, canWrite, WO_TRANSITIONS, type WoStatus } from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { compareHlc, parseHlc } from "../hlc.ts";
import type { Op, Payload } from "../op.ts";
import type { Invariant } from "../policy.ts";
import type { EntityState } from "../state.ts";
import { APPROVAL_REQUIRED } from "./approvals.ts";
import { TRANSITION_NOT_APPLIED } from "./invariants.ts";

/** The op metadata key that marks the ops of an auto-start. */
export const AUTO_START_KEY = "_auto";
/** Its value for the start by the first checklist answer. */
export const AUTO_START_CHECKLIST = "checklist";

/** The authority's reason for a marked update on a work order that is no longer `open`. */
export const AUTO_START_NOT_OPEN = "auto_start_not_open";

/** One status change of a work order, as the action bar makes it. */
export interface WoStatusChange {
  workOrderId: string;
  from: WoStatus;
  to: WoStatus;
  /** Fields that ride in the same update (the Done sheet's cause, action, codes …). */
  extra?: Payload;
  /** The hold reason (`on_hold` only). */
  reason?: string | null;
  /**
   * Contracts §78.5: the configurable hold reason of a hold with `reason = other` (written only
   * when set), and on leaving a hold whether the work order names one now (then it is cleared to
   * null in the same update).
   */
  reasonDefId?: string | null;
  clearReasonDef?: boolean;
  /** Who closes it (`closed_by` on Done). */
  personId: string | null;
  /** Physical time for `closed_at` on Done. */
  now: number;
}

/**
 * The writes of a status change (contracts §19, §20): the `work_order` update and the
 * `wo_status_transition` append, in this order. A hold carries its reason (and, contracts §112, a
 * reason of the plant's own on both writes); leaving a hold clears it; Done stamps `closed_at` /
 * `closed_by`; reopening a done or closed work order clears them.
 */
export function woStatusWrites(change: WoStatusChange): LocalWrite[] {
  const { workOrderId: id, from, to } = change;
  const reason = change.reason ?? null;
  const payload: Payload = { status: to, ...(change.extra ?? {}) };
  // Contracts §112.2: the hold reason of the plant's own goes on the work order AND on the
  // transition (kept in the history when the work order leaves the hold and clears its own).
  let ownReason: string | null = null;
  if (to === "on_hold") {
    payload.hold_reason = reason;
    if (change.reasonDefId && reason === "other") {
      ownReason = change.reasonDefId;
      payload.hold_reason_def_id = ownReason;
    } else if (change.clearReasonDef) payload.hold_reason_def_id = null;
  } else if (from === "on_hold") {
    payload.hold_reason = null;
    if (change.clearReasonDef) payload.hold_reason_def_id = null;
  }
  if (to === "done") {
    payload.closed_at = change.now;
    if (change.personId) payload.closed_by = change.personId;
  } else if (to === "open" && (from === "done" || from === "closed")) {
    payload.closed_at = null;
    payload.closed_by = null;
  }
  return [
    { entity: "work_order", entity_id: id, kind: "update", payload },
    {
      entity: "wo_status_transition",
      kind: "append",
      payload: {
        work_order_id: id,
        from_status: from,
        to_status: to,
        reason,
        ...(ownReason !== null ? { reason_def_id: ownReason } : {}),
      },
    },
  ];
}

export interface AutoStartContext {
  /** The work order as the device sees it at the moment of the answer. */
  workOrder: EntityState | undefined;
  /** The person answering, or null when unknown. */
  actor: Actor | null;
  now: number;
}

/** The status a work order record holds (`open` when unset, as the schema defaults it). */
function statusOf(state: EntityState): unknown {
  return state.cls === "editable" ? (state.fields.status ?? "open") : undefined;
}

/**
 * The Start that the answer brings along, or nothing: only on a live work order in `open`, only
 * for a person the matrix lets change its status, only where the status machine allows it.
 */
export function checklistAutoStart(ctx: AutoStartContext): LocalWrite[] {
  const wo = ctx.workOrder;
  if (wo?.cls !== "editable" || wo.fields.deleted_at != null) return [];
  if (statusOf(wo) !== "open" || !WO_TRANSITIONS.open.includes("in_progress")) return [];
  if (ctx.actor === null) return [];
  const patch = { status: "in_progress" };
  if (!canWrite(ctx.actor, "work_order", "update", { id: wo.entity_id, ...wo.fields }, patch).ok)
    return [];
  return woStatusWrites({
    workOrderId: wo.entity_id,
    from: "open",
    to: "in_progress",
    personId: ctx.actor.person_id,
    now: ctx.now,
  }).map((w) => ({ ...w, payload: { ...w.payload, [AUTO_START_KEY]: AUTO_START_CHECKLIST } }));
}

/** The answer's writes followed by the Start it brings along (one `writeMany`). */
export function withChecklistAutoStart(
  answer: readonly LocalWrite[],
  ctx: AutoStartContext,
): LocalWrite[] {
  return [...answer, ...checklistAutoStart(ctx)];
}

/** Whether the op is one of the two ops of an auto-start. */
export function isAutoStartOp(op: Pick<Op, "entity" | "kind" | "payload">): boolean {
  if (op.payload[AUTO_START_KEY] !== AUTO_START_CHECKLIST) return false;
  return (
    (op.entity === "work_order" && op.kind === "update") ||
    (op.entity === "wo_status_transition" && op.kind === "append")
  );
}

/** The status machine's refusal of a start (an authority without `auto_start_not_open`). */
const START_NOT_ALLOWED = /^transition \w+ -> in_progress is not allowed$/;

/**
 * A refusal the client drops without asking: a marked op refused because the work order was no
 * longer `open` when it arrived — `auto_start_not_open`, `stale_write: status` (a status change
 * stamped after the answer), the status machine's own refusal (an older authority), its
 * transition's `transition_not_applied`, or `approval_required` (contracts §78.3: the start
 * waits for an approval, the answer stands). Any other reason (the matrix, a missing work order)
 * still reaches Needs attention.
 */
export function quietAutoStartRefusal(op: Op, reason: string): boolean {
  if (!isAutoStartOp(op)) return false;
  return (
    reason === AUTO_START_NOT_OPEN ||
    // Contracts §78.3: the answer stands; the start waits for an approval.
    reason === APPROVAL_REQUIRED ||
    reason === TRANSITION_NOT_APPLIED ||
    reason === "stale_write: status" ||
    START_NOT_ALLOWED.test(reason)
  );
}

/** A marked update applies only to a work order that is still `open` (authority). */
export const woAutoStartInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || !(AUTO_START_KEY in op.payload)) return null;
  if (current?.cls !== "editable") return null; // the generic `not_found` has answered already
  return statusOf(current) === "open" ? null : AUTO_START_NOT_OPEN;
};

/**
 * A marked transition is logged only when its status change was applied: `open → in_progress`,
 * and the work order is `in_progress` by a status write of this same node stamped before this op
 * (the marked update of the same batch; another node's start or a later change refuses it).
 */
export const autoStartTransitionInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append" || !(AUTO_START_KEY in op.payload)) return null;
  const p = op.payload;
  if (p.from_status !== "open" || p.to_status !== "in_progress") return TRANSITION_NOT_APPLIED;
  const woId = p.work_order_id;
  const wo = typeof woId === "string" ? lookup("work_order", woId) : undefined;
  if (wo?.cls !== "editable" || statusOf(wo) !== "in_progress") return TRANSITION_NOT_APPLIED;
  const stamp = wo._clocks.status;
  if (!stamp) return TRANSITION_NOT_APPLIED;
  let sameNode = false;
  try {
    sameNode = parseHlc(stamp.hlc).node_id === op.node_id;
  } catch {
    sameNode = false;
  }
  return sameNode && compareHlc(stamp.hlc, op.hlc) < 0 ? null : TRANSITION_NOT_APPLIED;
};
