// The machine's bill of materials on the device (contracts §80): a live `part_compatibility` row
// with a `qty` is a BOM line, one without is «Also fits» (§35). The asset page's section, Use the
// BOM… on a work order and the BOM's CSV / PDF / Excel / print share what is here: the lines with
// the part and the stock at the machine's site (an org-wide part's stock there, §76), their value
// (`bomTotal` of @lkup/schema, to the cent), the writes — a quantity on the existing row (never a
// second row for the pair: the authority says `bom_duplicate`), a new row with a quantity — and
// the movements of Use the BOM…: exactly the `consumptionWrite` of N single «Use a part…».

import { bomTotal, lineCost, moneyText, unitPriceText } from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import type { ListColumn } from "../components/list/types.ts";
import {
  type CompatRow,
  compareParts,
  consumptionWrite,
  formatCost,
  formatQty,
  formatUnitPrice,
  type PartData,
  type PartRow,
} from "./parts.tsx";

/** A BOM line: the compatibility row, its part and the quantity it holds. */
export interface BomLine {
  compat: CompatRow;
  part: PartRow;
  qty: number;
  /** The part's stock at the machine's site (§76.5). */
  stock: number;
}

/** A part that only fits the machine (no quantity). */
export interface FitLine {
  compat: CompatRow;
  part: PartRow;
}

export interface MachineBom {
  /** The BOM lines in the catalog's order (by code). */
  lines: BomLine[];
  /** The parts that fit without a quantity, in the same order. */
  alsoFits: FitLine[];
  /** The value of the lines (contracts §67.2); `incomplete` when a part has no unit cost. */
  total: { cost: number; incomplete: boolean };
}

type BomData = Pick<PartData, "compat" | "partById" | "stockAt">;

/** The machine's BOM and «Also fits» from the replica: live rows whose part is on the device. */
export function machineBom(data: BomData, assetId: string, siteId: string | null): MachineBom {
  const lines: BomLine[] = [];
  const alsoFits: FitLine[] = [];
  for (const compat of data.compat) {
    if (compat.asset_id !== assetId) continue;
    const part = data.partById.get(compat.part_id);
    if (!part) continue;
    if (compat.qty === null) alsoFits.push({ compat, part });
    else lines.push({ compat, part, qty: compat.qty, stock: data.stockAt(part.id, siteId) });
  }
  lines.sort((a, b) => compareParts(a.part, b.part));
  alsoFits.sort((a, b) => compareParts(a.part, b.part));
  return {
    lines,
    alsoFits,
    total: bomTotal(lines.map((l) => ({ qty: l.qty, unit_cost: l.part.unit_cost }))),
  };
}

/** A line's value to the cent, or null when the part has no unit cost. */
export function bomLineCost(line: Pick<BomLine, "qty" | "part">): number | null {
  return line.part.unit_cost === null ? null : lineCost(line.qty, line.part.unit_cost);
}

/** The quantity of an existing row (`null`: back to «fits» — off the BOM, still compatible). */
export function bomQtyWrite(compatId: string, qty: number | null): LocalWrite {
  return { entity: "part_compatibility", entity_id: compatId, kind: "update", payload: { qty } };
}

/**
 * Add to BOM… (contracts §80.2): the live row of the pair takes the quantity when there is one
 * (never a second row), else a new row with it, on the machine's site (§76.2).
 */
export function bomAddWrite(
  existing: CompatRow | undefined,
  siteId: string,
  partId: string,
  assetId: string,
  qty: number,
): LocalWrite {
  if (existing) return bomQtyWrite(existing.id, qty);
  return {
    entity: "part_compatibility",
    kind: "create",
    payload: { site_id: siteId, part_id: partId, asset_id: assetId, qty },
  };
}

/** One ticked line of Use the BOM…: the part and the quantity to take. */
export interface BomPick {
  part: Pick<PartRow, "id" | "unit_cost">;
  qty: number;
}

