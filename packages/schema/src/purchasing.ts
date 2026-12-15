// Purchase orders (plan 6.1 П3; contracts §103), pure, for the authority's invariants, the web
// (the list, the PO page, Receive…, «Add parts to reorder»), the server's rule (auto-PO, the
// received states) and the tests: the state machine, the total, the approval rule (§78's
// `needsApproval` with a per-site threshold), what each line received, and the reorder proposals.

import { latestDecision, needsApproval } from "./approvals.ts";
import { roundMoney } from "./labor.ts";
import { lineCost, unitPriceFits } from "./money.ts";
import { isCountUnit, reorderQty } from "./parts-stock.ts";
import { limitsAt, type SiteLimitsRow, siteLimitsIndex } from "./parts-tidy.ts";
import { type HeldByPart, heldIn, heldInRooms } from "./reservations.ts";
import {
  defaultStoreroomOf,
  isLiveMovement,
  type StockByPart,
  stockIn,
  stockInRooms,
} from "./stock.ts";
import { type PO_APPROVAL_DECISIONS, PO_STATUSES, type PoStatus } from "./tables/purchasing.ts";

export type PoApprovalDecision = (typeof PO_APPROVAL_DECISIONS)[number];

// ----- 103.3 the states -----

/** The edges of the purchase order's state machine (contracts §103.3). */
export const PO_TRANSITIONS: Readonly<Record<PoStatus, readonly PoStatus[]>> = {
  draft: ["submitted", "approved", "cancelled"],
  submitted: ["draft", "approved", "cancelled"],
  approved: ["draft", "sent", "partly_received", "received", "cancelled"],
  sent: ["partly_received", "received", "cancelled"],
  partly_received: ["received"],
  received: [],
  cancelled: [],
};

export function isPoStatus(value: unknown): value is PoStatus {
  return typeof value === "string" && (PO_STATUSES as readonly string[]).includes(value);
}

/** Whether `from → to` is an edge (the same status again is no move and always passes). */
export function poTransitionAllowed(from: unknown, to: unknown): boolean {
  if (from === to) return true;
  if (!isPoStatus(from) || !isPoStatus(to)) return false;
  return PO_TRANSITIONS[from].includes(to);
}

/** The statuses whose lines are still to come (contracts §103.8 «on order»). */
export const PO_ON_ORDER_STATUSES: ReadonlySet<PoStatus> = new Set([
  "draft",
  "submitted",
  "approved",
  "sent",
  "partly_received",
]);

/** The statuses a receipt may name a line of (contracts §103.6). */
export const PO_RECEIVABLE_STATUSES: ReadonlySet<PoStatus> = new Set([
  "approved",
  "sent",
  "partly_received",
]);

/** Contracts §103.5: the statuses a technician may find a PO in and move it between. */
export const PO_TECHNICIAN_FROM: ReadonlySet<PoStatus> = new Set(["draft", "submitted"]);
export const PO_TECHNICIAN_TO: ReadonlySet<PoStatus> = new Set([
  "draft",
  "submitted",
  "approved",
  "cancelled",
]);
/** Contracts §103.5: the fields a technician may write on a draft or submitted PO. */
export const PO_TECHNICIAN_FIELDS = [
  "vendor_id",
  "expected_on",
  "note",
  "status",
  "updated_at",
] as const;

// ----- 103.1 the total -----

/** What the total needs of a line. */
export interface PoLineCostRef {
  qty: number;
  unit_price: number | null;
}

/** A line's cost to the cent (§67.2); null without a price. */
export function poLineCost(line: PoLineCostRef): number | null {
  if (line.unit_price === null || !Number.isFinite(line.unit_price)) return null;
  if (!Number.isFinite(line.qty)) return null;
  return lineCost(line.qty, line.unit_price);
}

export interface PoTotals {
  /** Σ of the known line costs, to the cent. */
  total: number;
  /** Lines without a price (their cost unknown). */
  without_price: number;
}

/** The PO's total over its live lines (contracts §103.1). */
export function poTotal(lines: Iterable<PoLineCostRef>): PoTotals {
  let total = 0;
  let without = 0;
  for (const l of lines) {
    const cost = poLineCost(l);
    if (cost === null) without += 1;
    else total += cost;
  }
  return { total: roundMoney(total), without_price: without };
}

// ----- 103.4 approval -----

/** One live `po_approval` row as the rule reads it (the shape of §78's `ApprovalLine`). */
export interface PoApprovalLine {
  id: string;
  decision: PoApprovalDecision;
  amount: number | null;
  at: number;
  hlc?: string;
}

/**
 * Whether a PO needs approval (contracts §103.4): its site has a threshold (`threshold` not null)
 * and the total is above it or a line has no price, and the latest live decision is not an
 * `approved` whose amount covers the total.
 */
