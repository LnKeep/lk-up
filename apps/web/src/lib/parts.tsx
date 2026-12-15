// What the parts screens share (plan 4.2, 4.4; contracts §35): rows read from the replica (the
// catalog, the storerooms, what fits where, the movements), the stock from the pure module of
// @lkup/schema over the live movements, the lamp against the minimum, the wording of the movement
// reasons, the manager gate, and the writes — a movement is one `inventory_movement` append,
// `unit_cost_at` the part's cost at that moment (the server never rewrites history).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  type Actor,
  canWrite,
  DEFAULT_PART_UNIT,
  defaultStoreroomOf,
  isCountUnit,
  lastMovementByPart,
  limitsAt,
  lineCost,
  type MovementReason,
  type Role,
  readsLikeTechnician,
  roleAt,
  roleAtLeast,
  type SiteLimitsRow,
  type StockByPart,
  type StockLevel,
  siteLimitsIndex,
  siteRoleGroups,
  stockByPart,
  stockIn,
  stockLevel,
  stockOf,
  storeroomsInOrder,
  switchedOff,
  unitPriceDecimals,
} from "@lkup/schema";
import { isMovementReason } from "@lkup/schema/report-data";
import type { AppendRow, EditableState, EntityState, LocalWrite } from "@lkup/sync";
import { EmptyState, type LampState, StatusBadge } from "@lkup/ui";
import { type ReactNode, useMemo } from "react";
import { Link } from "react-router";
import { atLeast } from "../pages/settings/shared.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, useReplica, useRole } from "../sync/replica.ts";
import { codeKey } from "./asset-qr.ts";
import { fold } from "./asset-tree.ts";
import { usePartsEnabled } from "./modules.ts";
import { type SearchDoc, searchDocs } from "./search.ts";

// Lives in @lkup/schema (contracts §91.3); kept here by name.
export { isMovementReason };

export interface PartRow {
  id: string;
  /** Null: an org-wide part (contracts §76.1) — one record for every site, its stock per site. */
  site_id: string | null;
  code: string | null;
  name: string;
  description: string | null;
  manufacturer: string | null;
  manufacturer_part_no: string | null;
  unit: string;
  unit_cost: number | null;
  min_qty: number | null;
  /** Contracts §72.1: the stock to order up to; null = none. */
  max_qty: number | null;
  bin: string | null;
  category_id: string | null;
  photo_blob_sha: string | null;
  /** Contracts §84.3: the vendor; absent in rows built before. */
  vendor_id?: string | null;
  /** Contracts §94.2: the part this one was merged into; absent in rows built before. */
  merged_into_id?: string | null;
}

/** Contracts §94.1: an org-wide part's minimum and maximum at one site (a live row). */
export interface PartSiteLimitsRow extends SiteLimitsRow {
  id: string;
}

export interface StoreroomRow {
  id: string;
  site_id: string;
  name: string;
  code: string;
  /** Contracts §100.1: a location of the site; null = not said (absent in rows built before). */
  location_id?: string | null;
  /** Contracts §100.2: removed (soft-deleted); a late movement into it still counts. */
  deleted?: boolean;
}

/** Contracts §100.5: a part's minimum and maximum in one storeroom (a live row). */
export interface PartRoomLimitsRow {
  id: string;
  site_id: string;
  part_id: string;
  storeroom_id: string;
  min_qty: number | null;
  max_qty: number | null;
}

export interface CompatRow {
  id: string;
  site_id: string;
  part_id: string;
  asset_id: string;
  note: string | null;
  /** Contracts §80.1: the machine's BOM quantity in the part's unit; null = it only fits. */
  qty: number | null;
}

export interface MovementRow {
  id: string;
  site_id: string;
  part_id: string;
  storeroom_id: string;
  delta: number;
  reason: MovementReason;
  work_order_id: string | null;
  note: string | null;
  unit_cost_at: number | null;
  by: string;
  at: number;
  /** The row this one corrects (a retract row), or null. */
  retracts: string | null;
  /** The retract row that cancelled this one, or null. */
  retracted_by: string | null;
  /** Contracts §100.4: the transfer a `transfer` row is a half of; null otherwise. */
  transfer_id?: string | null;
  /** Contracts §104.5: the count session whose close wrote a `count` row; null otherwise. */
  count_id?: string | null;
  /** Contracts §103.6, §109.4: the PO line a receipt is for; null otherwise. */
  po_line_id?: string | null;
}

