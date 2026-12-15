// Purchase orders in the app (plan 6.1 П3; contracts §103): the rows of the replica with their
// lines, totals, received figures and approvals; who may do what (the matrix, by the role at the
// PO's site); the writes — a draft, its lines, Submit (as §78: a request and `submitted` over the
// site's threshold, straight to `approved` below it), Approve / Reject…, Back to draft, Mark sent,
// Receive… (one receipt per line into the line's storeroom, then the status — one `writeMany`),
// Mark received, Cancel, the invoice; the price a new line takes (the vendor's offer, else the
// part's own cost when the part names that vendor); the parts to reorder from this vendor (the
// server's auto-PO proposals of @lkup/schema); the quantity and the ids of a scanned empty box's
// Reorder (contracts §145); and the spend by vendor and by month (Reports).

import {
  type Actor,
  canWrite,
  type EtaLine,
  type HeldByPart,
  instantOf,
  isPoStatus,
  lineCost,
  moneyText,
  type OnOrderLine,
  PO_ON_ORDER_STATUSES,
  PO_ORDERED_STATUSES,
  type PoApprovalLine,
  type PoReceiveState,
  type PoStatus,
  type PoTotals,
  poApprovalOverOf,
  poNeedsApproval,
  poReceiveState,
  poRemaining,
  poTotal,
  poWaitingForApproval,
  type ReorderProposal,
  receivedByLine,
  reorderProposals,
  reorderQty,
  roleAt,
  roleAtLeast,
  switchedOff,
  ulid,
  unitPriceFits,
  wallOf,
} from "@lkup/schema";
import type { ReportTable } from "@lkup/schema/report-data";
import { derivedUlid, type EditableState, type EntityState, type LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import { movementWrite, type PartData, type PartRow } from "./parts.tsx";
import type { VendorPartRow } from "./vendor-parts.ts";
import type { VendorRow } from "./vendors.ts";

export interface PoRow {
  id: string;
  site_id: string;
  vendor_id: string;
  /** `PO-12`; null until the server numbers it. */
  number: string | null;
  status: PoStatus;
  expected_on: string | null;
  note: string | null;
  sent_at: number | null;
  /** «Drafted by the server» (contracts §103.8). */
  auto: boolean;
  invoice_no: string | null;
  invoice_amount: number | null;
  invoice_date: string | null;
  created_at: number;
  deleted: boolean;
}

export interface PoLineRow {
  id: string;
  site_id: string;
  purchase_order_id: string;
  part_id: string;
  storeroom_id: string;
  qty: number;
  unit_price: number | null;
  vendor_part_no: string | null;
  note: string | null;
  /** Contracts §122.2: the line's own GL code; null = the part's category's. */
  gl_code_id: string | null;
}

export interface PoApprovalRow extends PoApprovalLine {
  purchase_order_id: string;
  note: string | null;
  by: string;
}

/** A PO with what the screens show of it. */
export interface PoView extends PoRow {
  lines: PoLineRow[];
  totals: PoTotals;
  /** Line id → received (Σ of the live receipts naming it). */
  received: ReadonlyMap<string, number>;
  receiveState: PoReceiveState;
  /** Σ received × the line's price, to the cent. */
  receivedValue: number;
  approvals: PoApprovalRow[];
  /** Submitted and its latest approval row is a request (or none). */
  waiting: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function toPoRow(s: EditableState): PoRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    vendor_id: fieldString(s, "vendor_id") ?? "",
    number: fieldString(s, "number"),
    status: isPoStatus(s.fields.status) ? s.fields.status : "draft",
    expected_on: fieldString(s, "expected_on"),
    note: fieldString(s, "note"),
    sent_at: num(s.fields.sent_at),
    auto: s.fields.auto === true,
    invoice_no: fieldString(s, "invoice_no"),
    invoice_amount: num(s.fields.invoice_amount),
    invoice_date: fieldString(s, "invoice_date"),
    created_at: num(s.fields.created_at) ?? 0,
    deleted: s.fields.deleted_at != null,
  };
}

