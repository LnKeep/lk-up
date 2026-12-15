// Money and unit prices as text (contracts §67; the owner, 2026-10-01: «пиши 4 знака в цене за
// штуку», «пусть копейки будут»). One formatter for the server's export, the web's report CSVs
// and the screens (which add the currency sign around the same number of places):
//   - a unit price (a part's `unit_cost`, a movement's `unit_cost_at`) keeps up to four decimal
//     places and is written with at least two and at most four (`38.50`, `0.035`, `0.0351`);
//   - every other amount of money — line costs, labour cost, additional costs, totals — is
//     written with exactly two (`38.00`, `2200.00`).
// A unit price is stored as typed and never rounded on the way in; an input with more than four
// decimal places is refused («Up to 4 decimal places»), not rounded.

import { roundMoney } from "./labor.ts";

/** The decimal places a unit price may carry (contracts §67.1). */
export const UNIT_PRICE_DECIMALS = 4;

/** `toFixed` writes an exponent from 1e21 on; such a number has no decimals to keep. */
function fixed(value: number, decimals: number): string {
  const text =
    Math.abs(value) < 1e21
      ? value.toFixed(decimals)
      : `${BigInt(Math.round(value)).toString()}.${"0".repeat(decimals)}`;
  // `-0.00` (a tiny negative rounded away) is zero.
  return /^-0(\.0*)?$/.test(text) ? text.slice(1) : text;
}

/**
 * Money as a spreadsheet reads it (contracts §59.3, §61.4, §67.2): exactly two decimals, plain
 * digits, a minus and a dot — no thousands separator, currency sign or exponent; `""` for none.
 */
export function moneyText(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return fixed(value, 2);
}

/**
 * A unit price as text (contracts §67.1): at least two and at most four decimals, the zeros after
 * the second dropped — `38.50`, `0.035`, `0.0351`, `12.00`; `""` for none.
 */
export function unitPriceText(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return fixed(value, UNIT_PRICE_DECIMALS).replace(/(\.\d\d\d*?)0+$/, "$1");
}

/** How many decimals `unitPriceText` writes for `value` (2–4): what a screen shows. */
export function unitPriceDecimals(value: number): number {
  const text = unitPriceText(value);
  const dot = text.indexOf(".");
  return dot < 0 ? 2 : text.length - dot - 1;
}

/**
 * The decimal places of a number as JavaScript writes it back (its shortest exact text):
 * `0.0351` → 4, `12` → 0, `1e-7` → 7. A number parsed from typed text has the places typed,
 * trailing zeros aside.
 */
export function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = String(Math.abs(value));
  const exp = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (exp) return Math.max(0, (exp[2]?.length ?? 0) - Number(exp[3]));
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/** Whether a typed unit price fits (contracts §67.1): at most four decimal places. */
export function unitPriceFits(value: number): boolean {
  return decimalPlaces(value) <= UNIT_PRICE_DECIMALS;
}

/** A line's cost (contracts §67.2): quantity × unit price, rounded to the cent. */
export function lineCost(quantity: number, unitPrice: number): number {
  return roundMoney(quantity * unitPrice);
}