export function poNeedsApproval(
  threshold: number | null,
  totals: PoTotals,
  rows: Iterable<PoApprovalLine>,
): boolean {
  if (threshold === null) return false;
  const list = [...rows];
  if (totals.without_price === 0) return needsApproval(threshold, totals.total, list);
  const last = latestDecision(list);
  return !(
    last !== null &&
    last.decision === "approved" &&
    last.amount !== null &&
    roundMoney(last.amount) >= roundMoney(totals.total)
  );
}

/**
 * Whether a submitted PO waits for a manager (the list's «Waiting for approval»): `submitted` and
 * its latest approval row is a request (or there is none).
 */
export function poWaitingForApproval(status: unknown, rows: Iterable<PoApprovalLine>): boolean {
  if (status !== "submitted") return false;
  let last: PoApprovalLine | null = null;
  for (const r of rows) {
    const later =
      last === null ||
      (r.hlc !== undefined && last.hlc !== undefined && r.hlc !== last.hlc
        ? r.hlc > last.hlc
        : r.at > last.at || (r.at === last.at && r.id > last.id));
    if (later) last = r;
  }
  return last === null || last.decision === "requested";
}

// ----- 103.6 received -----

/** What the received figures need of a movement. */
export interface PoReceiptRef {
  po_line_id?: string | null;
  reason?: string;
  delta: number;
  retracts?: string | null;
  retracted_by?: string | null;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** Line id → Σ delta of the live receipts naming it (contracts §103.6). */
export function receivedByLine(movements: Iterable<PoReceiptRef>): Map<string, number> {
  const sums = new Map<string, number>();
  for (const m of movements) {
    const line = m.po_line_id;
    if (typeof line !== "string" || line === "") continue;
    if (m.reason !== undefined && m.reason !== "receipt") continue;
    if (!isLiveMovement({ part_id: "", storeroom_id: "", ...m })) continue;
    if (!Number.isFinite(m.delta)) continue;
    sums.set(line, (sums.get(line) ?? 0) + m.delta);
  }
  for (const [k, v] of sums) sums.set(k, tidy(v));
  return sums;
}

/** What is still to come on a line: `max(0, qty − received)`. */
export function poRemaining(qty: number, received: number): number {
  return Math.max(0, tidy(qty - received));
}

export type PoReceiveState = "none" | "partial" | "full";

/** How much of a PO's live lines arrived. A PO without lines is `none`. */
export function poReceiveState(
  lines: Iterable<{ id: string; qty: number }>,
  received: ReadonlyMap<string, number>,
): PoReceiveState {
  let any = false;
  let all = true;
  let count = 0;
  for (const l of lines) {
    count += 1;
    const got = received.get(l.id) ?? 0;
    if (got > 0) any = true;
    if (tidy(got - l.qty) < 0) all = false;
  }
  if (count === 0) return "none";
  if (all) return "full";
  return any ? "partial" : "none";
}

/**
 * The status the server keeps a PO at after receipts (contracts §103.8): every line received →
 * `received`; something received and the PO `approved` / `sent` → `partly_received`; null when it
 * stays (never backwards, never from draft, submitted, received or cancelled).
 */
export function poReceiveTarget(
  status: unknown,
  lines: Iterable<{ id: string; qty: number }>,
  received: ReadonlyMap<string, number>,
): PoStatus | null {
  if (status !== "approved" && status !== "sent" && status !== "partly_received") return null;
  const state = poReceiveState(lines, received);
  if (state === "full") return "received";
  if (state === "partial" && status !== "partly_received") return "partly_received";
  return null;
}

// ----- 103.8 the reorder proposals -----

/** A live, unmerged part as the proposals read it. */
export interface ProposalPart {
  id: string;
  /** Null = an org-wide part (§76). */
  site_id: string | null;
  min_qty: number | null;
  max_qty: number | null;
  unit: string | null;
  unit_cost: number | null;
  vendor_id: string | null;
}

/** A storeroom of the site; `deleted` ones still hold stock that counts at the site (§100.5). */
export interface ProposalRoom {
  id: string;
  site_id: string;
  deleted: boolean;
}

/** A live `part_storeroom_limits` row. */
export interface ProposalRoomLimits {
  part_id: string;
  storeroom_id: string;
  min_qty: number | null;
  max_qty: number | null;
}

/** A live offer (§101.1). */
export interface ProposalOffer {
  part_id: string;
  vendor_id: string;
  site_id: string | null;
  preferred: boolean;
  unit_price: number | null;
  vendor_part_no: string | null;
  min_order_qty: number | null;
}

/** A live vendor. */
export interface ProposalVendor {
  id: string;
  site_id: string | null;
}

/** A live line of an open PO of the site with what is still to come. */
export interface OnOrderLine {
  part_id: string;
  storeroom_id: string;
  remaining: number;
}

export interface ProposalInput {
  siteId: string;
  parts: readonly ProposalPart[];
  rooms: readonly ProposalRoom[];
  stock: StockByPart;
  siteLimits: readonly SiteLimitsRow[];
  roomLimits: readonly ProposalRoomLimits[];
  offers: readonly ProposalOffer[];
  vendors: ReadonlyMap<string, ProposalVendor>;
  onOrder: readonly OnOrderLine[];
  /**
   * Contracts §109.1: what the open work orders hold per part and storeroom (§105); the proposals
   * then read available (on hand − held) instead of on hand. Absent = nothing held.
   */
  held?: HeldByPart;
}

/** One line to order (contracts §103.8); `vendor_id` null = no vendor known (listed apart). */
export interface ReorderProposal {
  site_id: string;
  part_id: string;
  storeroom_id: string;
  vendor_id: string | null;
  qty: number;
  unit_price: number | null;
  vendor_part_no: string | null;
}

/**
 * The preferred offer of a part for a site (§101.4): the site's own preferred offer of a live
 * vendor in the site's reach, else the org-wide one; null without one.
 */
export function preferredOfferFor<O extends ProposalOffer>(
  offers: readonly O[],
  partId: string,
  siteId: string,
  vendors: ReadonlyMap<string, ProposalVendor>,
): O | null {
  let orgWide: O | null = null;
  for (const o of offers) {
    if (o.part_id !== partId || !o.preferred) continue;
    const v = vendors.get(o.vendor_id);
    if (!v || (v.site_id !== null && v.site_id !== siteId)) continue;
    if (o.site_id === siteId) return o;
    if (o.site_id === null && orgWide === null) orgWide = o;
  }
  return orgWide;
}

/** The quantity a vendor is asked for: a count unit whole, at least the minimum order. */
function orderQty(qty: number, unit: string | null, moq: number | null): number {
  let q = qty;
  if (moq !== null && Number.isFinite(moq) && moq > q) q = moq;
  if (isCountUnit(unit)) q = Math.ceil(q - 1e-9);
  return tidy(q);
}

/**
 * What a site should order (contracts §103.8, §109.1): (a) each storeroom with its own limits row,
 * against what is available in it (on hand − held by open work orders, §105) and what is on order
 * into it; (b) the site's limits against the site's available total and what is on order at the
 * site, into the default storeroom — unless that storeroom has its own row. The vendor is the preferred offer's (its price, number and minimum order), else the
 * part's own vendor at the part's unit cost, else none. Sorted by part, then storeroom.
 */
export function reorderProposals(input: ProposalInput): ReorderProposal[] {
  const site = input.siteId;
  const roomsOfSite = input.rooms.filter((r) => r.site_id === site);
  const liveRooms = roomsOfSite.filter((r) => !r.deleted);
  const liveRoomIds = new Set(liveRooms.map((r) => r.id));
  const allRoomIds = roomsOfSite.map((r) => r.id);
  const def = defaultStoreroomOf(liveRooms, site);
  const held: HeldByPart = input.held ?? new Map();
  const limitsIndex = siteLimitsIndex(input.siteLimits.filter((r) => r.site_id === site));
  const onRoom = new Map<string, number>();
  const onSite = new Map<string, number>();
  for (const l of input.onOrder) {
    if (!(l.remaining > 0)) continue;
    const key = `${l.part_id}|${l.storeroom_id}`;
    onRoom.set(key, (onRoom.get(key) ?? 0) + l.remaining);
    onSite.set(l.part_id, (onSite.get(l.part_id) ?? 0) + l.remaining);
  }
  const roomRows = new Map<string, ProposalRoomLimits[]>();
  for (const r of input.roomLimits) {
    if (!liveRoomIds.has(r.storeroom_id)) continue;
    const list = roomRows.get(r.part_id) ?? [];
    list.push(r);
    roomRows.set(r.part_id, list);
  }
  const out: ReorderProposal[] = [];
  const parts = [...input.parts]
    .filter((p) => p.site_id === null || p.site_id === site)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const p of parts) {
    const offer = preferredOfferFor(input.offers, p.id, site, input.vendors);
    let vendorId: string | null = null;
    let price: number | null = null;
    let vendorNo: string | null = null;
    let moq: number | null = null;
    if (offer) {
      vendorId = offer.vendor_id;
      price = offer.unit_price;
      vendorNo = offer.vendor_part_no;
      moq = offer.min_order_qty;
    } else if (p.vendor_id) {
      const v = input.vendors.get(p.vendor_id);
      if (v && (v.site_id === null || v.site_id === site)) {
        vendorId = v.id;
        price =
          p.unit_cost !== null && Number.isFinite(p.unit_cost) && unitPriceFits(p.unit_cost)
            ? p.unit_cost
            : null;
      }
    }
    const push = (room: string, qty: number) => {
      const q = orderQty(qty, p.unit, moq);
      if (!(q > 0)) return;
      out.push({
        site_id: site,
        part_id: p.id,
        storeroom_id: room,
        vendor_id: vendorId,
        qty: q,
        unit_price: price,
        vendor_part_no: vendorNo,
      });
      // What this proposal orders counts as on order for the site check below.
      onSite.set(p.id, (onSite.get(p.id) ?? 0) + q);
    };
    const own = [...(roomRows.get(p.id) ?? [])].sort((a, b) =>
      a.storeroom_id < b.storeroom_id ? -1 : 1,
    );
    for (const row of own) {
      const have =
        stockIn(input.stock, p.id, row.storeroom_id) -
        heldIn(held, p.id, row.storeroom_id) +
        (onRoom.get(`${p.id}|${row.storeroom_id}`) ?? 0);
      const qty = reorderQty(tidy(have), { min_qty: row.min_qty, max_qty: row.max_qty });
      if (qty !== null) push(row.storeroom_id, qty);
    }
    if (!def || own.some((r) => r.storeroom_id === def.id)) continue;
    const limits = limitsAt(
      { id: p.id, site_id: p.site_id, min_qty: p.min_qty, max_qty: p.max_qty },
      site,
      limitsIndex,
    );
    const have =
      stockInRooms(input.stock, p.id, allRoomIds) -
      heldInRooms(held, p.id, allRoomIds) +
      (onSite.get(p.id) ?? 0);
    const qty = reorderQty(tidy(have), limits);
    if (qty !== null) push(def.id, qty);
  }
  return out;
}