/** A light reference for the scan resolver: the id and the code of a live part. */
export interface PartRef {
  id: string;
  code: string | null;
  /** Contracts §139.1: the manufacturer's part number — the vendor's barcode on the box. */
  mpn?: string | null;
  /**
   * Contracts §94.2: a removed duplicate's label leads to the part it was merged into (set only
   * on such a ref; a typed code never finds it).
   */
  merged_into?: string | null;
}

function fieldNumber(s: EntityState, key: string): number | null {
  const value = s.fields[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function toPartRow(s: EditableState): PartRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    code: fieldString(s, "code"),
    name: fieldString(s, "name") ?? "",
    description: fieldString(s, "description"),
    manufacturer: fieldString(s, "manufacturer"),
    manufacturer_part_no: fieldString(s, "manufacturer_part_no"),
    unit: fieldString(s, "unit") ?? DEFAULT_PART_UNIT,
    unit_cost: fieldNumber(s, "unit_cost"),
    min_qty: fieldNumber(s, "min_qty"),
    max_qty: fieldNumber(s, "max_qty"),
    bin: fieldString(s, "bin"),
    category_id: fieldString(s, "category_id"),
    photo_blob_sha: fieldString(s, "photo_blob_sha"),
    vendor_id: fieldString(s, "vendor_id"),
    merged_into_id: fieldString(s, "merged_into_id"),
  };
}

export function toSiteLimitsRow(s: EditableState): PartSiteLimitsRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    part_id: fieldString(s, "part_id") ?? "",
    min_qty: fieldNumber(s, "min_qty"),
    max_qty: fieldNumber(s, "max_qty"),
  };
}

export function toStoreroomRow(s: EditableState): StoreroomRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    name: fieldString(s, "name") ?? "Storeroom",
    code: fieldString(s, "code") ?? "MAIN",
    location_id: fieldString(s, "location_id"),
    deleted: Boolean(s.fields.deleted_at),
  };
}

export function toRoomLimitsRow(s: EditableState): PartRoomLimitsRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    part_id: fieldString(s, "part_id") ?? "",
    storeroom_id: fieldString(s, "storeroom_id") ?? "",
    min_qty: fieldNumber(s, "min_qty"),
    max_qty: fieldNumber(s, "max_qty"),
  };
}

export function toCompatRow(s: EditableState): CompatRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    part_id: fieldString(s, "part_id") ?? "",
    asset_id: fieldString(s, "asset_id") ?? "",
    note: fieldString(s, "note"),
    qty: fieldNumber(s, "qty"),
  };
}

export function toMovementRow(r: AppendRow): MovementRow {
  return {
    id: r.entity_id,
    site_id: fieldString(r, "site_id") ?? "",
    part_id: fieldString(r, "part_id") ?? "",
    storeroom_id: fieldString(r, "storeroom_id") ?? "",
    delta: fieldNumber(r, "delta") ?? 0,
    reason: isMovementReason(r.fields.reason) ? r.fields.reason : "adjustment",
    work_order_id: fieldString(r, "work_order_id"),
    note: fieldString(r, "note"),
    unit_cost_at: fieldNumber(r, "unit_cost_at"),
    by: fieldString(r, "by") ?? "",
    at: fieldNumber(r, "at") ?? 0,
    retracts: fieldString(r, "retracts"),
    retracted_by: r.retracted_by,
    transfer_id: fieldString(r, "transfer_id"),
    count_id: fieldString(r, "count_id"),
    po_line_id: fieldString(r, "po_line_id"),
  };
}

