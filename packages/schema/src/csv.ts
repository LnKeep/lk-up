// Numbers in the CSV files the app writes (contracts §59.3, the owner: "just numbers"): the list
// CSVs, Settings → Export and the report CSVs write a numeric cell as a plain number, so a
// spreadsheet reads it as one.

/**
 * A number as a CSV cell: plain digits, a minus sign when negative and a dot for decimals — no
 * thousands separator, unit or currency sign, never an exponent — at most `decimals` decimals
 * (float noise such as `0.30000000000000004` rounds away), trailing zeros dropped; `""` for none.
 */
export function csvNumber(value: number | null | undefined, decimals = 6): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  // `toFixed` writes an exponent from 1e21 on; such a number has no decimals to keep.
  const fixed =
    Math.abs(value) < 1e21 ? value.toFixed(decimals) : BigInt(Math.round(value)).toString();
  const trimmed = fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
  return trimmed === "-0" ? "0" : trimmed;
}
