// Purchase orders (contracts §103), checked on the authority only (plan 5.2), and the readers the
// web and the server share:
//   - `purchase_order`: a create is a draft (`po_create_draft`); the status moves by
//     `PO_TRANSITIONS` (`po_transition`); the site never changes (`po_site_fixed`); the vendor is
//     live and of the PO's site or org-wide (`po_vendor_scope`); the vendor changes and the PO is
//     deleted only as a draft (`po_not_draft`); `submitted` / `approved` need a live line
//     (`po_no_lines`); `approved` is refused while the PO needs approval (`po_approval_required`);
//     `cancelled` once a receipt names one of its lines (`po_cancel_received`).
//   - `purchase_order_line`: on the PO's site, with a part of that site or org-wide and a
//     storeroom of that site (`po_line_site`); one live line per PO, part and storeroom
//     (`po_line_duplicate`); created, changed and deleted only while the PO is a live draft
//     (`po_not_draft`).
//   - `po_approval`: on the PO's site (`po_approval_site_mismatch`), only while it is a draft or
//     submitted (`po_approval_too_late`).
//   - a receipt naming a PO line (`inventory_movement.po_line_id`): the line live with the
//     movement's part, storeroom and site (`po_receipt_mismatch`), its PO approved / sent / partly
//     received (`po_not_receivable`), never above the ordered quantity without `over_receipt`
//     (`po_over_receipt`). A retract copies its row and is not judged.
//   - a create refused `already_exists` is quiet (`quietDerivedCreateRefusal`, contracts §145.3):
//     two phones that scanned the same empty box offline propose the same derived ids.

import {
  isPoStatus,
  PO_RECEIVABLE_STATUSES,
  type PoApprovalDecision,
  type PoApprovalLine,
  type PoLineCostRef,
  type PoTotals,
  poApprovalOverOf,
  poNeedsApproval,
  poTotal,
  poTransitionAllowed,
} from "@lkup/schema";
import { entityFields, type Op } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const PO_CREATE_DRAFT = "po_create_draft";
export const PO_TRANSITION = "po_transition";
export const PO_SITE_FIXED = "po_site_fixed";
export const PO_VENDOR_SCOPE = "po_vendor_scope";
export const PO_NOT_DRAFT = "po_not_draft";
export const PO_NO_LINES = "po_no_lines";
export const PO_APPROVAL_REQUIRED = "po_approval_required";
export const PO_CANCEL_RECEIVED = "po_cancel_received";
export const PO_LINE_SITE = "po_line_site";
export const PO_LINE_DUPLICATE = "po_line_duplicate";
export const PO_APPROVAL_SITE_MISMATCH = "po_approval_site_mismatch";
export const PO_APPROVAL_TOO_LATE = "po_approval_too_late";
export const PO_RECEIPT_MISMATCH = "po_receipt_mismatch";
export const PO_NOT_RECEIVABLE = "po_not_receivable";
export const PO_OVER_RECEIPT = "po_over_receipt";

const DECISIONS: ReadonlySet<string> = new Set(["requested", "approved", "rejected"]);

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const isLive = (s: EntityState | undefined): s is EntityState & { cls: "editable" } =>
  s?.cls === "editable" && s.fields.deleted_at == null;