/** True for a movement that counts: neither a retract row nor one a retract cancelled. */
export function isLiveMovementRow(m: MovementRow): boolean {
  return m.retracts === null && m.retracted_by === null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** By code (numeric: P-0002 before P-0010), parts without one last, then by name. */
export function compareParts(a: PartRow, b: PartRow): number {
  if (a.code && b.code) return collator.compare(a.code, b.code) || collator.compare(a.name, b.name);
  if (a.code) return -1;
  if (b.code) return 1;
  return collator.compare(a.name, b.name) || (a.id < b.id ? -1 : 1);
}

/** Oldest first (the running stock is summed in this order). */
export function compareMovements(a: MovementRow, b: MovementRow): number {
  return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const partDocCache = new WeakMap<PartRow, SearchDoc>();

/** A part as the device search sees it (the fields of `partDocs`, contracts §72.4). */
function partSearchDoc(p: PartRow): SearchDoc {
  let doc = partDocCache.get(p);
  if (!doc) {
    const field = (name: string, text: string | null, code = false) =>
      text === null || text.trim() === "" ? [] : [{ name, text, ...(code ? { code } : {}) }];
    doc = {
      group: "parts",
      id: p.id,
      href: `/parts/${p.id}`,
      lead: p.code,
      title: p.name,
      meta: null,
      fields: [
        ...field("code", p.code, true),
        ...field("name", p.name),
        ...field("manufacturer_part_no", p.manufacturer_part_no, true),
        ...field("bin", p.bin, true),
        ...field("manufacturer", p.manufacturer),
        ...field("description", p.description),
      ],
    };
    partDocCache.set(p, doc);
  }
  return doc;
}

/**
 * Search over code, name, manufacturer part number, manufacturer and bin (any case or accents),
 * as before — a part whose text holds the query — and, contracts §72.4, the device search's
 * rules on top: a code with or without its dashes (`6204 2rs` ≡ `6204-2RS`) and the fuzzy
 * fallback for a word that matches nothing (`berring`), the description included. Order: an
 * exact code first, then the plain matches in the catalog order, then the rest best first.
 */
export function searchParts(parts: readonly PartRow[], query: string): PartRow[] {
  const q = fold(query.trim());
  if (q === "") return [...parts].sort(compareParts);
  const plain = parts
    .filter((p) =>
      [p.code, p.name, p.manufacturer_part_no, p.manufacturer, p.bin].some(
        (v) => v !== null && fold(v).includes(q),
      ),
    )
    .sort(compareParts);
  const byId = new Map(parts.map((p) => [p.id, p]));
  const hits = searchDocs(parts.map(partSearchDoc), query);
  const out: PartRow[] = [];
  const taken = new Set<string>();
  const add = (p: PartRow | undefined) => {
    if (!p || taken.has(p.id)) return;
    taken.add(p.id);
    out.push(p);
  };
  for (const h of hits) if (h.rank >= 3) add(byId.get(h.doc.id));
  for (const p of plain) add(p);
  for (const h of hits) add(byId.get(h.doc.id));
  return out;
}

export interface PartData {
  parts: PartRow[];
  /** Every part, soft-deleted ones included (codes stay taken). */
  allParts: Array<PartRow & { deleted: boolean }>;
  partById: Map<string, PartRow>;
  /** The live storerooms. */
  storerooms: StoreroomRow[];
  /** Every storeroom, removed ones too (`deleted`): a late movement into one still counts. */
  allStorerooms: StoreroomRow[];
  /**
   * The **default** storeroom of each site (contracts §100.1: its live storeroom with the greatest
   * id — the one phones ≤ build 22 take); receipts, adjustments and issues go there unless the
   * person picks another.
   */
  storeroomBySite: Map<string, StoreroomRow>;
  /** Contracts §100.6: a site's live storerooms for a picker, the default first, then by name. */
  roomsOfSite(siteId: string): StoreroomRow[];
  /** Contracts §100.5: a part's on-hand in one storeroom; 0 when it never moved there. */
  stockIn(partId: string, storeroomId: string): number;
  /** Contracts §100.5: the live limit rows of parts in storerooms. */
  roomLimits: PartRoomLimitsRow[];
  /** The live limits row of a part in a storeroom, or undefined (no row = no limits there). */
  roomLimitsOf(partId: string, storeroomId: string): PartRoomLimitsRow | undefined;
  /** Live compatibility rows. */
  compat: CompatRow[];
  /** Every movement row, retracted ones and retract rows included (the list strikes them out). */
  movements: MovementRow[];
  stock: StockByPart;
  /** The stock of a part over the site's storerooms; 0 when it never moved. */
  stockOf(partId: string): number;
  /** Contracts §72.2: the time of each part's latest live movement (absent = never moved). */
  lastMovement: Map<string, number>;
  /** The site of each storeroom (contracts §76: an org-wide part's stock is per site). */
  storeroomSite: Map<string, string>;
  /**
   * Contracts §76.1: a part's stock at one site — an org-wide part's in that site's storeroom, a
   * site's part all of it (its storeroom is its site's); `null` = every storeroom summed.
   */
  stockAt(partId: string, siteId: string | null): number;
  /** Contracts §76.5: an org-wide part's stock per site this device holds (site → quantity). */
  stockBySite(partId: string): Map<string, number>;
  /** The latest live movement of a part at one site (`null` = anywhere), or null when none. */
  lastMovementAt(partId: string, siteId: string | null): number | null;
  /** Contracts §94.1: the live limit rows of org-wide parts, one per part and site. */
  siteLimits: PartSiteLimitsRow[];
  /** The live limits row of a part at a site, or undefined. */
  siteLimitsOf(partId: string, siteId: string): PartSiteLimitsRow | undefined;
  /**
   * Contracts §94.1: the part as it stands at a site — an org-wide part with that site's minimum
   * and maximum when the site has its own (the same object otherwise; `null` = summed, its own).
   */
  partAtSite(part: PartRow, siteId: string | null): PartRow;
}

/** Whether a part is org-wide (contracts §76.1: `site_id` null). */
export function isOrgWide(part: Pick<PartRow, "site_id">): boolean {
  return part.site_id === null;
}

/** The «All sites» chip of an org-wide part (contracts §76.5): lists, pickers, the part page. */
export function OrgWideChip() {
  return (
    <StatusBadge className="part__org-wide" data-testid="part-org-wide">
      <Trans>All sites</Trans>
    </StatusBadge>
  );
}

/** The parts, storerooms, compatibility and movements of the replica's view, with the stock. */
export function usePartData(): PartData {
  const partStates = useReplica("part");
  // Contracts §100.5: removed storerooms too — their stock still counts at their site.
  const storeroomStates = useReplica("storeroom");
  const compatStates = useLive("part_compatibility");
  const movementStates = useReplica("inventory_movement");
  const limitStates = useLive("part_site_limits");
  const roomLimitStates = useLive("part_storeroom_limits");
  return useMemo(() => {
    const allParts: Array<PartRow & { deleted: boolean }> = [];
    for (const s of partStates) {
      if (s.cls !== "editable") continue;
      allParts.push({ ...toPartRow(s), deleted: Boolean(s.fields.deleted_at) });
    }
    const parts = allParts.filter((p) => !p.deleted).sort(compareParts);
    const allStorerooms: StoreroomRow[] = [];
    for (const s of storeroomStates)
      if (s.cls === "editable") allStorerooms.push(toStoreroomRow(s));
    const storerooms = allStorerooms.filter((r) => !r.deleted);
    const storeroomBySite = new Map<string, StoreroomRow>();
    for (const r of storerooms) {
      const def = defaultStoreroomOf(storerooms, r.site_id);
      if (def) storeroomBySite.set(r.site_id, def);
    }
    const roomsBySite = new Map<string, StoreroomRow[]>();
    const roomsOfSite = (siteId: string): StoreroomRow[] => {
      let rooms = roomsBySite.get(siteId);
      if (!rooms) {
        rooms = storeroomsInOrder(storerooms, siteId);
        roomsBySite.set(siteId, rooms);
      }
      return rooms;
    };
    const roomLimits = roomLimitStates.map(toRoomLimitsRow);
    const byRoomKey = new Map(roomLimits.map((r) => [`${r.part_id}|${r.storeroom_id}`, r]));
    const movements: MovementRow[] = [];
    for (const s of movementStates) if (s.cls === "row") movements.push(toMovementRow(s));
    movements.sort(compareMovements);
    const stock = stockByPart(movements);
    const lastMovement = lastMovementByPart(movements);
    const storeroomSite = new Map(allStorerooms.map((r) => [r.id, r.site_id]));
    const orgWide = new Set(allParts.filter((p) => p.site_id === null).map((p) => p.id));
    // Contracts §76: the latest live movement per part and site, for an org-wide part's site view.
    const lastAt = new Map<string, number>();
    for (const m of movements) {
      if (!orgWide.has(m.part_id) || !isLiveMovementRow(m)) continue;
      const key = `${m.part_id}|${m.site_id}`;
      if ((lastAt.get(key) ?? Number.NEGATIVE_INFINITY) < m.at) lastAt.set(key, m.at);
    }
    const siteLimits = limitStates.map(toSiteLimitsRow);
    const limitsIndex = siteLimitsIndex(siteLimits);
    const byLimitsKey = new Map(siteLimits.map((r) => [`${r.part_id}|${r.site_id}`, r]));
    const atSite = new Map<string, PartRow>();
    const partAtSite = (part: PartRow, siteId: string | null): PartRow => {
      if (part.site_id !== null || siteId === null) return part;
      if (!byLimitsKey.has(`${part.id}|${siteId}`)) return part;
      const key = `${part.id}|${siteId}`;
      let out = atSite.get(key);
      if (!out) {
        out = { ...part, ...limitsAt(part, siteId, limitsIndex) };
        atSite.set(key, out);
      }
      return out;
    };
    const stockBySite = (partId: string) => {
      const out = new Map<string, number>();
      for (const [room, qty] of stock.get(partId) ?? []) {
        const site = storeroomSite.get(room);
        if (site !== undefined) out.set(site, tidy((out.get(site) ?? 0) + qty));
      }
      return out;
    };
    return {
      parts,
      allParts,
      partById: new Map(parts.map((p) => [p.id, p])),
      storerooms,
      allStorerooms,
      storeroomBySite,
      roomsOfSite,
      stockIn: (partId: string, storeroomId: string) => stockIn(stock, partId, storeroomId),
      roomLimits,
      roomLimitsOf: (partId: string, storeroomId: string) =>
        byRoomKey.get(`${partId}|${storeroomId}`),
      compat: compatStates.map(toCompatRow),
      movements,
      stock,
      stockOf: (partId: string) => stockOf(stock, partId),
      lastMovement,
      storeroomSite,
      stockAt: (partId: string, siteId: string | null) =>
        siteId === null || !orgWide.has(partId)
          ? stockOf(stock, partId)
          : (stockBySite(partId).get(siteId) ?? 0),
      stockBySite,
      lastMovementAt: (partId: string, siteId: string | null) =>
        siteId === null || !orgWide.has(partId)
          ? (lastMovement.get(partId) ?? null)
          : (lastAt.get(`${partId}|${siteId}`) ?? null),
      siteLimits,
      siteLimitsOf: (partId: string, siteId: string) => byLimitsKey.get(`${partId}|${siteId}`),
      partAtSite,
    };
  }, [partStates, storeroomStates, compatStates, movementStates, limitStates, roomLimitStates]);
}

/**
 * The id and code of every live part, for the scan resolver (`lib/asset-open.ts`), and of every
 * removed part that was merged into another (contracts §94.2: its old label still opens the kept
 * part).
 */
export function usePartRefs(): PartRef[] {
  const states = useReplica("part");
  return useMemo(() => {
    const out: PartRef[] = [];
    for (const s of states) {
      if (s.cls !== "editable") continue;
      const code = fieldString(s, "code");
      if (!s.fields.deleted_at) {
        out.push({ id: s.entity_id, code, mpn: fieldString(s, "manufacturer_part_no") });
      } else {
        const into = fieldString(s, "merged_into_id");
        if (into) out.push({ id: s.entity_id, code, merged_into: into });
      }
    }
    return out;
  }, [states]);
}

/** A live part by its code, any case (a merged duplicate's ref never answers). */
export function partByCode(parts: readonly PartRef[], code: string): PartRef | undefined {
  const key = codeKey(code);
  return parts.find((p) => !p.merged_into && p.code !== null && codeKey(p.code) === key);
}

/**
 * Contracts §139.1: a scanned or typed bare text as a part — its code first, then its
 * manufacturer part number (the vendor's barcode), both case-insensitive and trimmed.
 */
export function partByBarcode(parts: readonly PartRef[], text: string): PartRef | undefined {
  const byCode = partByCode(parts, text);
  if (byCode) return byCode;
  const key = codeKey(text);
  if (key === "") return undefined;
  return parts.find((p) => !p.merged_into && p.mpn != null && codeKey(p.mpn) === key);
}

/** The lamp for a stock against its minimum (contracts §35): red below, amber at, green above. */
export function stockLamp(level: StockLevel): { state: LampState; lit: boolean } {
  switch (level) {
    case "stop":
      return { state: "stop", lit: true };
    case "warn":
      return { state: "warn", lit: true };
    default:
      return { state: "run", lit: true };
  }
}

/** `stockLevel` of a part from the data. */
export function levelOf(part: PartRow, data: Pick<PartData, "stockOf">): StockLevel {
  return stockLevel(data.stockOf(part.id), part.min_qty);
}

/** `7 pc`, `2.5 L`, `−3 pc`: the quantity in the part's unit, the device's number format. */
export function formatQty(qty: number, unit: string, locale: string): string {
  const text = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(qty);
  return unit ? `${text} ${unit}` : text;
}

/** A cost in the org's currency (a plain number with two decimals when the currency is unknown). */
export function formatCost(cost: number, locale: string, currency: string | null): string {
  try {
    if (currency) {
      return new Intl.NumberFormat(locale, { style: "currency", currency }).format(cost);
    }
  } catch {
    // An unknown currency code: fall through to a plain number.
  }
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cost);
}

/**
 * A unit price — a part's `unit_cost`, a movement's `unit_cost_at` — in the org's currency with the
 * places `unitPriceDecimals` of @lkup/schema keeps (contracts §67.1: two to four, `$0.035`,
 * `$38.50`); a plain number when the currency is unknown. Never use `formatCost` for a unit
 * price: it rounds to the cent.
 */
export function formatUnitPrice(price: number, locale: string, currency: string | null): string {
  const places = unitPriceDecimals(price);
  try {
    if (currency) {
      // The currency's own minimum (2 for USD, 0 for JPY), up to the price's places.
      const min =
        new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions()
          .minimumFractionDigits ?? 2;
      return new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        minimumFractionDigits: min,
        maximumFractionDigits: Math.max(min, places),
      }).format(price);
    }
  } catch {
    // An unknown currency code: fall through to a plain number.
  }
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: places,
  }).format(price);
}