/**
 * Use the BOM… (contracts §80.3): one consumption append per ticked line, in the lines' order —
 * each exactly what «Use a part…» writes for that part and quantity (`consumptionWrite`), all
 * sent in one `writeMany`.
 */
export function bomUseWrites(
  picks: readonly BomPick[],
  where: { site_id: string; storeroom_id: string; work_order_id: string },
): LocalWrite[] {
  return picks.map((p) => consumptionWrite({ part: p.part, qty: p.qty, ...where }));
}

/** The words the BOM's columns need (a hook gives them; the tests pass their own). */
export interface BomColumnWords {
  code: string;
  part: string;
  qty: string;
  unit: string;
  stock: string;
  unitCost: string;
  lineCost: string;
  note: string;
}

/**
 * The BOM as a table (contracts §80.4 through §70): the CSV and the Excel file get plain numbers
 * and the unit in its own column; the PDF and the print view the quantities with their unit and
 * the money in the org's currency.
 */
export function bomColumns(
  words: BomColumnWords,
  locale: string,
  currency: string | null,
): ListColumn<BomLine>[] {
  const num = (n: number) => String(Math.round(n * 1e6) / 1e6);
  return [
    { key: "code", header: words.code, text: (l) => l.part.code ?? "" },
    { key: "part", header: words.part, text: (l) => l.part.name },
    {
      key: "qty",
      header: words.qty,
      text: (l) => formatQty(l.qty, l.part.unit, locale),
      csv: (l) => num(l.qty),
      numeric: true,
    },
    { key: "unit", header: words.unit, text: (l) => l.part.unit, csvOnly: true },
    {
      key: "stock",
      header: words.stock,
      text: (l) => formatQty(l.stock, l.part.unit, locale),
      csv: (l) => num(l.stock),
      numeric: true,
    },
    {
      key: "unit_cost",
      header: words.unitCost,
      text: (l) =>
        l.part.unit_cost === null ? "" : formatUnitPrice(l.part.unit_cost, locale, currency),
      csv: (l) => unitPriceText(l.part.unit_cost),
      numeric: true,
      format: "price",
    },
    {
      key: "line_cost",
      header: words.lineCost,
      text: (l) => {
        const cost = bomLineCost(l);
        return cost === null ? "" : formatCost(cost, locale, currency);
      },
      csv: (l) => moneyText(bomLineCost(l)),
      numeric: true,
      format: "money",
    },
    { key: "note", header: words.note, text: (l) => l.compat.note ?? "" },
  ];
}

/** The three files of a machine's BOM. */
export type BomFileKind = "csv" | "pdf" | "xlsx";

/**
 * `lkup-bom-<machine code>-<date>.<csv|pdf|xlsx>`: the one name the BOM's files carry (the server
 * names a table file by its list and the date only, so the machine would be missing).
 */
export function bomFileName(code: string | null, date: string, kind: BomFileKind): string {
  const safe = (code ?? "machine").replace(/[^A-Za-z0-9-]+/g, "-");
  return `lkup-bom-${safe}-${date}.${kind}`;
}

/**
 * The last row of the printed table (the PDF and the print view): «Total» in the part column, the
 * value of the lines under the line cost — with a «+» and the reason in the note column when a
 * part has no unit cost, as the section shows it. The Excel file keeps the lines alone.
 */
export function bomTotalRow(
  columns: readonly ListColumn<BomLine>[],
  total: MachineBom["total"],
  words: { total: string; uncounted: string },
  locale: string,
  currency: string | null,
): string[] {
  return columns
    .filter((c) => !c.csvOnly)
    .map((c) => {
      if (c.key === "part") return words.total;
      if (c.key === "line_cost") {
        return `${formatCost(total.cost, locale, currency)}${total.incomplete ? "+" : ""}`;
      }
      return c.key === "note" && total.incomplete ? words.uncounted : "";
    });
}
