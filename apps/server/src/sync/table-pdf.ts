// A list as a table PDF (contracts §70.2; plan 6.1 П1, parity A9 "lists with print", C 17): the
// same paper for every list of the app — work orders, requests, assets, parts, PM, documents,
// procedures — with whatever filters the person set. The server only typesets: the client sends
// the title, the filters in words, the column labels and the cells exactly as its screen shows
// them, so nothing is read from the plant's data here and no permission beyond a session is
// needed. Landscape A4 or Letter by the person's site (the §66 rule), the organization's logo and
// name, the title, the filters, «Rows: N», then the table — its header row repeated at the top of
// every page — and a footer «Printed <date> by <name>» / «Page n of N» on each page. Drawn in
// Helvetica, and again in DejaVu Sans when a cell holds what Helvetica cannot draw (§66.9). The
// same body makes the Excel file (`xlsx.ts`, contracts §70.3). The organization's document theme
// (§135) gives the band, the accent title, the tinted header row and the zebra rows.

import { DOC_THEME_DEFAULT, type DocTheme } from "@lkup/schema";
import {
  CHART_CATEGORIES_MAX,
  CHART_SERIES_MAX,
  PRINT_CHART_LABEL_MAX,
  PRINT_KPIS_MAX,
  type PrintChart,
  type PrintKpi,
} from "@lkup/schema/report-data";
import { type Color, PDFDocument } from "pdf-lib";
import { type NotifyLocale, pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import {
  drawChart,
  drawKpis,
  lineHeight,
  type Paper,
  type PdfImageBytes,
  Sheet,
} from "./pdf-layout.ts";

/** Contracts §70.2: the largest table the routes accept. */
export const TABLE_MAX_ROWS = 5000;
export const TABLE_MAX_COLUMNS = 16;
export const TABLE_CELL_MAX = 500;
export const TABLE_TITLE_MAX = 200;
export const TABLE_FILTERS_MAX = 2000;
/** A request body larger than this is refused before it is parsed (`too_large`). */
export const TABLE_BODY_MAX_BYTES = 64 * 1024 * 1024;

export interface TableColumn {
  label: string;
  /** `end`: right-aligned (numbers). */
  align?: "start" | "end";
  /** The Excel file writes plain numbers of this column as number cells (§70.3). */
  numeric?: boolean;
  /** How Excel shows them: money (two decimals) or a unit price (two to four). */
  format?: "money" | "price";
}

export interface TableRequest {
  /** The list (`work_orders`, `parts`…): the file's name and the audit. */
  list: string;
  title: string;
  /** The filters, search and sort in words, as the client's print view says them. */
  filters: string;
  columns: TableColumn[];
  /** One cell per column, as text; a short row is padded with empty cells. */
  rows: string[][];
  /** A report's chart, drawn above the table (contracts §135.7); the Excel file ignores it. */
  chart?: PrintChart;
  /** A report's KPI strip, drawn above the chart (contracts §135.8); the Excel file ignores it. */
  kpis?: PrintKpi[];
}

export type TableParse =
  | { ok: true; table: TableRequest }
  | { ok: false; error: "invalid" | "too_large"; detail: string };

const LIST = /^[a-z][a-z0-9_]{0,39}$/;

/** Checks a `POST /api/print/table.*` body (contracts §70.2: ≤ 5 000 rows × ≤ 16 columns, cells ≤ 500). */
export function parseTableRequest(body: unknown): TableParse {
  const bad = (detail: string): TableParse => ({ ok: false, error: "invalid", detail });
  const big = (detail: string): TableParse => ({ ok: false, error: "too_large", detail });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad("body");
  const b = body as Record<string, unknown>;
  if (typeof b.list !== "string" || !LIST.test(b.list)) return bad("list");
  if (typeof b.title !== "string") return bad("title");
  if (b.title.length > TABLE_TITLE_MAX) return big("title");
  const filters = b.filters ?? "";
  if (typeof filters !== "string") return bad("filters");
  if (filters.length > TABLE_FILTERS_MAX) return big("filters");
  if (!Array.isArray(b.columns) || b.columns.length === 0) return bad("columns");
  if (b.columns.length > TABLE_MAX_COLUMNS) return big("columns");
  const columns: TableColumn[] = [];
  for (const raw of b.columns) {
    if (typeof raw !== "object" || raw === null) return bad("columns");
    const c = raw as Record<string, unknown>;
    if (typeof c.label !== "string") return bad("columns");
    if (c.label.length > TABLE_CELL_MAX) return big("columns");
    if (c.align !== undefined && c.align !== "start" && c.align !== "end") return bad("columns");
    if (c.numeric !== undefined && typeof c.numeric !== "boolean") return bad("columns");
    if (c.format !== undefined && c.format !== "money" && c.format !== "price") {
      return bad("columns");
    }
    columns.push({
      label: c.label,
      ...(c.align ? { align: c.align } : {}),
      ...(c.numeric ? { numeric: true } : {}),
      ...(c.format ? { format: c.format } : {}),
    });
  }
  if (!Array.isArray(b.rows)) return bad("rows");
  if (b.rows.length > TABLE_MAX_ROWS) return big("rows");
  const rows: string[][] = [];
  for (const raw of b.rows) {
    if (!Array.isArray(raw) || raw.length > columns.length) return bad("rows");
    const row: string[] = [];
    for (const cell of raw) {
      if (typeof cell !== "string") return bad("rows");
      if (cell.length > TABLE_CELL_MAX) return big("cell");
      row.push(cell);
    }
    while (row.length < columns.length) row.push("");
    rows.push(row);
  }
  let chart: PrintChart | undefined;
  if (b.chart !== undefined && b.chart !== null) {
    const parsed = parseChart(b.chart);
    if (!parsed) return bad("chart");
    chart = parsed;
  }
  let kpis: PrintKpi[] | undefined;
  if (b.kpis !== undefined && b.kpis !== null) {
    const parsed = parseKpis(b.kpis);
    if (!parsed) return bad("kpis");
    kpis = parsed;
  }
  return {
    ok: true,
    table: {
      list: b.list,
      title: b.title,
      filters,
      columns,
      rows,
      ...(chart ? { chart } : {}),
      ...(kpis ? { kpis } : {}),
    },
  };
}

/** One to four tiles of short words (contracts §135.8); null for anything else. */
export function parseKpis(raw: unknown): PrintKpi[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PRINT_KPIS_MAX) return null;
  const out: PrintKpi[] = [];
  for (const k of raw) {
    if (typeof k !== "object" || k === null) return null;
    const { label: name, value, note } = k as Record<string, unknown>;
    if (!label(name) || !label(value)) return null;
    if (note !== undefined && note !== null && !label(note)) return null;
    out.push({ label: name, value, ...(typeof note === "string" && note !== "" ? { note } : {}) });
  }
  return out;
}

