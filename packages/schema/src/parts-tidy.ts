// Parts tidy-up (contracts §94), pure, for the web, the server (the `stock_low` notice, the
// digest) and the tests: an org-wide part's minimum and maximum at one site (§94.1 — a live
// `part_site_limits` row overrides the part's own there), and a receipt in packs (§94.3 — «3 boxes
// of 10» is 30 in the part's unit, the box price divided by 10 per unit).

import { UNIT_PRICE_DECIMALS } from "./money.ts";
import type { ReorderPart } from "./parts-stock.ts";

/** What the limits rule needs of a part: its id, its scope and its own limits. */
export interface LimitsPart extends ReorderPart {
  id: string;
  /** Null = an org-wide part (contracts §76.1). */
  site_id: string | null;
}

/** A `part_site_limits` row as the rule reads it (live rows only are handed in). */
export interface SiteLimitsRow {
  part_id: string;
  site_id: string;
  min_qty: number | null;
  max_qty: number | null;
}

/** The key of a part at a site in `siteLimitsIndex`. */
export function siteLimitsKey(partId: string, siteId: string): string {
  return `${partId}|${siteId}`;
}

/**
 * The live limit rows by `(part, site)`. Two live rows for one pair cannot be accepted
 * (`part_site_limits_duplicate`); should a replica hold two for a moment, the later one in the
 * input wins.
 */
export function siteLimitsIndex(rows: Iterable<SiteLimitsRow>): Map<string, SiteLimitsRow> {
  const out = new Map<string, SiteLimitsRow>();
  for (const r of rows) out.set(siteLimitsKey(r.part_id, r.site_id), r);
  return out;
}

/**
 * The minimum and the maximum a part's stock at `siteId` is held against (contracts §94.1): an
 * org-wide part's row for that site when there is one, else the part's own. A site's part, or no
 * site (stock summed over sites), always reads the part's own.
 */
export function limitsAt(
  part: LimitsPart,
  siteId: string | null,
  index: ReadonlyMap<string, SiteLimitsRow>,
): ReorderPart {
  if (part.site_id === null && siteId !== null) {
    const row = index.get(siteLimitsKey(part.id, siteId));
    if (row) return { min_qty: row.min_qty, max_qty: row.max_qty };
  }
  return { min_qty: part.min_qty, max_qty: part.max_qty };
}

/** Whether a site's limits differ from the part's own (a row worth keeping, §94.2's merge). */
export function limitsDiffer(a: ReorderPart, b: ReorderPart): boolean {
  return (a.min_qty ?? null) !== (b.min_qty ?? null) || (a.max_qty ?? null) !== (b.max_qty ?? null);
}

// ----- 94.3 a receipt in packs -----

export interface PackReceipt {
  /** The quantity in the part's unit: packs × per pack. */
  qty: number;
  /** The unit cost: the pack's price ÷ per pack, to four places (§67.1); null without a price. */
  unit_cost: number | null;
}

/**
 * A receipt «in packs of N» (contracts §94.3): `packs` packs of `perPack` each are `packs ×
 * perPack` in the part's unit; a price per pack becomes a unit cost of `price ÷ perPack` rounded to
 * the four places a unit price keeps. Null when the numbers are not positive and finite.
 */
export function packReceipt(
  packs: number,
  perPack: number,
  packPrice: number | null,
): PackReceipt | null {
  if (!Number.isFinite(packs) || !Number.isFinite(perPack) || packs <= 0 || perPack <= 0) {
    return null;
  }
  const qty = Math.round(packs * perPack * 1e6) / 1e6;
  if (packPrice === null) return { qty, unit_cost: null };
  if (!Number.isFinite(packPrice) || packPrice < 0) return null;
  const scale = 10 ** UNIT_PRICE_DECIMALS;
  return { qty, unit_cost: Math.round((packPrice / perPack) * scale) / scale };
}