/** The org's currency from the replica (the first live org), or null. */
export function useCurrency(): string | null {
  const orgs = useLive("org");
  return fieldString(orgs[0], "currency");
}

/** Wording for the movement reasons; a hook because the macro binds `t` to the component. */
export function useMovementReasonLabels(): Record<MovementReason, string> {
  const { t } = useLingui();
  return {
    consumption: t`Used`,
    receipt: t`Received`,
    adjustment: t`Adjusted`,
    return: t`Returned`,
    transfer: t`Transferred`,
    count: t`Counted`,
  };
}

/**
 * Whether the person may write the catalog of this site (parts and compatibility: manager and up);
 * `null` = the org-wide parts (contracts §76.2: a manager of any site).
 */
export function mayWriteParts(actor: Actor | null, siteId: string | null): boolean {
  if (!actor) return false;
  return canWrite(actor, "part", "create", { site_id: siteId }).ok;
}

/** Whether the person may add a "fits that machine" row at this (the machine's) site. */
export function mayFitParts(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "part_compatibility", "create", { site_id: siteId }).ok;
}

/**
 * Whether the person may append a movement with this reason on this site (the matrix). With the work
 * order the movement is for, a return is judged as tied to it (contracts §118.2: `adjust_stock` takes
 * away a return that is tied to no work order the person may use parts on, not one that is).
 */