export function toPoLineRow(s: EditableState): PoLineRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    purchase_order_id: fieldString(s, "purchase_order_id") ?? "",
    part_id: fieldString(s, "part_id") ?? "",
    storeroom_id: fieldString(s, "storeroom_id") ?? "",
    qty: num(s.fields.qty) ?? 0,
    unit_price: num(s.fields.unit_price),
    vendor_part_no: fieldString(s, "vendor_part_no"),
    note: fieldString(s, "note"),
    gl_code_id: fieldString(s, "gl_code_id"),
  };
}

function liveRow(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** A receipt from a PO as the screens read it. */
export interface PoReceipt {
  id: string;
  po_line_id: string;
  site_id: string;
  delta: number;
  unit_cost_at: number | null;
  at: number;
}

/** The live receipts of the replica that name a PO line. */
export function poReceiptsOf(movements: readonly EntityState[]): PoReceipt[] {
  const out: PoReceipt[] = [];
  for (const m of movements) {
    if (!liveRow(m) || m.fields.reason !== "receipt") continue;
    const line = fieldString(m, "po_line_id");
    const delta = num(m.fields.delta);
    if (!line || delta === null) continue;
    out.push({
      id: m.entity_id,
      po_line_id: line,
      site_id: fieldString(m, "site_id") ?? "",
      delta,
      unit_cost_at: num(m.fields.unit_cost_at),
      at: num(m.fields.at) ?? 0,
    });
  }
  return out;
}

export interface PurchasingData {
  /** Every live PO with its lines, newest first (by number, then created). */
  all: PoView[];
  byId: ReadonlyMap<string, PoView>;
  /** Every live line, by id. */
  lineById: ReadonlyMap<string, PoLineRow>;
  /** Contracts §109.4: every line's PO (removed lines too), for a receipt's link. */
  poOfLine: ReadonlyMap<string, string>;
  receipts: PoReceipt[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Newest first: by number (PO-12 before PO-9), unnumbered (just made) first, then created. */
export function comparePoNewest(a: PoRow, b: PoRow): number {
  if (a.number && b.number)
    return collator.compare(b.number, a.number) || b.created_at - a.created_at;
  if (!a.number && b.number) return -1;
  if (a.number && !b.number) return 1;
  return b.created_at - a.created_at || (a.id < b.id ? 1 : -1);
}

/** The pure part of `usePurchasing`: rows → views. */
export function purchasingData(
  poStates: readonly EntityState[],
  lineStates: readonly EntityState[],
  approvalStates: readonly EntityState[],
  movementStates: readonly EntityState[],
): PurchasingData {
  const lines = new Map<string, PoLineRow[]>();
  const lineById = new Map<string, PoLineRow>();
  const poOfLine = new Map<string, string>();
  for (const s of lineStates) {
    if (s.cls !== "editable") continue;
    const po = fieldString(s, "purchase_order_id");
    if (po) poOfLine.set(s.entity_id, po);
    if (s.fields.deleted_at != null) continue;
    const row = toPoLineRow(s);
    lineById.set(row.id, row);
    lines.set(row.purchase_order_id, [...(lines.get(row.purchase_order_id) ?? []), row]);
  }
  const approvals = new Map<string, PoApprovalRow[]>();
  for (const s of approvalStates) {
    if (!liveRow(s) || s.cls !== "row") continue;
    const decision = s.fields.decision;
    if (decision !== "requested" && decision !== "approved" && decision !== "rejected") continue;
    const po = fieldString(s, "purchase_order_id") ?? "";
    approvals.set(po, [
      ...(approvals.get(po) ?? []),
      {
        id: s.entity_id,
        purchase_order_id: po,
        decision,
        amount: num(s.fields.amount),
        note: fieldString(s, "note"),
        by: fieldString(s, "by") ?? "",
        at: num(s.fields.at) ?? 0,
        hlc: s.hlc,
      },
    ]);
  }
  const receipts = poReceiptsOf(movementStates);
  const received = receivedByLine(
    receipts.map((r) => ({ po_line_id: r.po_line_id, reason: "receipt", delta: r.delta })),
  );
  const all: PoView[] = [];
  for (const s of poStates) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const row = toPoRow(s);
    const mine = (lines.get(row.id) ?? []).sort((a, b) => (a.id < b.id ? -1 : 1));
    const facts = (approvals.get(row.id) ?? []).sort((a, b) => a.at - b.at);
    const got = new Map<string, number>();
    let value = 0;
    for (const l of mine) {
      const q = received.get(l.id) ?? 0;
      if (q !== 0) got.set(l.id, q);
      if (l.unit_price !== null && q > 0) value += lineCost(q, l.unit_price);
    }
    all.push({
      ...row,
      lines: mine,
      totals: poTotal(mine),
      received: got,
      receiveState: poReceiveState(mine, got),
      receivedValue: Math.round(value * 100) / 100,
      approvals: facts,
      waiting: poWaitingForApproval(row.status, facts),
    });
  }
  all.sort(comparePoNewest);
  return { all, byId: new Map(all.map((p) => [p.id, p])), lineById, poOfLine, receipts };
}

/** The POs of the replica (the read matrix decides which: technicians and up of their sites). */
export function usePurchasing(): PurchasingData {
  const pos = useReplica("purchase_order");
  const lines = useReplica("purchase_order_line");
  const approvals = useReplica("po_approval");
  const movements = useReplica("inventory_movement");
  return useMemo(
    () => purchasingData(pos, lines, approvals, movements),
    [pos, lines, approvals, movements],
  );
}

// ----- who may do what (the matrix, by the role at the PO's site) -----

function poRowOf(po: PoRow): Record<string, unknown> {
  return {
    id: po.id,
    site_id: po.site_id,
    vendor_id: po.vendor_id,
    status: po.status,
    auto: po.auto,
  };
}

/** May this person start a draft at the site (a technician and up there)? */
export function mayDraftPo(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "purchase_order", "create", { site_id: siteId, status: "draft" }).ok;
}

/** May this person edit the PO now (its lines, its vendor, its note)? */
export function mayEditPo(actor: Actor | null, po: PoRow): boolean {
  if (!actor) return false;
  return canWrite(actor, "purchase_order", "update", poRowOf(po), { note: po.note }).ok;
}

/** May this person move the PO to `to` (the matrix; the edges are `PO_TRANSITIONS`)? */
export function mayMovePo(actor: Actor | null, po: PoRow, to: PoStatus): boolean {
  if (!actor) return false;
  return canWrite(actor, "purchase_order", "update", poRowOf(po), { status: to }).ok;
}

/**
 * May this person approve or reject a PO of this site (a manager or an admin there, unless their
 * custom role took the approval away — contracts §118.6)?
 */
export function mayDecidePo(actor: Actor | null, siteId: string): boolean {
  return (
    actor !== null &&
    roleAtLeast(roleAt(actor, siteId), "manager") &&
    !switchedOff(actor, "approve_purchase_orders", siteId)
  );
}

/**
 * May this person receive the PO's goods (a manager or an admin there)? Receive… writes a receipt
 * per line and the PO's status in one batch, so the matrix must allow both (contracts §118.6: a custom
 * role without `adjust_stock` or without `write_purchase_orders` does not see the button).
 */
export function mayReceivePo(actor: Actor | null, po: PoRow): boolean {
  if (!actor || !roleAtLeast(roleAt(actor, po.site_id), "manager")) return false;
  return (
    canWrite(actor, "inventory_movement", "append", { site_id: po.site_id, reason: "receipt" })
      .ok && canWrite(actor, "purchase_order", "update", poRowOf(po), { status: "received" }).ok
  );
}

/** May this person write the invoice (a manager or an admin at the PO's site)? */
export function mayInvoicePo(actor: Actor | null, po: PoRow): boolean {
  if (!actor) return false;
  return canWrite(actor, "purchase_order", "update", poRowOf(po), { invoice_no: null }).ok;
}

/** The site's PO approval threshold (contracts §103.4), or null: approvals off there. */
export function poThreshold(orgSettings: unknown, siteId: string): number | null {
  return poApprovalOverOf(orgSettings, siteId);
}

/** Whether the PO needs approval now, under the site's threshold. */
export function poNeedsApprovalNow(po: PoView, threshold: number | null): boolean {
  return poNeedsApproval(threshold, po.totals, po.approvals);
}

// ----- the writes -----

export interface PoDraftInput {
  site_id: string;
  vendor_id: string;
  expected_on?: string | null;
  note?: string | null;
}

/**
 * A new draft (contracts §103.1); its id is known before the write, so lines can follow. `id`
 * (contracts §145.3) is a derived id two phones propose alike; default a fresh `ulid()`.
 */
export function poCreateWrite(
  input: PoDraftInput,
  id: string = ulid(),
): LocalWrite & { entity_id: string } {
  const payload: Record<string, unknown> = {
    site_id: input.site_id,
    vendor_id: input.vendor_id,
    status: "draft",
  };
  if (input.expected_on) payload.expected_on = input.expected_on;
  if (input.note) payload.note = input.note;
  return { entity: "purchase_order", entity_id: id, kind: "create", payload };
}

export interface PoLineInput {
  part_id: string;
  storeroom_id: string;
  qty: number;
  unit_price: number | null;
  vendor_part_no?: string | null;
  note?: string | null;
  /** Contracts §122.2: an override of the part's GL code; omitted = inherit. */
  gl_code_id?: string | null;
}

/** A line of a draft (contracts §103.1); `id` as `poCreateWrite`'s (contracts §145.3). */
export function poLineCreateWrite(
  po: Pick<PoRow, "id" | "site_id">,
  input: PoLineInput,
  id: string = ulid(),
): LocalWrite {
  const payload: Record<string, unknown> = {
    site_id: po.site_id,
    purchase_order_id: po.id,
    part_id: input.part_id,
    storeroom_id: input.storeroom_id,
    qty: input.qty,
    unit_price: input.unit_price,
  };
  if (input.vendor_part_no) payload.vendor_part_no = input.vendor_part_no;
  if (input.note) payload.note = input.note;
  if (input.gl_code_id) payload.gl_code_id = input.gl_code_id;
  return { entity: "purchase_order_line", entity_id: id, kind: "create", payload };
}

export function poLineUpdateWrite(
  line: Pick<PoLineRow, "id">,
  patch: Partial<Pick<PoLineRow, "qty" | "unit_price" | "note" | "gl_code_id">>,
): LocalWrite {
  return { entity: "purchase_order_line", entity_id: line.id, kind: "update", payload: patch };
}

export function poLineDeleteWrite(line: Pick<PoLineRow, "id">): LocalWrite {
  return { entity: "purchase_order_line", entity_id: line.id, kind: "delete", payload: {} };
}

/** A status change; `sent` stamps `sent_at`. */
export function poStatusWrite(po: Pick<PoRow, "id">, to: PoStatus, now: number): LocalWrite {
  const payload: Record<string, unknown> = { status: to };
  if (to === "sent") payload.sent_at = now;
  return { entity: "purchase_order", entity_id: po.id, kind: "update", payload };
}

function approvalWrite(
  po: Pick<PoRow, "id" | "site_id">,
  decision: "requested" | "approved" | "rejected",
  extra: { amount?: number; note?: string },
): LocalWrite {
  return {
    entity: "po_approval",
    entity_id: ulid(),
    kind: "append",
    payload: { purchase_order_id: po.id, site_id: po.site_id, decision, ...extra },
  };
}

/**
 * Submit (contracts §103.4): over the site's threshold (or with a line without a price) a request
 * and `submitted`, one `writeMany`; below it straight to `approved` — nobody approves what needs
 * no approval.
 */
export function poSubmitWrites(po: PoView, threshold: number | null, now: number): LocalWrite[] {
  if (poNeedsApprovalNow(po, threshold)) {
    return [approvalWrite(po, "requested", {}), poStatusWrite(po, "submitted", now)];
  }
  return [poStatusWrite(po, "approved", now)];
}

/** Approve: the fact with the total the manager saw, then `approved` — one `writeMany`. */
export function poApproveWrites(po: PoView, now: number): LocalWrite[] {
  return [
    approvalWrite(po, "approved", { amount: po.totals.total }),
    poStatusWrite(po, "approved", now),
  ];
}

/** Reject…: the fact with the reason, then back to the draft — one `writeMany`. */
export function poRejectWrites(po: PoView, note: string, now: number): LocalWrite[] {
  return [approvalWrite(po, "rejected", { note }), poStatusWrite(po, "draft", now)];
}

export interface ReceiveLineInput {
  line: PoLineRow;
  qty: number;
}

/**
 * Receive… (contracts §103.6): a receipt per line into the line's storeroom (`unit_cost_at` the
 * line's price, the PO's number as the note, `over_receipt` when more than the rest of the line
 * arrives), then the PO's status — `received` when every line is in, else `partly_received`; one
 * `writeMany`. Lines with 0 are left out.
 */
export function poReceiveWrites(
  po: PoView,
  input: readonly ReceiveLineInput[],
  now: number,
): LocalWrite[] {
  const writes: LocalWrite[] = [];
  const after = new Map(po.received);
  for (const { line, qty } of input) {
    if (!(qty > 0)) continue;
    const rest = poRemaining(line.qty, po.received.get(line.id) ?? 0);
    const write = movementWrite({
      site_id: line.site_id,
      part_id: line.part_id,
      storeroom_id: line.storeroom_id,
      delta: qty,
      reason: "receipt",
      unit_cost_at: line.unit_price,
      note: po.number,
    });
    write.payload.po_line_id = line.id;
    if (qty > rest + 1e-9) write.payload.over_receipt = true;
    writes.push(write);
    after.set(line.id, (after.get(line.id) ?? 0) + qty);
  }
  if (writes.length === 0) return [];
  const full = poReceiveState(po.lines, after) === "full";
  const to: PoStatus = full ? "received" : "partly_received";
  if (to !== po.status) writes.push(poStatusWrite(po, to, now));
  return writes;
}

export interface InvoiceInput {
  invoice_no: string | null;
  invoice_amount: number | null;
  invoice_date: string | null;
}

export function poInvoiceWrite(po: Pick<PoRow, "id">, input: InvoiceInput): LocalWrite {
  return { entity: "purchase_order", entity_id: po.id, kind: "update", payload: { ...input } };
}

/** The typed amount of money: `""` = none (null), else ≥ 0 with at most two decimals. */
export function parseMoney(text: string): number | null | undefined {
  const s = text.trim().replace(/\s/g, "").replace(",", ".");
  if (s === "") return null;
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(s)) return undefined;
  const value = Number(s);
  return Number.isFinite(value) ? value : undefined;
}