/** A live fact of its own: not cancelled, and not itself a retract row. */
function liveRow(s: EntityState): s is Extract<EntityState, { cls: "row" }> {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** The op's record after it: the current fields with the op's on top. */
function merged(op: Parameters<Invariant>[0]["op"], current: EntityState | undefined): Fields {
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return { ...now, ...entityFields(op.payload) };
}

/** Whether an update changes `key` (a create always does). */
function changes(
  op: Parameters<Invariant>[0]["op"],
  current: EntityState | undefined,
  key: string,
): boolean {
  if (op.kind === "create") return true;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return key in patch && (patch[key] ?? null) !== (now[key] ?? null);
}

// ----- readers -----

/** One live line of a PO as the rules read it. */
export interface PoLineState extends PoLineCostRef {
  id: string;
  part_id: string;
  storeroom_id: string;
}

/** The live lines of one PO. */
export function poLinesOf(scan: StateScan, poId: string): PoLineState[] {
  const out: PoLineState[] = [];
  for (const s of scan("purchase_order_line")) {
    if (!isLive(s) || s.fields.purchase_order_id !== poId) continue;
    out.push({
      id: s.entity_id,
      part_id: String(s.fields.part_id ?? ""),
      storeroom_id: String(s.fields.storeroom_id ?? ""),
      qty: num(s.fields.qty) ?? 0,
      unit_price: num(s.fields.unit_price),
    });
  }
  return out;
}

/** The live approval rows of one PO (any order). */
export function poApprovalLinesOf(scan: StateScan, poId: string): PoApprovalLine[] {
  const out: PoApprovalLine[] = [];
  for (const s of scan("po_approval")) {
    if (!liveRow(s) || s.fields.purchase_order_id !== poId) continue;
    const decision = s.fields.decision;
    if (typeof decision !== "string" || !DECISIONS.has(decision)) continue;
    out.push({
      id: s.entity_id,
      decision: decision as PoApprovalDecision,
      amount: num(s.fields.amount),
      at: num(s.fields.at) ?? 0,
      hlc: s.hlc,
    });
  }
  return out;
}

/** The site's PO approval threshold (`settings.purchasing[site].approval_over`), or null. */
export function poThresholdOf(scan: StateScan, siteId: string): number | null {
  for (const o of scan("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null)
      return poApprovalOverOf(o.fields.settings, siteId);
  }
  return null;
}

/** What the approval rule says about one PO now. */
export interface PoApprovalVerdict {
  threshold: number | null;
  totals: PoTotals;
  needed: boolean;
  rows: PoApprovalLine[];
}

export function poNeedsApprovalOf(
  scan: StateScan,
  poId: string,
  siteId: string,
): PoApprovalVerdict {
  const threshold = poThresholdOf(scan, siteId);
  const totals = poTotal(poLinesOf(scan, poId));
  const rows = poApprovalLinesOf(scan, poId);
  return { threshold, totals, needed: poNeedsApproval(threshold, totals, rows), rows };
}

/** Line id → Σ delta of the live receipts naming it, over state. */
export function poReceivedOf(scan: StateScan, lineIds?: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of scan("inventory_movement")) {
    if (!liveRow(s)) continue;
    const line = str(s.fields.po_line_id);
    if (!line || (lineIds && !lineIds.has(line))) continue;
    const delta = num(s.fields.delta);
    if (delta === null) continue;
    out.set(line, (out.get(line) ?? 0) + delta);
  }
  for (const [k, v] of out) out.set(k, Math.round(v * 1e6) / 1e6);
  return out;
}

// ----- purchase_order -----

/**
 * Contracts §103.1, §103.3: the PO's own rules — a draft at its create, the edges, the site fixed,
 * the vendor in reach and changed only in a draft, a delete only of a draft.
 */
export const purchaseOrderInvariant: Invariant = ({ op, current, lookup }) => {
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "delete") return (now.status ?? "draft") === "draft" ? null : PO_NOT_DRAFT;
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const record = merged(op, current);
  if (op.kind === "create") {
    if ((patch.status ?? "draft") !== "draft") return PO_CREATE_DRAFT;
  } else {
    if ("site_id" in patch && patch.site_id !== now.site_id) return PO_SITE_FIXED;
    if ("status" in patch && !poTransitionAllowed(now.status ?? "draft", patch.status)) {
      return PO_TRANSITION;
    }
  }
  if (changes(op, current, "vendor_id")) {
    if (op.kind === "update" && (now.status ?? "draft") !== "draft") return PO_NOT_DRAFT;
    const vendorId = str(record.vendor_id);
    const vendor = vendorId ? lookup("vendor", vendorId) : undefined;
    // A vendor not in state is the foreign-key invariant's.
    if (vendor?.cls === "editable") {
      if (vendor.fields.deleted_at != null) return PO_VENDOR_SCOPE;
      const site = vendor.fields.site_id ?? null;
      if (site !== null && site !== record.site_id) return PO_VENDOR_SCOPE;
    }
  }
  return null;
};

/**
 * Contracts §103.3–103.4: entering `submitted` / `approved` needs a live line; `approved` is
 * refused while the PO needs approval (judged on the state the op lands on); `cancelled` once a
 * live receipt names one of its lines.
 */
export const purchaseOrderStatusInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const to = patch.status;
  if (!isPoStatus(to) || to === now.status) return null;
  const lines = poLinesOf(scan, op.entity_id);
  if ((to === "submitted" || to === "approved") && lines.length === 0) return PO_NO_LINES;
  if (to === "approved") {
    const site = str(now.site_id);
    if (site && poNeedsApprovalOf(scan, op.entity_id, site).needed) return PO_APPROVAL_REQUIRED;
  }
  if (to === "cancelled") {
    const ids = new Set(lines.map((l) => l.id));
    // Deleted lines cannot be received into; only live ones can carry a receipt.
    for (const qty of poReceivedOf(scan, ids).values()) if (qty !== 0) return PO_CANCEL_RECEIVED;
  }
  return null;
};

// ----- purchase_order_line -----

/** Whether the PO `poId` is a live draft. A PO not in state is the foreign-key invariant's. */
function draftOrUnknown(lookup: StateLookup, poId: unknown): boolean {
  const id = str(poId);
  const po = id ? lookup("purchase_order", id) : undefined;
  if (po?.cls !== "editable") return true;
  return po.fields.deleted_at == null && (po.fields.status ?? "draft") === "draft";
}