export function mayMove(
  actor: Actor | null,
  siteId: string | null,
  reason: MovementReason,
  workOrder?: EditableState,
): boolean {
  if (!actor || !siteId) return false;
  if (!workOrder)
    return canWrite(actor, "inventory_movement", "append", { site_id: siteId, reason }).ok;
  return canWrite(
    actor,
    "inventory_movement",
    "append",
    { site_id: siteId, reason, work_order_id: workOrder.entity_id },
    undefined,
    { parent: (_entity, id) => (id === workOrder.entity_id ? workOrder.fields : undefined) },
  ).ok;
}

export interface MovementInput {
  site_id: string;
  part_id: string;
  storeroom_id: string;
  delta: number;
  reason: MovementReason;
  note?: string | null;
  unit_cost_at?: number | null;
  work_order_id?: string | null;
  /** Contracts §100.4: the transfer a `transfer` row is a half of. */
  transfer_id?: string | null;
  /** Contracts §104.5: the count session a `count` row closes. */
  count_id?: string | null;
}

/** One `inventory_movement` append; `by` and `at` are the node's (`localWrite` fills them). */
export function movementWrite(input: MovementInput): LocalWrite {
  const payload: Record<string, unknown> = {
    site_id: input.site_id,
    part_id: input.part_id,
    storeroom_id: input.storeroom_id,
    delta: input.delta,
    reason: input.reason,
  };
  if (input.note) payload.note = input.note;
  if (input.unit_cost_at !== null && input.unit_cost_at !== undefined) {
    payload.unit_cost_at = input.unit_cost_at;
  }
  if (input.work_order_id) payload.work_order_id = input.work_order_id;
  if (input.transfer_id) payload.transfer_id = input.transfer_id;
  if (input.count_id) payload.count_id = input.count_id;
  return { entity: "inventory_movement", kind: "append", payload };
}