/** The typed unit price: `""` = not known (null), else ≥ 0 with at most four decimals (§67.1). */
export function parseUnitPrice(text: string): number | null | undefined {
  const s = text.trim().replace(/\s/g, "").replace(",", ".");
  if (s === "") return null;
  if (!/^\d{1,12}(\.\d+)?$/.test(s)) return undefined;
  const value = Number(s);
  return Number.isFinite(value) && unitPriceFits(value) ? value : undefined;
}

// ----- the price of a new line and the parts to reorder -----

/**
 * The offer a new line of `part` takes from vendor `vendorId` at `siteId`: the vendor's live offer
 * of that site's scope, else its org-wide one; null when the vendor offers nothing.
 */
export function offerOf(
  offers: readonly VendorPartRow[],
  partId: string,
  vendorId: string,
  siteId: string,
): VendorPartRow | null {
  let orgWide: VendorPartRow | null = null;
  for (const o of offers) {
    if (o.deleted || o.part_id !== partId || o.vendor_id !== vendorId) continue;
    if (o.site_id === siteId) return o;
    if (o.site_id === null) orgWide = o;
  }
  return orgWide;
}

/** The price and the vendor's number a new line starts with (both editable on the form). */
export function linePriceOf(
  offers: readonly VendorPartRow[],
  part: Pick<PartRow, "id" | "unit_cost" | "vendor_id">,
  vendorId: string,
  siteId: string,
): { unit_price: number | null; vendor_part_no: string | null } {
  const offer = offerOf(offers, part.id, vendorId, siteId);
  if (offer) return { unit_price: offer.unit_price, vendor_part_no: offer.vendor_part_no };
  if (part.vendor_id === vendorId && part.unit_cost !== null && unitPriceFits(part.unit_cost))
    return { unit_price: part.unit_cost, vendor_part_no: null };
  return { unit_price: null, vendor_part_no: null };
}