/**
 * Contracts §103.1, §103.3: a line on its PO's site with a part of that site (or org-wide) and a
 * storeroom of that site; one live line per PO, part and storeroom; written only while the PO is a
 * live draft.
 */
export const purchaseOrderLineInvariant: Invariant = ({ op, current, lookup, scan }) => {
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "delete")
    return draftOrUnknown(lookup, now.purchase_order_id) ? null : PO_NOT_DRAFT;
  if (op.kind !== "create" && op.kind !== "update") return null;
  const record = merged(op, current);
  if (!draftOrUnknown(lookup, record.purchase_order_id)) return PO_NOT_DRAFT;
  if (op.kind === "update" && changes(op, current, "purchase_order_id")) return PO_LINE_SITE;
  if (record.deleted_at != null) return null;
  const keys = ["site_id", "part_id", "storeroom_id", "purchase_order_id"];
  if (op.kind === "update" && !keys.some((k) => changes(op, current, k))) return null;
  const po = lookup("purchase_order", String(record.purchase_order_id ?? ""));
  if (po?.cls === "editable" && po.fields.site_id !== record.site_id) return PO_LINE_SITE;
  const part = lookup("part", String(record.part_id ?? ""));
  if (part?.cls === "editable") {
    const site = part.fields.site_id ?? null;
    if (site !== null && site !== record.site_id) return PO_LINE_SITE;
  }
  const room = lookup("storeroom", String(record.storeroom_id ?? ""));
  if (room?.cls === "editable" && room.fields.site_id !== record.site_id) return PO_LINE_SITE;
  for (const s of scan("purchase_order_line")) {
    if (!isLive(s) || s.entity_id === op.entity_id) continue;
    if (
      s.fields.purchase_order_id === record.purchase_order_id &&
      s.fields.part_id === record.part_id &&
      s.fields.storeroom_id === record.storeroom_id
    ) {
      return PO_LINE_DUPLICATE;
    }
  }
  return null;
};

// ----- po_approval -----

/** Contracts §103.4: on the PO's site, only while it is a draft or submitted. */
export const poApprovalInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const poId = str(op.payload.purchase_order_id);
  const po = poId ? lookup("purchase_order", poId) : undefined;
  if (po?.cls !== "editable") return null;
  if (op.payload.site_id !== po.fields.site_id) return PO_APPROVAL_SITE_MISMATCH;
  const status = po.fields.status ?? "draft";
  return po.fields.deleted_at == null && (status === "draft" || status === "submitted")
    ? null
    : PO_APPROVAL_TOO_LATE;
};

// ----- a receipt from a PO -----

/**
 * Contracts §103.6: a receipt naming a PO line — the line live with the movement's part,
 * storeroom and site; its PO receivable; never above the ordered quantity unless the person
 * confirmed it (`over_receipt`). An unknown line is the foreign-key invariant's.
 */
export const poReceiptInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  const lineId = str(fields.po_line_id);
  if (!lineId) return null;
  const line = lookup("purchase_order_line", lineId);
  if (line?.cls !== "editable") return null;
  if (
    line.fields.deleted_at != null ||
    line.fields.part_id !== fields.part_id ||
    line.fields.storeroom_id !== fields.storeroom_id ||
    line.fields.site_id !== fields.site_id
  ) {
    return PO_RECEIPT_MISMATCH;
  }
  const po = lookup("purchase_order", String(line.fields.purchase_order_id ?? ""));
  if (
    po?.cls !== "editable" ||
    po.fields.deleted_at != null ||
    !isPoStatus(po.fields.status) ||
    !PO_RECEIVABLE_STATUSES.has(po.fields.status)
  ) {
    return PO_NOT_RECEIVABLE;
  }
  if (fields.over_receipt === true) return null;
  const ordered = num(line.fields.qty) ?? 0;
  const already = poReceivedOf(scan, new Set([lineId])).get(lineId) ?? 0;
  const delta = num(fields.delta) ?? 0;
  return Math.round((already + delta - ordered) * 1e6) > 0 ? PO_OVER_RECEIPT : null;
};

// ----- a scan-reorder create refused because another phone's came first -----

/**
 * Contracts §145.3: a `create` of a purchase order or a line refused `already_exists` is dropped
 * without asking (`quietRefusal` of both policies). Two phones that scanned the same empty box
 * offline propose the same derived ids; the authority keeps the first and the second is not a
 * problem for its person, the pull brings the first phone's line. Every other create of the two
 * entities has a random id (the auto-PO's ops are the instance's), so none is refused this way.
 */
export function quietDerivedCreateRefusal(op: Op, reason: string): boolean {
  return (
    op.kind === "create" &&
    reason === "already_exists" &&
    (op.entity === "purchase_order" || op.entity === "purchase_order_line")
  );
}
