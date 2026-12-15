// The LineKeeper Up template workbook (contracts §141): one .xlsx with a Read-me sheet and one sheet
// per import, built from `import-templates.ts` with `xlsx-write.ts`. Each import sheet has the
// importer's column names in row 1 (bold, frozen, with a filter), the example rows in grey, a
// format per column (codes as text, dates as dates, money with two decimals), a drop-down where the
// importer takes a fixed set of words, helper columns with formulas for working in Excel (the
// import ignores them) and a highlight for what needs attention. Deterministic: the same bytes on
// every build, so the committed file can be checked.

import {
  type CellFormat,
  type HelperColumn,
  type SheetTemplate,
  TEMPLATE_SHEETS,
  type TemplateColumn,
  type TemplateKey,
} from "./import-templates.ts";
import {
  columnName,
  MAX_ROW,
  writeXlsx,
  type XlsxCell,
  type XlsxCondition,
  type XlsxSheet,
  type XlsxStyle,
  type XlsxValidation,
} from "./xlsx-write.ts";

export const TEMPLATE_WORKBOOK_NAME = "lk-up-templates.xlsx";
export const EXAMPLE_WORKBOOK_NAME = "lk-up-templates-example.xlsx";
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const README_SHEET = "Read me";
export const SITE_URL = "https://lnkeep.tech/up";

const FORMATS: Record<CellFormat, string> = {
  text: "@",
  date: "yyyy-mm-dd",
  datetime: "yyyy-mm-dd hh:mm",
  money: "0.00",
  integer: "0",
  number: "General",
};

const GREY = "FF7F7F7F";
const TAB_COLORS: Record<string, string> = {
  assets: "FF2E75B6",
  parts: "FF70AD47",
  people: "FFFFC000",
  pm: "FF7030A0",
  work_orders: "FFC00000",
};

/** Styles by content, each written once. */
class Styles {
  readonly list: XlsxStyle[] = [{}];
  private readonly index = new Map<string, number>();

  of(style: XlsxStyle): number {
    const key = JSON.stringify(style);
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.list.length;
      this.list.push(style);
      this.index.set(key, i);
    }
    return i;
  }
}

const DAY_MS = 86_400_000;

/** `2026-10-05` or `2025-03-04 08:15` → the 1900-system serial; other text stays text. */
export function serialOf(text: string): number | string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(text);
  if (!m) return text;
  const days =
    (Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - Date.UTC(1899, 11, 30)) / DAY_MS;
  const frac = m[4] ? (Number(m[4]) * 60 + Number(m[5])) / 1440 : 0;
  return days + frac;
}

/** An example cell's value as the workbook stores it: dates and numbers as numbers. */
function exampleValue(text: string, format: CellFormat | undefined): string | number | null {
  if (text === "") return null;
  if (format === "date" || format === "datetime") return serialOf(text);
  if (format === "money" || format === "integer" || format === "number") {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  return text;
}

/** `{header}` → the column's letter, `{r}` → the row. */
function formula(text: string, letters: ReadonlyMap<string, string>, row: number | string): string {
  return text.replace(/\{r\}/g, String(row)).replace(/\{([^}]+)\}/g, (m, name: string) => {
    const letter = letters.get(name);
    if (!letter) throw new Error(`unknown column ${name} in ${text}`);
    return typeof row === "number" ? letter : `$${letter}`;
  });
}

function importSheet(
  t: SheetTemplate,
  styles: Styles,
  data?: readonly (readonly string[])[],
): XlsxSheet {
  const examples = data ?? t.examples;
  const plain = data !== undefined;
  const all: (TemplateColumn | HelperColumn)[] = [...t.columns, ...(t.helpers ?? [])];
  const letters = new Map<string, string>(all.map((c, i) => [c.header, columnName(i)]));
  const header = styles.of({ font: { bold: true }, fill: "FFD9D9D9", bottomBorder: true });
  const helperHeader = styles.of({
    font: { bold: true, color: "FF1F4E79" },
    fill: "FFDDEBF7",
    bottomBorder: true,
  });
  const columnStyle = (c: TemplateColumn | HelperColumn): number | undefined =>
    c.format && c.format !== "number" ? styles.of({ numFmt: FORMATS[c.format] }) : undefined;
  const exampleStyle = (c: TemplateColumn | HelperColumn): number =>
    styles.of({
      ...(c.format && c.format !== "number" ? { numFmt: FORMATS[c.format] } : {}),
      font: { italic: true, color: GREY },
      fill: "FFF2F2F2",
    });
  const rows: XlsxCell[][] = [
    all.map((c, i) => ({ v: c.header, s: i < t.columns.length ? header : helperHeader })),
  ];
  examples.forEach((example, e) => {
    rows.push(
      all.map((c, i) => {
        const helper = i >= t.columns.length ? (c as HelperColumn) : null;
        const style = plain ? columnStyle(c) : exampleStyle(c);
        if (helper?.formula) return { v: { f: formula(helper.formula, letters, e + 2) }, s: style };
        return { v: exampleValue(example[i] ?? "", c.format), s: style };
      }),
    );
  });
  // The helper formulas on every row below, so a typed row gets them without copying down.
  const formulaColumns = (t.helpers ?? []).filter((h) => h.formula);
  if (formulaColumns.length) {
    for (let r = examples.length + 2; r <= MAX_ROW; r++) {
      const row: XlsxCell[] = [];
      for (const h of formulaColumns) {
        const i = all.indexOf(h);
        row[i] = { v: { f: formula(h.formula ?? "", letters, r) }, s: columnStyle(h) };
      }
      rows.push(Array.from(row, (c) => c ?? { v: null }));
    }
  }
  const validations: XlsxValidation[] = [];
  all.forEach((c, i) => {
    const ref = `${columnName(i)}2:${columnName(i)}${MAX_ROW}`;
    const list = "list" in c ? c.list : undefined;
    if (list)
      validations.push({ ref, type: "list", values: list, strict: !("open" in c && c.open) });
    else if (c.format === "date" || c.format === "datetime")
      validations.push({ ref, type: "date" });
    else if (c.format === "integer") validations.push({ ref, type: "whole", min: 0 });
    else if (c.format === "money" || c.format === "number") {
      validations.push({ ref, type: "decimal", min: 0 });
    }
  });
  const conditions: XlsxCondition[] = (t.highlights ?? []).map((h) => {
    const letter = letters.get(h.column);
    if (!letter) throw new Error(`unknown column ${h.column}`);
    return {
      ref: `${letter}2:${letter}${MAX_ROW}`,
      formula: formula(h.when, letters, "2"),
      dxf: h.tone === "red" ? 0 : 1,
    };
  });
  const last = columnName(all.length - 1);
  return {
    name: t.sheet,
    columns: all.map((c) => ({ width: c.width ?? 12, style: columnStyle(c) })),
    rows,
    freezeRows: 1,
    autoFilter: `A1:${last}${MAX_ROW}`,
    validations,
    conditions,
    tabColor: TAB_COLORS[t.key],
  };
}