/** What is still to come on the open POs of a site (the proposals' «on order»). */
export function onOrderOf(data: PurchasingData, siteId: string): OnOrderLine[] {
  const out: OnOrderLine[] = [];
  for (const po of data.all) {
    if (po.site_id !== siteId || !PO_ON_ORDER_STATUSES.has(po.status)) continue;
    for (const l of po.lines) {
      const remaining = poRemaining(l.qty, po.received.get(l.id) ?? 0);
      if (remaining > 0) out.push({ part_id: l.part_id, storeroom_id: l.storeroom_id, remaining });
    }
  }
  return out;
}

/**
 * The open lines of the live POs with what is still to come (contracts §109.2), for the ETA of a
 * reservation waiting for stock (`poEtaFor`).
 */
export function etaLinesOf(data: PurchasingData): EtaLine[] {
  const out: EtaLine[] = [];
  for (const po of data.all) {
    for (const l of po.lines) {
      const remaining = poRemaining(l.qty, po.received.get(l.id) ?? 0);
      if (remaining <= 0) continue;
      out.push({
        po_id: po.id,
        number: po.number,
        status: po.status,
        expected_on: po.expected_on,
        part_id: l.part_id,
        storeroom_id: l.storeroom_id,
        remaining,
      });
    }
  }
  return out;
}