const label = (v: unknown): v is string =>
  typeof v === "string" && v.length <= PRINT_CHART_LABEL_MAX;

/** A chart as `PrintChart` says (contracts §135.7), within its limits; null for anything else. */
export function parseChart(raw: unknown): PrintChart | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (c.kind !== "bar" && c.kind !== "line") return null;
  if (typeof c.stacked !== "boolean" || !label(c.valueLabel)) return null;
  if (!Array.isArray(c.categories) || c.categories.length === 0) return null;
  if (c.categories.length > CHART_CATEGORIES_MAX || !c.categories.every(label)) return null;
  const hidden = c.hidden ?? 0;
  if (typeof hidden !== "number" || !Number.isSafeInteger(hidden) || hidden < 0) return null;
  if (!Array.isArray(c.series) || c.series.length === 0 || c.series.length > CHART_SERIES_MAX + 1)
    return null;
  const series: PrintChart["series"] = [];
  for (const s of c.series) {
    if (typeof s !== "object" || s === null) return null;
    const { label: name, values } = s as { label?: unknown; values?: unknown };
    if (!label(name) || !Array.isArray(values) || values.length !== c.categories.length)
      return null;
    if (!values.every((v) => v === null || (typeof v === "number" && Number.isFinite(v))))
      return null;
    series.push({ label: name, values: values as Array<number | null> });
  }
  return {
    kind: c.kind,
    stacked: c.stacked,
    valueLabel: c.valueLabel,
    categories: c.categories as string[],
    series,
    hidden,
  };
}

export interface TablePdfInput {
  table: TableRequest;
  lang: NotifyLocale;
  orgName: string;
  logo: PdfImageBytes | null;
  paper: Paper;
  /** «Printed <date> by <name>»: the moment already in the site's words. */
  printedAt: string;
  printedBy: string;
  now: number;
  /** The organization's document theme (contracts §135.1); the default when absent. */
  theme?: DocTheme;
}

const SIZE = 8;
/** The space around a cell's text: left and right of it, and under each row. */
const PAD = 4;
/** A column never narrower than this, unless its content is. */
const MIN_COLUMN = 44;
/** A column's natural width is capped: a long description wraps instead of taking the page. */
const MAX_SHARE = 0.4;

export async function tablePdf(input: TablePdfInput): Promise<Uint8Array> {
  // Contracts §66.9, §135.4: the theme's font, or Helvetica and DejaVu Sans for what it cannot draw.
  return renderInTheme(input.theme ?? DOC_THEME_DEFAULT, (fonts) => renderTable(input, fonts));
}

/**
 * The widths of the columns, in points, filling `available`: each column's natural width (its
 * widest line, header included, capped at `MAX_SHARE` of the page) when they all fit, spread
 * evenly over the slack; else every column gets its minimum and the rest is shared by how much
 * more each one wants.
 */
export function columnWidths(natural: readonly number[], available: number): number[] {
  const want = natural.map((w) => Math.min(Math.max(w, 1), available * MAX_SHARE));
  const total = want.reduce((a, b) => a + b, 0);
  if (total <= available) {
    const extra = (available - total) / want.length;
    return want.map((w) => w + extra);
  }
  const mins = want.map((w) => Math.min(w, MIN_COLUMN));
  const minTotal = mins.reduce((a, b) => a + b, 0);
  if (minTotal >= available) return want.map((w) => (w / total) * available);
  const more = want.map((w, i) => w - (mins[i] ?? 0));
  const moreTotal = more.reduce((a, b) => a + b, 0);
  const left = available - minTotal;
  return mins.map((m, i) => m + (moreTotal > 0 ? ((more[i] ?? 0) / moreTotal) * left : 0));
}