/** The lines of the Read-me sheet: how to use the workbook, then every column of every sheet. */
export function readmeLines(
  opts: WorkbookOptions = {},
): { text: string; kind: "title" | "section" | "text" | "blank" }[] {
  const filled = opts.data !== undefined;
  const lines: { text: string; kind: "title" | "section" | "text" | "blank" }[] = [
    { text: opts.title ?? "LineKeeper Up — maintenance templates", kind: "title" },
    { text: "", kind: "blank" },
    ...(opts.intro ? [{ text: opts.intro, kind: "text" as const }] : []),
    {
      text: "Fill the sheets you need: Assets, Parts, People, PM schedules, Work orders. One row per record. Keep the first row: those are the column names LineKeeper Up imports by.",
      kind: "text",
    },
    filled
      ? {
          text: "The rows are a filled example: replace them with your plant, or delete them.",
          kind: "text",
        }
      : {
          text: "Grey rows are examples: replace them with your data, or delete them.",
          kind: "text",
        },
    {
      text: "Codes stay text (the columns are formatted so that 007 stays 007). Dates are dates: type them as you always do; they import as YYYY-MM-DD.",
      kind: "text",
    },
    {
      text: "Drop-down cells take the listed values; the importer understands the Spanish words too (operativo, máquina, semana…).",
      kind: "text",
    },
    {
      text: "Columns with a blue header (next due, stock value) are for working in Excel; the import ignores them.",
      kind: "text",
    },
    {
      text: "Work in Excel as long as you like. To move into LineKeeper Up: Assets → Import, choose this file, pick the sheet, check the preview, press Import. Then Parts, Settings → People, PM → Import and Work orders → Import, in that order. Importing the same file again updates the records instead of making copies (choose «update it from the file»).",
      kind: "text",
    },
    {
      text: `LineKeeper Up is a free CMMS that runs on your own Mac or Windows PC and on the technicians' phones: ${SITE_URL}`,
      kind: "text",
    },
  ];
  for (const t of TEMPLATE_SHEETS) {
    lines.push({ text: "", kind: "blank" }, { text: `${t.sheet} — ${t.page}`, kind: "section" });
    for (const c of t.columns) {
      const values = c.list ? ` Values: ${c.list.join(", ")}${c.open ? " or your own" : ""}.` : "";
      lines.push({ text: `${c.header} — ${c.note}${values}`, kind: "text" });
    }
    for (const h of t.helpers ?? []) lines.push({ text: `${h.header} — ${h.note}`, kind: "text" });
    for (const h of t.highlights ?? []) {
      lines.push({ text: `Highlighted in ${h.tone}: ${h.note} (${h.column}).`, kind: "text" });
    }
  }
  return lines;
}

function readmeSheet(styles: Styles, opts: WorkbookOptions): XlsxSheet {
  const title = styles.of({ font: { bold: true, size: 14 } });
  const section = styles.of({ font: { bold: true }, valign: "top" });
  const text = styles.of({ wrap: true, valign: "top" });
  return {
    name: README_SHEET,
    columns: [{ width: 110 }],
    rows: readmeLines(opts).map((l) => [
      { v: l.text, s: l.kind === "title" ? title : l.kind === "section" ? section : text },
    ]),
    tabColor: "FF595959",
  };
}

export interface WorkbookOptions {
  /** Rows per sheet (without the header) instead of the examples; written in the plain style. */
  data?: Partial<Record<TemplateKey, readonly (readonly string[])[]>>;
  /** A line after the Read-me's title: what the filled example is. */
  intro?: string;
  title?: string;
}

/** The bytes of the workbook: Read me first, then the five import sheets. */
export function buildTemplateWorkbook(opts: WorkbookOptions = {}): Uint8Array<ArrayBuffer> {
  const styles = new Styles();
  const readme = readmeSheet(styles, opts);
  const sheets = TEMPLATE_SHEETS.map((t) => importSheet(t, styles, opts.data?.[t.key]));
  return writeXlsx({
    sheets: [readme, ...sheets],
    styles: styles.list,
    dxfs: [
      { font: { color: "FF9C0006" }, fill: "FFFFC7CE" },
      { font: { color: "FF9C5700" }, fill: "FFFFEB9C" },
    ],
    title: opts.title ?? "LineKeeper Up — maintenance templates",
    creator: "LineKeeper Up",
  });
}