/**
 * The reorder proposals of a site from this device's data (contracts §103.8, the server's rule):
 * available (on hand − what open work orders hold, §109.1, when `held` is given) + on order
 * against the storerooms' own limits and the site's, with the preferred offer or the part's own
 * vendor. Parts without a vendor come back with `vendor_id` null.
 */
export function siteProposals(
  partData: PartData,
  purchasing: PurchasingData,
  offers: readonly VendorPartRow[],
  vendors: ReadonlyMap<string, VendorRow>,
  siteId: string,
  held?: HeldByPart,
): ReorderProposal[] {
  const liveVendors = new Map<string, { id: string; site_id: string | null }>();
  for (const v of vendors.values()) if (!v.deleted) liveVendors.set(v.id, v);
  return reorderProposals({
    siteId,
    parts: partData.parts
      .filter((p) => !p.merged_into_id)
      .map((p) => ({
        id: p.id,
        site_id: p.site_id,
        min_qty: p.min_qty,
        max_qty: p.max_qty,
        unit: p.unit,
        unit_cost: p.unit_cost,
        vendor_id: p.vendor_id ?? null,
      })),
    rooms: partData.allStorerooms.map((r) => ({
      id: r.id,
      site_id: r.site_id,
      deleted: r.deleted === true,
    })),
    stock: partData.stock,
    siteLimits: partData.siteLimits,
    roomLimits: partData.roomLimits,
    offers: offers
      .filter((o) => !o.deleted)
      .map((o) => ({
        part_id: o.part_id,
        vendor_id: o.vendor_id,
        site_id: o.site_id,
        preferred: o.preferred,
        unit_price: o.unit_price,
        vendor_part_no: o.vendor_part_no,
        min_order_qty: o.min_order_qty,
      })),
    vendors: liveVendors,
    onOrder: onOrderOf(purchasing, siteId),
    ...(held ? { held } : {}),
  });
}