// ----- consumption from a work order (contracts §36) -----

/** What one «Use a part» takes: the part, how many, from which site's storeroom, for which work order. */
export interface ConsumptionInput {
  part: Pick<PartRow, "id" | "unit_cost">;
  qty: number;
  /** The work order's site: its storeroom gives the part (contracts §76.5). */
  site_id: string;
  storeroom_id: string;
  work_order_id: string;
  note?: string | null;
}

/**
 * The consumption append of «Use a part…» (contracts §36): `−qty` from the work order's site's
 * storeroom, `unit_cost_at` the part's cost now (null when unknown). «Use the BOM…» (contracts
 * §80.3) writes exactly this once per ticked line.
 */
export function consumptionWrite(input: ConsumptionInput): LocalWrite {
  return movementWrite({
    site_id: input.site_id,
    part_id: input.part.id,
    storeroom_id: input.storeroom_id,
    delta: -input.qty,
    reason: "consumption",
    work_order_id: input.work_order_id,
    unit_cost_at: input.part.unit_cost,
    note: input.note ?? null,
  });
}

/** The movements of one work order (every row, retracted ones included), oldest first. */
export function workOrderMovements(
  movements: readonly MovementRow[],
  workOrderId: string,
): MovementRow[] {
  return movements.filter((m) => m.work_order_id === workOrderId);
}

