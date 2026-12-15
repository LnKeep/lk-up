import type { RequestStatus, WoStatus } from "./enums.ts";

/**
 * Work order status machine (plan 3.3 item 3):
 * `open → in_progress → on_hold(reason) → done → closed`; reopening any later state goes
 * back to `open`. Contracts §78.3 adds `open → on_hold(waiting_approval)` in `transitionError`
 * only (`isApprovalHoldEdge`). The authority applies a transition only from the current status; anything
 * else is rejected and shows up in the feed (plan 5.2, invariants).
 */
export const WO_TRANSITIONS: Readonly<Record<WoStatus, readonly WoStatus[]>> = {
  open: ["in_progress"],
  in_progress: ["on_hold", "done", "open"],
  on_hold: ["in_progress", "open"],
  done: ["closed", "open"],
  closed: ["open"],
};

/**
 * Contracts §78.3: the one edge outside `WO_TRANSITIONS` — a work order that needs approval goes
 * from `open` straight to `on_hold`, and only with `hold_reason = waiting_approval` (Ask for
 * approval). It is kept out of the table on purpose: the action bar, the simulator and every
 * other reader of `WO_TRANSITIONS` never offer it; `transitionError` alone allows it.
 */
export const APPROVAL_HOLD_REASON = "waiting_approval";

/** Whether `from → to` is the approval edge (`open → on_hold`), whatever the reason. */
export function isApprovalHoldEdge(from: WoStatus, to: WoStatus): boolean {
  return from === "open" && to === "on_hold";
}

/** Transitions that count as a reopen (from a later state back to `open`). */
export function isReopen(from: WoStatus, to: WoStatus): boolean {
  return to === "open" && from !== "open";
}

export interface TransitionContext {
  /** Required when `to === "on_hold"`. */
  hold_reason?: string | null;
}

/** Whether `from → to` is allowed, including the hold-reason rule. */
export function canTransition(from: WoStatus, to: WoStatus, ctx: TransitionContext = {}): boolean {
  return transitionError(from, to, ctx) === null;
}

/** Null when the transition is allowed, otherwise the reason to put in `result.reason`. */
export function transitionError(
  from: WoStatus,
  to: WoStatus,
  ctx: TransitionContext = {},
): string | null {
  if (isApprovalHoldEdge(from, to)) {
    return ctx.hold_reason === APPROVAL_HOLD_REASON
      ? null
      : `transition ${from} -> ${to} is allowed only with hold_reason ${APPROVAL_HOLD_REASON}`;
  }
  const allowed = WO_TRANSITIONS[from];
  if (!allowed?.includes(to)) return `transition ${from} -> ${to} is not allowed`;
  if (to === "on_hold" && !ctx.hold_reason) return "hold_reason is required for on_hold";
  return null;
}

/**
 * Request status machine (contracts §22): `new → accepted | merged | rejected`, and a rejected
 * request may be reopened (`rejected → new`). Accepted and merged are final: the work order or
 * the other request carries on.
 */
export const REQUEST_TRANSITIONS: Readonly<Record<RequestStatus, readonly RequestStatus[]>> = {
  new: ["accepted", "merged", "rejected"],
  accepted: [],
  merged: [],
  rejected: ["new"],
};

export interface RequestTransitionContext {
  /** Required when `to === "accepted"`. */
  work_order_id?: string | null;
  /** Required when `to === "merged"`. */
  merged_into_id?: string | null;
  /** Required when `to === "rejected"`. */
  reject_reason?: string | null;
}

/** Null when the request transition is allowed, otherwise the reason for `result.reason`. */
export function requestTransitionError(
  from: RequestStatus,
  to: RequestStatus,
  ctx: RequestTransitionContext = {},
): string | null {
  const allowed = REQUEST_TRANSITIONS[from];
  if (!allowed?.includes(to)) return `transition ${from} -> ${to} is not allowed`;
  if (to === "accepted" && !ctx.work_order_id) return "work_order_id is required for accepted";
  if (to === "merged" && !ctx.merged_into_id) return "merged_into_id is required for merged";
  if (to === "rejected" && !ctx.reject_reason) return "reject_reason is required for rejected";
  return null;
}

/** Whether `from → to` is allowed for a request, including what the decision must carry. */
export function canTransitionRequest(
  from: RequestStatus,
  to: RequestStatus,
  ctx: RequestTransitionContext = {},
): boolean {
  return requestTransitionError(from, to, ctx) === null;
}
