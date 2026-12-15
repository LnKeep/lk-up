// A list as a table PDF or an Excel file with its current filters (contracts §70.2–70.3): the
// client sends what its screen shows — the list's title, the filters in words, the column labels
// and every filtered row as text (not only the hundred rendered) — to `POST
// /api/print/table.pdf?lang=` or `POST /api/print/table.xlsx`; the server only typesets it, so
// any signed-in person may ask. The PDF takes the printed columns and cells (`text`); the Excel
// file takes the CSV's (§56: `csv` where a column has one, the CSV-only unit columns too), so a
// numeric column holds plain numbers the server writes as number cells. Online only; the file is
// saved through `saveBlob` (a download, or the share sheet in the app).

import type { PrintChart, PrintKpi } from "@lkup/schema/report-data";
import type { ListColumn } from "../components/list/types.ts";
import type { ExportFile } from "./export.ts";
import { fetchServerFile, pdfLang } from "./wo-pdf.ts";

/** Contracts §70.2: the largest table the server takes. */
export const TABLE_MAX_ROWS = 5000;
export const TABLE_MAX_COLUMNS = 16;
export const TABLE_CELL_MAX = 500;
export const TABLE_TITLE_MAX = 200;
export const TABLE_FILTERS_MAX = 2000;

export interface TableBodyColumn {
  label: string;
  align?: "start" | "end";
  numeric?: boolean;
  format?: "money" | "price";
}

export interface TableBody {
  list: string;
  title: string;
  filters: string;
  columns: TableBodyColumn[];
  rows: string[][];
  /** A report's chart (contracts §135.7): the PDF draws it above the table. */
  chart?: PrintChart;
  /** A report's KPI strip (contracts §135.8): the PDF draws it above the chart. */
  kpis?: PrintKpi[];
}

export type TableKind = "pdf" | "xlsx";

/** A cell within the server's limit (a longer text is cut with an ellipsis). */
function cell(text: string): string {
  return text.length > TABLE_CELL_MAX ? `${text.slice(0, TABLE_CELL_MAX - 1)}…` : text;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The body for the table PDF (the printed columns, their cells as the screen shows them) or the
 * Excel file (the CSV's columns and cells). At most `TABLE_MAX_COLUMNS` columns; the rows are all
 * of them — the caller refuses a list longer than `TABLE_MAX_ROWS` before asking.
 */
export function tableBody<Row>(
  kind: TableKind,
  list: string,
  title: string,
  filters: string,
  columns: readonly ListColumn<Row>[],
  rows: readonly Row[],
): TableBody {
  const shown = (kind === "pdf" ? columns.filter((c) => !c.csvOnly) : [...columns]).slice(
    0,
    TABLE_MAX_COLUMNS,
  );
  return {
    list,
    title: clip(title, TABLE_TITLE_MAX),
    filters: clip(filters, TABLE_FILTERS_MAX),
    columns: shown.map((c) => ({
      label: cell(c.header),
      ...(c.numeric ? { align: "end" as const, numeric: true } : {}),
      ...(c.numeric && c.format ? { format: c.format } : {}),
    })),
    rows: rows.map((r) => shown.map((c) => cell((kind === "pdf" ? c.text : (c.csv ?? c.text))(r)))),
  };
}

/** A Reports block's table (contracts §42): what the screen shows, and the CSV's when it differs. */
export interface ShownTable {
  columns: readonly string[];
  rows: readonly (readonly string[])[];
  csv?: { columns: readonly string[]; rows: readonly (readonly string[])[] };
}

/**
 * Contracts §95.2: a Reports block as a table PDF (the table as shown) or an Excel file (the
 * CSV's table — a number alone, its unit a column of its own — so the sheet holds number cells).
 * The columns from `numericFrom` on are numbers (right-aligned; a plain number becomes a number
 * cell in Excel, anything else stays text). Same limits as a list: at most `TABLE_MAX_COLUMNS`
 * columns, cells and words cut to the server's limits.
 */
export function reportTableBody(
  kind: TableKind,
  list: string,
  title: string,
  filters: string,
  table: ShownTable,
  numericFrom: number,
): TableBody {
  const written = kind === "pdf" ? table : (table.csv ?? table);
  const count = Math.min(written.columns.length, TABLE_MAX_COLUMNS);
  return {
    list,
    title: clip(title, TABLE_TITLE_MAX),
    filters: clip(filters, TABLE_FILTERS_MAX),
    columns: written.columns.slice(0, count).map((label, i) => ({
      label: cell(label),
      ...(i >= numericFrom ? { align: "end" as const, numeric: true } : {}),
    })),
    rows: written.rows
      .slice(0, TABLE_MAX_ROWS)
      .map((row) => Array.from({ length: count }, (_, i) => cell(row[i] ?? ""))),
  };
}

export function tablePath(kind: TableKind, locale: string): string {
  return kind === "pdf" ? `/api/print/table.pdf?lang=${pdfLang(locale)}` : "/api/print/table.xlsx";
}

type FetchLike = typeof fetch;

/** Asks the server for the file; a refusal is a `SyncError` with its code (`too_large`…). */
export function fetchTableFile(
  kind: TableKind,
  body: TableBody,
  locale: string,
  fetchFn?: FetchLike,
): Promise<ExportFile> {
  const fallback = `lkup-${body.list.replaceAll("_", "-")}.${kind}`;
  return fetchServerFile(tablePath(kind, locale), fallback, { method: "POST", body }, fetchFn);
}
