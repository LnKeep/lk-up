// The asset's bill of materials (contracts §80): a `part_compatibility` row with a `qty` is a BOM
// line — the machine holds that many of the part; null is the plain «fits» of §35. The rules the
// authority (`bom_qty_invalid`), the web (the inline edit, Use the BOM…) and the server's
// `bom.csv` share: a quantity is finite and more than zero, and whole for a unit that counts
// things (§72.3's `isCountUnit`); a line's cost is quantity × unit cost to the cent (§67.2).

import { roundMoney } from "./labor.ts";
import { lineCost } from "./money.ts";
import { isCountUnit } from "./parts-stock.ts";
import { DEFAULT_PART_UNIT } from "./tables/parts.ts";

/**
 * Whether `qty` may stand on a BOM line of a part counted in `unit` (contracts §80.1): a finite
 * number above zero, whole when the unit counts things (`pc`, `pair`, `set`, `box`, `pack`,
 * `roll`, any case). A missing unit is the catalog's default, `pc`.
 */
export function bomQtyValid(qty: unknown, unit: string | null | undefined): boolean {
  if (typeof qty !== "number" || !Number.isFinite(qty) || qty <= 0) return false;
  return !isCountUnit(unit ?? DEFAULT_PART_UNIT) || Number.isInteger(qty);
}

/** A BOM line as the total reads it: the quantity and the part's unit cost (null = unknown). */
export interface BomCostLine {
  qty: number;
  unit_cost: number | null;
}

/**
 * The BOM's value (contracts §80.2): Σ of each line's cost to the cent; `incomplete` when a line's
 * part has no unit cost (the total is then a floor, shown with a `+` like the parts cost of §36).
 */
export function bomTotal(lines: readonly BomCostLine[]): { cost: number; incomplete: boolean } {
  let cost = 0;
  let incomplete = false;
  for (const line of lines) {
    if (line.unit_cost === null) incomplete = true;
    else cost = roundMoney(cost + lineCost(line.qty, line.unit_cost));
  }
  return { cost, incomplete };
}
