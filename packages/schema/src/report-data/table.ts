// A report's table (contracts §91.1, §91.3): a column per group then the measure, a row per
// group, the total last — as the screen shows it and as the CSV writes it (§59.3: plain numbers,
// a time key as `2026-09`) — and the CSV's text (UTF-8 with a BOM for Excel, CRLF, quoted where
// needed: the server's export convention, §30). Pure; moved here from the web's
// `report-builder/present.ts`, `reports.ts` and `csv.ts` unchanged, so the CSV a schedule mails
// is the CSV the builder saves (the web re-exports them).

import {
  moneyText,
  pmZone,
  type ReportGroup,
  type ReportMetric,
  type ReportRange,
  type ReportResult,
  wallOf,
} from "../index.ts";

export type CsvDelimiter = "," | ";" | "\t";

export interface ReportTable {
  columns: string[];
  rows: string[][];
  /**
   * The table the CSV writes when it differs from the shown one (contracts §59.3: a number is
   * just a number, its unit a column of its own).
   */
  csv?: { columns: string[]; rows: string[][] };
}

/**
 * A text cell a spreadsheet would run as a formula (`=`, `+`, `-` or `@` first) gets a leading `'`:
 * names and titles come from the floor and must never execute on the manager's PC (review L4 of
 * §122; the server's `csvValue` guards the same way). A plain negative number (`-3`, `-12.50`) is a
 * value, not a formula, and stays as it is. The one rule of both writers.
 */
export function guardFormula(value: string): string {
  if (/^-\d+(\.\d+)?$/.test(value)) return value;
  return /^[=+\-@]/.test(value) ? `'${value}` : value;
}

function needsQuotes(value: string, delimiter: string): boolean {
  return (
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r") ||
    value !== value.trim()
  );
}

/**
 * Writes records as CSV with CRLF line ends and a final CRLF; values are quoted when they hold
 * the separator, a quote, a line end or edge spaces. A record of one empty value is written as
 * `""` so it survives a round trip. A text that a spreadsheet would run as a formula is guarded
 * (`guardFormula`).
 */
export function formatCsv(
  rows: readonly (readonly string[])[],
  delimiter: CsvDelimiter = ",",
): string {
  let out = "";
  for (const row of rows) {
    if (row.length === 1 && row[0] === "") {
      out += '""\r\n';
      continue;
    }
    out += row
      .map((cell) => {
        const v = guardFormula(cell);
        return needsQuotes(v, delimiter) ? `"${v.replaceAll('"', '""')}"` : v;
      })
      .join(delimiter);
    out += "\r\n";
  }
  return out;
}

/** The CSV of a report table: a BOM, the header, the rows (the CSV's own cells when it has them). */
export function reportCsvText(table: ReportTable): string {
  const written = table.csv ?? table;
  return `\ufeff${formatCsv([written.columns, ...written.rows])}`;
}

/** The number a measure is shown in: minutes as hours, everything else as it is. */
export function displayNumber(metric: ReportMetric, value: number): number {
  return metric.op !== "count" && metric.field === "minutes" ? value / 60 : value;
}

function plain(n: number, digits: number): string {
  if (Number.isInteger(n)) return String(n);
  const fixed = n.toFixed(digits);
  // `2.50` → `2.5`, `3.000` → `3`: a plain number, never trailing zeros (money keeps its cents)
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/**
 * A measured value for a CSV cell (contracts §59.3, §67.2): a count as it is, hours with two
 * decimals at most, money to the cent, a quantity with three at most; empty without a value.
 */
export function valueCell(metric: ReportMetric, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "";
  if (metric.op === "count") return String(value);
  switch (metric.field) {
    case "cost":
      return moneyText(value);
    case "quantity":
      return plain(value, 3);
    default:
      return plain(displayNumber(metric, value), 2);
  }
}

export interface TableWords {
  groupLabel(group: ReportGroup): string;
  metricLabel: string;
  total: string;
  keyText(group: ReportGroup, key: string | null): string;
  keyCell(group: ReportGroup, key: string | null): string;
  valueText(value: number | null): string;
}

/**
 * The report's table: a column per group then the measure, a row per group, the total last; the
 * CSV writes the same rows with a time key as itself and the numbers plain. Without a group the
 * table is the total alone.
 */
export function reportTable(result: ReportResult, words: TableWords): ReportTable {
  const groups = result.group;
  const columns = [...groups.map((g) => words.groupLabel(g)), words.metricLabel];
  const pad = (first: string) =>
    groups.length === 0 ? [] : [first, ...groups.slice(1).map(() => "")];
  const rows = result.rows.map((r) => [
    ...groups.map((g, i) => words.keyText(g, r.keys[i] ?? null)),
    words.valueText(r.value),
  ]);
  const csvRows = result.rows.map((r) => [
    ...groups.map((g, i) => words.keyCell(g, r.keys[i] ?? null)),
    valueCell(result.metric, r.value),
  ]);
  return {
    columns,
    rows: [...rows, [...pad(words.total), words.valueText(result.total.value)]],
    csv: {
      columns,
      rows: [...csvRows, [...pad(words.total), valueCell(result.metric, result.total.value)]],
    },
  };
}

/**
 * How the screen words a number already in display units (`displayNumber`): money through
 * `formatMoney`, hours with «h», a count or a quantity as a number.
 */
export function displayText(
  metric: ReportMetric,
  n: number,
  locale: string,
  formatMoney: (n: number) => string,
): string {
  if (metric.op === "count") return new Intl.NumberFormat(locale).format(n);
  switch (metric.field) {
    case "cost":
      return formatMoney(n);
    case "quantity":
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(n);
    default:
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n)} h`;
  }
}

/** How the screen words a measured value; «—» without one. */
export function valueText(
  metric: ReportMetric,
  value: number | null,
  locale: string,
  formatMoney: (n: number) => string,
): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return displayText(metric, displayNumber(metric, value), locale, formatMoney);
}

// ----- file names -----

const pad = (n: number) => String(n).padStart(2, "0");

/** `2026-09-27`: the day of `ms` on the zone's calendar. */
export function dayOf(ms: number, zone: string): string {
  const w = wallOf(ms, pmZone(zone));
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
}

/** `bearings-by-month`: a file name's words from the report's name (ASCII, at most 40). */
export function nameSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "custom";
}

/** `lkup-report-<name>-2026-09-01-2026-09-30.csv`; all time: `…-all-time-<today>.csv`. */
export function builderFileName(
  name: string,
  range: ReportRange | null,
  zone: string,
  now: number,
  ext: "csv" | "pdf" | "xlsx",
): string {
  const days = range
    ? `${dayOf(range.from, zone)}-${dayOf(range.to - 1, zone)}`
    : `all-time-${dayOf(now, zone)}`;
  return `lkup-report-${nameSlug(name)}-${days}.${ext}`;
}