// ----- scan an empty box → Reorder (contracts §145) -----

/** Why a scanned empty box orders nothing (contracts §145.2). */
export type EmptyBoxWhy = "no_vendor" | "no_minimum" | "covered";

/** The line an empty box would order, or the reason it would not. */
export type EmptyBox = { proposal: ReorderProposal & { vendor_id: string } } | { why: EmptyBoxWhy };

/**
 * What the auto-PO would order were this box really empty (contracts §145.2): `siteProposals` of
 * the part with its stock in `storeroomId` set to 0, whatever the records say — back to the maximum
 * (else the minimum), plus what open work orders hold (`held`), raised to the offer's minimum order,
 * whole for a count unit, at the offer's price. The line is the act storeroom's; a room without a
 * limits row of its own takes the site's line into the default storeroom, never another room's
 * own-row line. No movement is written. Without a line: no vendor, no minimum to reorder to, or
 * the site's other storerooms hold enough.
 */
export function emptyBoxProposal(
  partData: PartData,
  purchasing: PurchasingData,
  offers: readonly VendorPartRow[],
  vendors: ReadonlyMap<string, VendorRow>,
  siteId: string,
  storeroomId: string,
  partId: string,
  held?: HeldByPart,
): EmptyBox {
  const part = partData.partById.get(partId);
  if (!part) return { why: "no_minimum" };
  const rooms = new Map(partData.stock.get(partId) ?? []);
  rooms.set(storeroomId, 0);
  const stock = new Map(partData.stock).set(partId, rooms);
  const mine = siteProposals(
    { ...partData, parts: [part], stock },
    purchasing,
    offers,
    vendors,
    siteId,
    held,
  ).filter((p) => p.part_id === partId);
  const def = partData.storeroomBySite.get(siteId);
  const hasOwnRow = (room: string) => partData.roomLimitsOf(partId, room) !== undefined;
  const own = mine.find((p) => p.storeroom_id === storeroomId);
  const siteLine =
    def && !hasOwnRow(storeroomId) && !hasOwnRow(def.id)
      ? mine.find((p) => p.storeroom_id === def.id)
      : undefined;
  const hit = own ?? siteLine;
  if (hit) {
    return hit.vendor_id === null
      ? { why: "no_vendor" }
      : { proposal: { ...hit, vendor_id: hit.vendor_id } };
  }
  const limits = partData.roomLimitsOf(partId, storeroomId) ?? partData.partAtSite(part, siteId);
  return { why: reorderQty(0, limits) === null ? "no_minimum" : "covered" };
}