// ----- 109.2 the ETA of a reservation waiting for stock -----

/** The statuses whose open lines are ordered (a draft is not ordered yet). */
export const PO_ORDERED_STATUSES: ReadonlySet<PoStatus> = new Set([
  "submitted",
  "approved",
  "sent",
  "partly_received",
]);

/** An open PO line as the ETA reads it. */
export interface EtaLine {
  po_id: string;
  /** `PO-12`; null until the server numbers it. */
  number: string | null;
  status: PoStatus;
  /** `YYYY-MM-DD`, the delivery date the vendor gave; null = not said. */
  expected_on: string | null;
  part_id: string;
  storeroom_id: string;
  /** What is still to come on the line. */
  remaining: number;
}

export interface PoEta {
  /** `ordered`: a PO from `submitted` on; `draft`: only a draft names it. */
  kind: "ordered" | "draft";
  po_id: string;
  number: string | null;
  expected_on: string | null;
}

const etaCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function etaOrder(a: EtaLine, b: EtaLine): number {
  if (a.expected_on !== b.expected_on) {
    if (a.expected_on === null) return 1;
    if (b.expected_on === null) return -1;
    return a.expected_on < b.expected_on ? -1 : 1;
  }
  if (a.number !== b.number) {
    if (a.number === null) return 1;
    if (b.number === null) return -1;
    const c = etaCollator.compare(a.number, b.number);
    if (c !== 0) return c;
  }
  return a.po_id < b.po_id ? -1 : a.po_id > b.po_id ? 1 : 0;
}

/**
 * When a part may arrive in a storeroom (contracts §109.2): among the open lines of that part and
 * storeroom (something still to come), the ordered one with the earliest delivery date (a dated
 * line before an undated one, then by PO number, then id); without an ordered line the first
 * draft's; null when no PO names it.
 */
export function poEtaFor(
  partId: string,
  storeroomId: string,
  lines: Iterable<EtaLine>,
): PoEta | null {
  const ordered: EtaLine[] = [];
  const drafts: EtaLine[] = [];
  for (const l of lines) {
    if (l.part_id !== partId || l.storeroom_id !== storeroomId || !(l.remaining > 0)) continue;
    if (PO_ORDERED_STATUSES.has(l.status)) ordered.push(l);
    else if (l.status === "draft") drafts.push(l);
  }
  const pick = (list: EtaLine[]) => [...list].sort(etaOrder)[0];
  const best = pick(ordered);
  if (best) {
    return {
      kind: "ordered",
      po_id: best.po_id,
      number: best.number,
      expected_on: best.expected_on,
    };
  }
  const draft = pick(drafts);
  return draft
    ? { kind: "draft", po_id: draft.po_id, number: draft.number, expected_on: draft.expected_on }
    : null;
}
