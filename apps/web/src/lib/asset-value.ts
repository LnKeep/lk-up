// The asset's value on screens and in Reports (plan 6.1 П3; contracts §102.2–§102.5), pure: the
// purchase fields as the form reads and writes them, the maintenance spent so far on an asset (the
// §40 totals of its work orders, any status, all time), and the Assets value block — one row per
// live asset with a purchase cost, day and life, valued today in its site's zone by `assetValue`
// of @lkup/schema (straight line, integer cents).

import {
  type AssetValue,
  assetValue,
  EXPECTED_LIFE_MONTHS_MAX,
  EXPECTED_LIFE_MONTHS_MIN,
  type MaintenanceTotals,
  moneyText,
  NO_MAINTENANCE,
  PURCHASE_COST_MAX,
} from "@lkup/schema";
import type { AssetRow } from "./asset-tree.ts";
import type { Completeness, ReportTable } from "./reports.ts";

// ----- the form (contracts §102.3) -----

export type PurchaseCostProblem = "invalid" | "decimals" | "too_large";
export type LifeProblem = "invalid";

/**
 * A purchase cost as typed — `18500`, `18 500,50`, `0.5` — to a number of at most two decimals
 * (§67's money rule: more places are refused, never rounded); an empty text is null.
 */
export function parsePurchaseCost(
  text: string,
): { value: number | null } | { problem: PurchaseCostProblem } {
  const s = text.trim().replace(/\s/g, "").replace(",", ".");
  if (s === "") return { value: null };
  if (!/^\d+(\.\d+)?$/.test(s)) return { problem: "invalid" };
  if ((s.split(".")[1]?.length ?? 0) > 2) return { problem: "decimals" };
  const n = Number(s);
  if (!Number.isFinite(n)) return { problem: "invalid" };
  if (n > PURCHASE_COST_MAX) return { problem: "too_large" };
  return { value: n };
}

/** An expected life as typed: a whole number of months 1–1200; an empty text is null. */
export function parseLifeMonths(text: string): { value: number | null } | { problem: LifeProblem } {
  const s = text.trim();
  if (s === "") return { value: null };
  if (!/^\d+$/.test(s)) return { problem: "invalid" };
  const n = Number(s);
  return n >= EXPECTED_LIFE_MONTHS_MIN && n <= EXPECTED_LIFE_MONTHS_MAX
    ? { value: n }
    : { problem: "invalid" };
}

/** How the form shows a stored cost: two decimals, or empty. */
export function costText(cost: number | null | undefined): string {
  return typeof cost === "number" && Number.isFinite(cost) ? moneyText(cost) : "";
}

// ----- maintenance so far (contracts §102.3) -----

// The rollup lives in @lkup/schema (contracts §155.4: the server's Case PDF sums it too); the card
// and Reports read it here, all time and per asset.
export { type MaintenanceTotals, maintenanceByAsset } from "@lkup/schema";

/** The maintenance of one asset (nothing spent yet = zeros). */
export function maintenanceOf(
  byAsset: ReadonlyMap<string, MaintenanceTotals>,
  assetId: string,
): MaintenanceTotals {
  return byAsset.get(assetId) ?? NO_MAINTENANCE;
}

/** The share of the purchase cost spent on maintenance, whole per cent; null without a cost. */
export function shareOfCost(spent: number, cost: number): number | null {
  return cost > 0 ? Math.round((spent / cost) * 100) : null;
}

// ----- the Assets value block (contracts §102.4) -----

export interface AssetValueRow {
  asset_id: string;
  purchase_date: string;
  value: AssetValue;
  maintenance: MaintenanceTotals;
}

export interface AssetValueBlock {
  rows: AssetValueRow[];
  total_cost: number;
  total_value: number;
  total_maintenance: number;
  completeness: Completeness;
}

/**
 * One row per live asset of `assets` with a purchase cost, day and life, valued on its site's
 * today; the highest current value first (then the label). The others are the gap
 * `no_value_data`.
 */
export function assetValueBlock(
  assets: readonly AssetRow[],
  maintenance: ReadonlyMap<string, MaintenanceTotals>,
  todayOf: (siteId: string) => string,
  labelOf: (assetId: string) => string,
): AssetValueBlock {
  const rows: AssetValueRow[] = [];
  let missing = 0;
  for (const a of assets) {
    const value = assetValue(a, todayOf(a.site_id));
    if (!value || !a.purchase_date) {
      missing += 1;
      continue;
    }
    rows.push({
      asset_id: a.id,
      purchase_date: a.purchase_date,
      value,
      maintenance: maintenanceOf(maintenance, a.id),
    });
  }
  rows.sort(
    (x, y) =>
      y.value.value - x.value.value ||
      labelOf(x.asset_id).localeCompare(labelOf(y.asset_id), undefined, { numeric: true }) ||
      x.asset_id.localeCompare(y.asset_id),
  );
  let cost = 0;
  let value = 0;
  let spent = 0;
  for (const r of rows) {
    cost += Math.round(r.value.cost * 100);
    value += Math.round(r.value.value * 100);
    spent += Math.round(r.maintenance.total * 100);
  }
  return {
    rows,
    total_cost: cost / 100,
    total_value: value / 100,
    total_maintenance: spent / 100,
    completeness: {
      based_on: rows.length,
      gaps: missing > 0 ? [{ kind: "no_value_data", count: missing }] : [],
    },
  };
}

/**
 * The Assets value table: Asset, Purchased, Cost, Life (months), Current value, Maintenance so far;
 * money to the cent (§67.2), the life a plain number — the screen and the CSV alike.
 */
export function assetValueTable(
  block: AssetValueBlock,
  labelOf: (assetId: string) => string,
  headers: {
    asset: string;
    purchased: string;
    cost: string;
    life: string;
    value: string;
    maintenance: string;
  },
): ReportTable {
  return {
    columns: [
      headers.asset,
      headers.purchased,
      headers.cost,
      headers.life,
      headers.value,
      headers.maintenance,
    ],
    rows: block.rows.map((r) => [
      labelOf(r.asset_id),
      r.purchase_date,
      moneyText(r.value.cost),
      String(r.value.life_months),
      moneyText(r.value.value),
      moneyText(r.maintenance.total),
    ]),
  };
}