/** The open line of a part at a site that still has something to come, with its PO (contracts §145.3). */
export interface OnOrderHit {
  po: PoView;
  /** What is still to come on the PO's lines of the part. */
  remaining: number;
}

/**
 * The PO that has this part on order at the site (a line with something still to come on a PO from
 * a draft to partly received): an ordered one before a draft, then the newest. Null = not on order.
 */
export function onOrderFor(
  data: PurchasingData,
  siteId: string,
  partId: string,
): OnOrderHit | null {
  const hits: OnOrderHit[] = [];
  for (const po of data.all) {
    if (po.site_id !== siteId || !PO_ON_ORDER_STATUSES.has(po.status)) continue;
    let remaining = 0;
    for (const l of po.lines) {
      if (l.part_id === partId) remaining += poRemaining(l.qty, po.received.get(l.id) ?? 0);
    }
    if (remaining > 0) hits.push({ po, remaining: Math.round(remaining * 1e6) / 1e6 });
  }
  const rank = (h: OnOrderHit) => (PO_ORDERED_STATUSES.has(h.po.status) ? 0 : 1);
  hits.sort((a, b) => rank(a) - rank(b) || comparePoNewest(a.po, b.po));
  return hits[0] ?? null;
}

/** The newest live draft of the site and the vendor on this device (a server draft too), or null. */
export function draftFor(data: PurchasingData, siteId: string, vendorId: string): PoView | null {
  return (
    data.all.find(
      (po) => po.site_id === siteId && po.vendor_id === vendorId && po.status === "draft",
    ) ?? null
  );
}

