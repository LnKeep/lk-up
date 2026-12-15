// The purchasing notices (contracts §110.2–110.3, §114.1; §103 left them out). Pure, called by
// `Notifier.onAccepted` beside `rulesFor` right after the authority accepted an op (never for
// replays or recovery; the actor and the system are dropped there):
//   - a `po_approval` append with `decision: requested` (Submit over the site's threshold, §103.4)
//     tells every manager and admin **at the PO's site** (`siteLeads`, the role at the site via
//     `roleAt` — exactly who may approve it) that it waits: `po_approval_requested`;
//   - a `purchase_order` create with `auto: true` (only the server writes it, the auto-PO of
//     §103.8) tells the same people that the server drafted it: `po_drafted`, one per PO — the
//     lines a later run adds to the day's draft are line creates and tell nobody;
//   - a `po_approval` append with `decision: approved` / `rejected` tells **the person who asked**
//     (the `by` of the latest live request before the decision, as §78.4's rule finds it) what a
//     manager decided: `po_approved`, or `po_rejected` with the manager's note as `reason`. Nobody
//     else is told — the leads made the decision or saw the request, the asker only sees the status.
//
// Ids derive from the approval's op id (a request or a decision) or from the PO's id (a draft)
// and the recipient, so a second runner that proposes the very same op gets `op_id_reused` from
// the authority and nobody is told twice.

import type { NotificationParams } from "@lkup/schema";
import type { AcceptedOp, AppendRow, EditableState, EntityState } from "@lkup/sync";
import { actorBy, type NotificationDraft, type RuleContext, siteLeads } from "./notify-rules.ts";
import { derivedUlid } from "./pm.ts";

type Fields = Record<string, unknown>;