export interface PartUsedTotal {
  part_id: string;
  /** Σ consumption − Σ return, in the part's unit (what the work order still holds). */
  qty: number;
  /** Σ quantity × unit cost at, each line to the cent (§67.2), over the rows that carry a cost. */
  cost: number;
  /** True when a live row of the part has no `unit_cost_at`: the cost is a floor. */
  incomplete: boolean;
}

export interface PartsUsedSummary {
  /** Per part, in the order the parts were first used. */
  totals: PartUsedTotal[];
  /** The parts cost: Σ consumption − Σ return, over the rows with a cost (contracts §36, §40). */
  cost: number;
  incomplete: boolean;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(sum: number): number {
  const rounded = Math.round(sum * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/**
 * The totals of a work order's live `consumption` and `return` rows: quantities per part (used
 * minus returned) and the parts cost; a retracted row and a retract row count for nothing.
 */
export function partsUsedSummary(movements: readonly MovementRow[]): PartsUsedSummary {
  const byPart = new Map<string, PartUsedTotal>();
  let cost = 0;
  let incomplete = false;
  for (const m of movements) {
    if (!isLiveMovementRow(m)) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    let total = byPart.get(m.part_id);
    if (!total) {
      total = { part_id: m.part_id, qty: 0, cost: 0, incomplete: false };
      byPart.set(m.part_id, total);
    }
    // A consumption is negative, a return positive: the work order holds −Σ delta.
    total.qty = tidy(total.qty - m.delta);
    if (m.unit_cost_at === null) {
      total.incomplete = true;
      incomplete = true;
    } else {
      const line = lineCost(-m.delta, m.unit_cost_at);
      total.cost = tidy(total.cost + line);
      cost = tidy(cost + line);
    }
  }
  return { totals: [...byPart.values()], cost, incomplete };
}

/** What `parseQuantity` answers: the number, or why the text is not one. */
export type QuantityProblem = "empty" | "not_a_number" | "not_positive" | "not_whole";

/**
 * A quantity as typed (`1`, `2,5`, `0.75`): more than zero, and a whole number for a unit that
 * counts things (contracts §36, §72.3: `pc`, `pair`, `set`, `box`, `pack`, `roll`; other units
 * keep decimals).
 */
export function parseQuantity(
  raw: string,
  unit: string,
): { qty: number } | { problem: QuantityProblem } {
  const text = raw.trim();
  if (text === "") return { problem: "empty" };
  const normalised = text.replace(/\s/g, "").replace(",", ".");
  if (!/^[+]?\d*\.?\d+$/.test(normalised)) return { problem: "not_a_number" };
  const qty = Number(normalised);
  if (!Number.isFinite(qty) || qty <= 0) return { problem: "not_positive" };
  if (isCountUnit(unit) && !Number.isInteger(qty)) return { problem: "not_whole" };
  return { qty };
}

/**
 * The wording of a quantity problem (`unit`: the part's, for «Whole numbers only for pc.»); a hook
 * because the macro binds `t` to the component.
 */
export function useQuantityProblemText(): (problem: QuantityProblem, unit: string) => string {
  const { t } = useLingui();
  return (problem, unit) => {
    switch (problem) {
      case "empty":
        return t`Enter a quantity.`;
      case "not_a_number":
        return t`Enter a number.`;
      case "not_positive":
        return t`The quantity is more than zero.`;
      case "not_whole":
        return t`Whole numbers only for ${unit}.`;
    }
  };
}

/** A "fits that machine" row. */
export function compatibilityWrite(siteId: string, partId: string, assetId: string): LocalWrite {
  return {
    entity: "part_compatibility",
    kind: "create",
    payload: { site_id: siteId, part_id: partId, asset_id: assetId },
  };
}

/**
 * The parts screens are for technicians and up (the matrix: operators have no inventory); the
 * writes for managers and up. An empty state below, a wait while the role is still unknown.
 */
export function PartsGate({
  minimum = "technician",
  children,
}: {
  minimum?: "technician" | "manager";
  children: ReactNode;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const role = useRole();
  const actor = useActor();
  const partsOn = usePartsEnabled();
  if (!sync.ready || (role === null && sync.state.lastSyncAt === null && !sync.state.lastError)) {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  // Contracts §45: the module is off for the organization — a manager finds the switch.
  if (!partsOn) return <PartsOff role={role} />;
  // Contracts §68: the storeroom is read by technicians and up and viewers at some site of
  // theirs (the replica carries only those sites' parts); changing parts is a manager's somewhere.
  const reads = actor !== null && siteRoleGroups(actor).some((g) => readsLikeTechnician(g.role));
  // Contracts §118.6: the writes (the part form, the import, Settings → Storerooms) are `edit_parts`:
  // open where some site lets the person write parts — a site where they are a manager and their
  // custom role has not taken it away.
  const writes = (actor?.site_ids ?? []).some(
    (s) =>
      actor && roleAtLeast(roleAt(actor, s), "manager") && !switchedOff(actor, "edit_parts", s),
  );
  if (minimum === "manager" ? writes : reads) return children;
  if (minimum === "manager" && atLeast(role, "manager")) {
    return (
      <EmptyState
        title={<Trans>Your role does not allow this</Trans>}
        description={<Trans>It takes away editing parts, limits and storerooms.</Trans>}
        action={
          <Link to="/parts" className="ui-btn ui-btn--secondary">
            {t`Back to parts`}
          </Link>
        }
      />
    );
  }
  return (
    <EmptyState
      title={
        minimum === "manager" ? (
          <Trans>Managers and admins only</Trans>
        ) : (
          <Trans>Technicians and up</Trans>
        )
      }
      description={
        minimum === "manager" ? (
          <Trans>Parts are added and changed by managers.</Trans>
        ) : (
          <Trans>The storeroom is for technicians, managers and administrators.</Trans>
        )
      }
      action={
        <Link to={minimum === "manager" ? "/parts" : "/"} className="ui-btn ui-btn--secondary">
          {minimum === "manager" ? t`Back to parts` : t`Home`}
        </Link>
      }
    />
  );
}

/** The parts screens while the module is off (contracts §45); managers and up get the switch. */
function PartsOff({ role }: { role: Role | null }) {
  const { t } = useLingui();
  return (
    <div data-testid="parts-off">
      <EmptyState
        title={<Trans>Parts are turned off for this organization</Trans>}
        description={
          <Trans>
            The storeroom, the parts catalog and the parts sections of work orders and machines are
            hidden. The data is kept.
          </Trans>
        }
        action={
          atLeast(role, "manager") ? (
            <Link to="/settings/modules" className="ui-btn ui-btn--secondary">
              {t`Turn Parts on in Settings`}
            </Link>
          ) : undefined
        }
      />
    </div>
  );
}