/** The site's calendar day of `now` (`YYYY-MM-DD`) and the instant it starts, as the server's `siteDay`. */
export function siteDayOf(now: number, zone: string): { day: string; start: number } {
  const w = wallOf(now, zone);
  const day = `${String(w.y).padStart(4, "0")}-${String(w.mo).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
  return { day, start: instantOf({ y: w.y, mo: w.mo, d: w.d, h: 0, mi: 0, s: 0, ms: 0 }, zone) };
}

/**
 * The ids a scanned Reorder proposes (contracts §145.3): the day's PO of the site and the vendor,
 * and the line of the part in the storeroom that day — derived, so two phones offline that tap the
 * same box the same day propose the same ones and the authority keeps the first.
 */
export async function scanReorderIds(
  siteId: string,
  vendorId: string,
  partId: string,
  storeroomId: string,
  now: number,
  zone: string,
): Promise<{ po: string; line: string }> {
  const { day, start } = siteDayOf(now, zone);
  return {
    po: await derivedUlid(start, `scan-po|${siteId}|${vendorId}|${day}`),
    line: await derivedUlid(start, `scan-reorder|${siteId}|${partId}|${storeroomId}|${day}`),
  };
}

/**
 * The writes of one scanned Reorder (contracts §145.4): the line on `draft` (the vendor's newest
 * draft of the site), or a new draft with the line — `poId` / `lineId` the ids to use. `auto` is
 * never written; `note` is the writer's «Empty box — scanned».
 */
export function scanReorderWrites(
  draft: Pick<PoRow, "id" | "site_id"> | null,
  proposal: ReorderProposal & { vendor_id: string },
  poId: string,
  lineId: string,
  note: string,
): LocalWrite[] {
  const po = draft ?? { id: poId, site_id: proposal.site_id };
  const writes: LocalWrite[] = [];
  if (!draft) {
    writes.push(poCreateWrite({ site_id: proposal.site_id, vendor_id: proposal.vendor_id }, poId));
  }
  writes.push(
    poLineCreateWrite(
      po,
      {
        part_id: proposal.part_id,
        storeroom_id: proposal.storeroom_id,
        qty: proposal.qty,
        unit_price: proposal.unit_price,
        vendor_part_no: proposal.vendor_part_no,
        note,
      },
      lineId,
    ),
  );
  return writes;
}

// ----- spend (contracts §103.10) -----

export interface SpendRow {
  key: string;
  label: string;
  /** Distinct POs the receipts came from. */
  pos: number;
  value: number;
}

export interface Spend {
  byVendor: SpendRow[];
  byMonth: SpendRow[];
  total: number;
  /** Receipts the value is based on. */
  receipts: number;
  /** Receipts without a price (counted as 0). */
  withoutPrice: number;
}

/**
 * The value received from POs in `[from, to)` at the sites of `sites` (contracts §103.10): Σ
 * delta × `unit_cost_at` of the live receipts naming a PO line, by the PO's vendor and by the
 * receipt's month on `zone`'s calendar (`YYYY-MM`). Vendors by value, months in order.
 */
export function spendOf(
  data: PurchasingData,
  from: number,
  to: number,
  sites: ReadonlySet<string>,
  zone: string,
  vendorName: (id: string) => string,
): Spend {
  const vendor = new Map<string, { value: number; pos: Set<string> }>();
  const month = new Map<string, { value: number; pos: Set<string> }>();
  const poOfLine = new Map<string, PoView>();
  for (const po of data.all) for (const l of po.lines) poOfLine.set(l.id, po);
  let total = 0;
  let receipts = 0;
  let withoutPrice = 0;
  for (const r of data.receipts) {
    if (r.at < from || r.at >= to || !sites.has(r.site_id)) continue;
    const po = poOfLine.get(r.po_line_id);
    if (!po) continue;
    receipts += 1;
    const value = r.unit_cost_at === null ? 0 : lineCost(r.delta, r.unit_cost_at);
    if (r.unit_cost_at === null) withoutPrice += 1;
    const w = wallOf(r.at, zone);
    const m = `${String(w.y).padStart(4, "0")}-${String(w.mo).padStart(2, "0")}`;
    for (const [map, key] of [
      [vendor, po.vendor_id],
      [month, m],
    ] as const) {
      const acc = map.get(key) ?? { value: 0, pos: new Set<string>() };
      acc.value = Math.round((acc.value + value) * 100) / 100;
      acc.pos.add(po.id);
      map.set(key, acc);
    }
    total = Math.round((total + value) * 100) / 100;
  }
  const rows = (
    map: Map<string, { value: number; pos: Set<string> }>,
    label: (k: string) => string,
  ) =>
    [...map].map(([key, acc]) => ({ key, label: label(key), pos: acc.pos.size, value: acc.value }));
  return {
    byVendor: rows(vendor, vendorName).sort(
      (a, b) => b.value - a.value || a.label.localeCompare(b.label),
    ),
    byMonth: rows(month, (k) => k).sort((a, b) => (a.key < b.key ? -1 : 1)),
    total,
    receipts,
    withoutPrice,
  };
}

/** A spend table (by vendor or by month) with a total line, as every report block's CSV. */
export function spendTable(
  rows: readonly SpendRow[],
  headers: { first: string; pos: string; value: string; total: string },
): ReportTable {
  const out = rows.map((r) => [r.label, String(r.pos), moneyText(r.value)]);
  if (rows.length > 0) {
    const value = rows.reduce((s, r) => Math.round((s + r.value) * 100) / 100, 0);
    out.push([headers.total, "", moneyText(value)]);
  }
  return { columns: [headers.first, headers.pos, headers.value], rows: out };
}
