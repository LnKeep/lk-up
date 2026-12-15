// Approvals of work orders (contracts §78) as the web reads and writes them: the verdict of the
// shared rule (`needsApprovalOf` of @lkup/sync — the authority's `approval_required` reads the same
// state the same way), whether a work order waits for a manager (`waitingForApproval` of
// @lkup/schema: the list's «Approval: waiting» and the home board's line), and the writes of
// Ask for approval (one `writeMany`: the request, then the hold with `waiting_approval` and its
// transition) and of a decision.

import {
  APPROVAL_HOLD_REASON,
  type ApprovalLine,
  latestApproval,
  type WoStatus,
  waitingForApproval,
} from "@lkup/schema";
import {
  type ApprovalVerdict,
  approvalLinesOf,
  type EditableState,
  type EntityState,
  type LocalWrite,
  needsApprovalOf,
  woStatusWrites,
} from "@lkup/sync";
import { useMemo } from "react";
import { useReplica, useStore } from "../sync/replica.ts";

export interface WoApproval extends ApprovalVerdict {
  /** Held with `waiting_approval` and nobody decided since the request: a manager's to decide. */
  waiting: boolean;
  /** The latest live row of any decision. */
  latest: ApprovalLine | null;
}

const OFF: WoApproval = {
  threshold: null,
  cost: 0,
  needed: false,
  rows: [],
  waiting: false,
  latest: null,
};

/** The approval state of one work order from the view. */
export function useWoApproval(wo: EditableState): WoApproval {
  const store = useStore();
  return useMemo(() => {
    if (!store) return OFF;
    const verdict = needsApprovalOf(store.scan, store.lookup, wo.entity_id, wo.fields);
    return {
      ...verdict,
      waiting: waitingForApproval(wo.fields.status, wo.fields.hold_reason, verdict.rows),
      latest: latestApproval(verdict.rows),
    };
  }, [store, wo]);
}

/** The ids of the work orders waiting for a manager's decision (contracts §78.4). */
export function waitingIds(
  workOrders: readonly EditableState[],
  approvals: Iterable<EntityState>,
): Set<string> {
  const held = workOrders.filter(
    (wo) => wo.fields.status === "on_hold" && wo.fields.hold_reason === APPROVAL_HOLD_REASON,
  );
  const out = new Set<string>();
  if (held.length === 0) return out;
  const rows = [...approvals];
  const scan = () => rows;
  for (const wo of held) {
    if (waitingForApproval("on_hold", APPROVAL_HOLD_REASON, approvalLinesOf(scan, wo.entity_id))) {
      out.add(wo.entity_id);
    }
  }
  return out;
}

/** `waitingIds` over the replica. */
export function useWaitingForApproval(workOrders: readonly EditableState[]): Set<string> {
  const approvals = useReplica("approval");
  return useMemo(() => waitingIds(workOrders, approvals), [workOrders, approvals]);
}

/**
 * Ask for approval (contracts §78.4): the `requested` row with the expected cost, then — from
 * `open` — the hold with `waiting_approval` and its transition (the one new edge of the status
 * machine); a work order already on hold changes its reason to `waiting_approval` (no transition:
 * the status stays), or nothing when it already waits.
 */
export function askApprovalWrites(input: {
  wo: EditableState;
  status: WoStatus;
  cost: number;
  personId: string | null;
  now: number;
}): LocalWrite[] {
  const { wo, status, cost } = input;
  const siteId = typeof wo.fields.site_id === "string" ? wo.fields.site_id : "";
  const request: LocalWrite = {
    entity: "approval",
    kind: "append",
    payload: {
      work_order_id: wo.entity_id,
      site_id: siteId,
      decision: "requested",
      amount: cost,
    },
  };
  if (status === "open") {
    return [
      request,
      ...woStatusWrites({
        workOrderId: wo.entity_id,
        from: "open",
        to: "on_hold",
        reason: APPROVAL_HOLD_REASON,
        personId: input.personId,
        now: input.now,
      }),
    ];
  }
  if (status === "on_hold" && wo.fields.hold_reason !== APPROVAL_HOLD_REASON) {
    const patch: Record<string, unknown> = { hold_reason: APPROVAL_HOLD_REASON };
    if (wo.fields.hold_reason_def_id != null) patch.hold_reason_def_id = null;
    return [
      request,
      { entity: "work_order", entity_id: wo.entity_id, kind: "update", payload: patch },
    ];
  }
  return [request];
}

/** A manager's decision (contracts §78.2): the amount seen on an approval, a note on a rejection. */
export function decisionWrite(input: {
  wo: EditableState;
  decision: "approved" | "rejected";
  cost: number;
  note?: string;
}): LocalWrite {
  const { wo } = input;
  const payload: Record<string, unknown> = {
    work_order_id: wo.entity_id,
    site_id: typeof wo.fields.site_id === "string" ? wo.fields.site_id : "",
    decision: input.decision,
    amount: input.cost,
  };
  if (input.decision === "rejected") payload.note = (input.note ?? "").trim();
  return { entity: "approval", kind: "append", payload };
}