async function renderTable(
  input: TablePdfInput,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const { table, lang } = input;
  const doc = await PDFDocument.create();
  doc.setTitle(table.title);
  doc.setAuthor(input.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setLanguage(lang);
  doc.setCreationDate(new Date(input.now));
  doc.setModificationDate(new Date(input.now));
  const sheet = await Sheet.create(doc, input.paper, fonts, true, input.theme);

  // ----- the head: the band and the logo, the title, the filters, the count -----
  await sheet.header({ logo: input.logo, orgName: input.orgName, kind: "" });
  sheet.paragraph(table.title, { size: 15, bold: true, color: sheet.accent });
  sheet.space(2);
  if (table.filters.trim() !== "") sheet.paragraph(table.filters, { size: 9, color: sheet.muted });
  sheet.paragraph(pdfWord(lang, "table_rows", { n: String(table.rows.length) }), {
    size: 9,
    color: sheet.muted,
  });
  sheet.space(8);

  // ----- a report's KPI strip (contracts §135.8) and chart (§135.7) -----
  if (table.kpis) drawKpis(sheet, table.kpis);
  if (table.chart) {
    const numbers = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
    drawChart(
      sheet,
      table.chart,
      (n) => numbers.format(n),
      table.chart.hidden > 0
        ? pdfWord(lang, "chart_more", { n: String(table.chart.hidden) })
        : null,
    );
  }

  // ----- the table -----
  const lh = lineHeight(SIZE);
  const widest = (text: string, bold: boolean) =>
    Math.max(0, ...text.split(/\r\n?|\n/).map((line) => sheet.measure(line, SIZE, bold)));
  const natural = table.columns.map((c, i) => {
    let w = widest(c.label, true);
    for (const row of table.rows) w = Math.max(w, widest(row[i] ?? "", false));
    return w + 2 * PAD;
  });
  const widths = columnWidths(natural, sheet.width);
  const xs: number[] = [];
  let x = sheet.left;
  for (const w of widths) {
    xs.push(x);
    x += w;
  }
  const cellLines = (text: string, i: number, bold: boolean) =>
    sheet.wrap(text, SIZE, Math.max(1, (widths[i] ?? 0) - 2 * PAD), bold);
  const drawCells = (cells: readonly string[][], bold: boolean, color?: Color) => {
    table.columns.forEach((c, i) => {
      let y = sheet.y - PAD / 2;
      const left = (xs[i] ?? sheet.left) + PAD;
      const inner = (widths[i] ?? 0) - 2 * PAD;
      for (const line of cells[i] ?? []) {
        const tx = c.align === "end" ? left + inner - sheet.measure(line, SIZE, bold) : left;
        sheet.draw(line, tx, y - SIZE, { size: SIZE, bold, color });
        y -= lh;
      }
    });
  };
  const headerCells = table.columns.map((c, i) => cellLines(c.label, i, true));
  const headerH = Math.max(...headerCells.map((l) => l.length)) * lh + PAD;
  // Contracts §135.2: a tinted header row with accent titles, zebra rows; `classic` draws lines only.
  const banded = sheet.style.band;
  const header = () => {
    sheet.ensure(headerH + lh + PAD);
    sheet.rowFill(headerH, sheet.style.headerFill);
    drawCells(headerCells, true, banded ? sheet.accent : undefined);
    sheet.y -= headerH;
    sheet.page.drawLine({
      start: { x: sheet.left, y: sheet.y },
      end: { x: sheet.right, y: sheet.y },
      thickness: 0.8,
      color: banded ? sheet.primary : sheet.muted,
    });
  };
  // A row taller than a page is cut where the page ends (a 500-character cell in a narrow column).
  const maxLines = Math.max(1, Math.floor((sheet.top - sheet.bottom - headerH - PAD) / lh));
  header();
  table.rows.forEach((row, r) => {
    const cells = table.columns.map((_, i) => {
      const lines = cellLines(row[i] ?? "", i, false);
      return lines.length > maxLines ? [...lines.slice(0, maxLines - 1), "…"] : lines;
    });
    const height = Math.max(1, ...cells.map((l) => l.length)) * lh + PAD;
    const before = sheet.pages.length;
    sheet.ensure(height);
    if (sheet.pages.length !== before) header();
    if (r % 2 === 1) sheet.rowFill(height, sheet.style.zebra);
    drawCells(cells, false);
    sheet.y -= height;
    sheet.page.drawLine({
      start: { x: sheet.left, y: sheet.y },
      end: { x: sheet.right, y: sheet.y },
      thickness: 0.3,
      color: sheet.ruleColor,
    });
  });

  // ----- the footer of every page -----
  sheet.footerLines(
    pdfWord(lang, "printed", { date: input.printedAt, name: input.printedBy }),
    (page, pages) => pdfWord(lang, "table_page", { page: String(page), pages: String(pages) }),
  );
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}