function liveEditable(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

function str(fields: Fields | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function num(fields: Fields | undefined, key: string): number | null {
  const v = fields?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The ids of one person's notice that the approval request of op `opId` waits (§110.2). */
export function poApprovalNoticeIds(
  opId: string,
  personId: string,
  at: number,
): { notification: string; op: string } {
  const key = `po-approval|${opId}`;
  return {
    notification: derivedUlid(at, `${key}|notify|${personId}`),
    op: derivedUlid(at, `${key}|notify_op|${personId}`),
  };
}

/** The ids of the notice to `personId` that the approval of op `opId` decided its PO (§114.1). */
export function poDecisionNoticeIds(
  opId: string,
  personId: string,
  at: number,
): { notification: string; op: string } {
  const key = `po-decision|${opId}`;
  return {
    notification: derivedUlid(at, `${key}|notify|${personId}`),
    op: derivedUlid(at, `${key}|notify_op|${personId}`),
  };
}

/** The ids of one person's notice that the server drafted PO `poId` (§110.3). */
export function poDraftedIds(
  poId: string,
  personId: string,
  createdAt: number,
): { notification: string; op: string } {
  const key = `po-drafted|${poId}|${personId}`;
  return { notification: derivedUlid(createdAt, key), op: derivedUlid(createdAt, `${key}|op`) };
}

/** The PO's number and its vendor's name (null when the vendor is unknown here). */
function poParams(ctx: Pick<RuleContext, "get">, po: EditableState): NotificationParams {
  const vendorId = str(po.fields, "vendor_id");
  const vendor = vendorId ? ctx.get("vendor", vendorId) : undefined;
  return {
    number: str(po.fields, "number"),
    vendor: vendor?.cls === "editable" ? str(vendor.fields, "name") : null,
  };
}

/**
 * Contracts §110.2: an accepted `po_approval` append asking to approve a live PO → one
 * `po_approval_requested` per lead of the PO's site (the asker is dropped by `rulesFor`).
 */
export function poApprovalDrafts(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append" || op.payload.decision !== "requested") return [];
  const poId = str(op.payload, "purchase_order_id");
  const po = poId ? ctx.get("purchase_order", poId) : undefined;
  if (!poId || !liveEditable(po)) return [];
  const site = str(po.fields, "site_id");
  if (!site) return [];
  const at = num(op.payload, "at") ?? 0;
  const params: NotificationParams = { ...poParams(ctx, po), ...actorBy(ctx, op.actor_id) };
  return siteLeads(ctx, site, "approve_purchase_orders").map((person_id) => {
    const ids = poApprovalNoticeIds(op.op_id, person_id, at);
    return {
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "po_approval_requested",
      entity: "purchase_order",
      entity_id: poId,
      params,
    };
  });
}

type LiveRow = AppendRow;

function liveRow(state: EntityState): state is LiveRow {
  return state.cls === "row" && state.retracted_by === null && state.fields.retracts == null;
}

/**
 * The person who asked for the approval `op` decides: the `by` of the latest live `requested` row
 * of the PO whose HLC is before the decision's (causal order, whatever the devices' clocks say), so
 * a second request after a Reject… names whoever asked the second time. Null when nobody asked.
 */
function askerBefore(ctx: Pick<RuleContext, "scan">, poId: string, hlc: string): string | null {
  let best: LiveRow | null = null;
  for (const s of ctx.scan("po_approval")) {
    if (!liveRow(s) || s.fields.purchase_order_id !== poId || s.fields.decision !== "requested") {
      continue;
    }
    // HLCs are fixed width: text order is clock order.
    if (s.hlc >= hlc) continue;
    if (best === null || s.hlc > best.hlc) best = s;
  }
  return best ? (str(best.fields, "by") ?? best.actor_id) : null;
}

/**
 * Contracts §114.1: an accepted `po_approval` append that approves or rejects a live PO → one
 * `po_approved` / `po_rejected` to the person who asked (`rulesFor`'s filter drops them when they
 * decided it themselves, and the gone). Params: `number`, `vendor`, `by` (the manager, see 110.5)
 * and, for a rejection, `reason` (the manager's note). A PO nobody asked about (a manager's own
 * approval straight from the draft) tells nobody.
 */
export function poDecisionDrafts(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "append") return [];
  const decision = op.payload.decision;
  if (decision !== "approved" && decision !== "rejected") return [];
  const poId = str(op.payload, "purchase_order_id");
  const po = poId ? ctx.get("purchase_order", poId) : undefined;
  if (!poId || !liveEditable(po)) return [];
  const asker = askerBefore(ctx, poId, op.hlc);
  if (!asker) return [];
  const at = num(op.payload, "at") ?? 0;
  const params: NotificationParams = { ...poParams(ctx, po), ...actorBy(ctx, op.actor_id) };
  if (decision === "rejected") params.reason = str(op.payload, "note");
  const ids = poDecisionNoticeIds(op.op_id, asker, at);
  return [
    {
      id: ids.notification,
      op_id: ids.op,
      person_id: asker,
      kind: decision === "approved" ? "po_approved" : "po_rejected",
      entity: "purchase_order",
      entity_id: poId,
      params,
    },
  ];
}

/**
 * Contracts §110.3: an accepted `purchase_order` create with `auto: true` (the server's draft) →
 * one `po_drafted` per lead of its site. A manual PO tells nobody.
 */
export function poDraftedDrafts(op: AcceptedOp, ctx: RuleContext): NotificationDraft[] {
  if (op.kind !== "create" || op.payload.auto !== true) return [];
  const po = ctx.get("purchase_order", op.entity_id);
  if (!liveEditable(po) || po.fields.auto !== true) return [];
  const site = str(po.fields, "site_id");
  if (!site) return [];
  const createdAt = num(po.fields, "created_at") ?? 0;
  const params = poParams(ctx, po);
  return siteLeads(ctx, site).map((person_id) => {
    const ids = poDraftedIds(op.entity_id, person_id, createdAt);
    return {
      id: ids.notification,
      op_id: ids.op,
      person_id,
      kind: "po_drafted",
      entity: "purchase_order",
      entity_id: op.entity_id,
      params,
    };
  });
}
