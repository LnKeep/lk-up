// A tiny .xlsx writer for the tests of `xlsx-read.ts` (contracts §140): the parts Excel writes,
// with the strings shared, inline or rich as a test asks, cell styles for dates, and a raw
// worksheet or shared-strings XML when a test needs a shape no builder would produce. Test code
// only: the app never writes workbooks here.

import { strToU8, zipSync } from "fflate";

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface FixtureCell {
  v: string | number | boolean;
  /** How the value is stored; text is a shared string unless told otherwise. */
  t?: "s" | "inlineStr" | "str" | "b" | "e" | "n";
  /** The cell style, an index into `styles`. */
  s?: number;
  /** A formula; `v` is its cached result. */
  f?: string;
}

export interface FixtureSheet {
  name: string;
  /** Cells by reference (`B3`); a plain string is a shared string, a plain number a number. */
  cells?: Record<string, FixtureCell | string | number>;
  /** The whole worksheet XML instead of `cells`. */
  xml?: string;
  hidden?: boolean;
}

export interface FixtureWorkbook {
  sheets: FixtureSheet[];
  /** The number format id of each cell style (`cellXfs`); custom codes come from `numFmts`. */
  styles?: number[];
  numFmts?: Record<number, string>;
  date1904?: boolean;
  /** The shared strings part as given, instead of the strings collected from the cells. */
  sharedStringsXml?: string;
  /** Sheet targets in the relationships as `/xl/worksheets/sheetN.xml` instead of relative. */
  absoluteTargets?: boolean;
  /** More zip entries (a picture, document properties) to show they are ignored. */
  extra?: Record<string, string>;
}

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Text as Excel writes it: entities, and `_x` escaped so a literal `_x0041_` survives. */
export function escapeXlsxText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/_x([0-9A-Fa-f]{4})_/g, "_x005F_x$1_");
}

/** 0 → A, 25 → Z, 26 → AA. */
export function columnName(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function colOf(ref: string): number {
  let c = 0;
  for (const ch of ref.replace(/[0-9]+$/, "").toUpperCase()) c = c * 26 + ch.charCodeAt(0) - 64;
  return c;
}

function rowOf(ref: string): number {
  return Number(/[0-9]+$/.exec(ref)?.[0] ?? 0);
}

function sheetXml(
  cells: Record<string, FixtureCell | string | number>,
  shared: (s: string) => number,
): string {
  const byRow = new Map<number, string[]>();
  const refs = Object.keys(cells).sort((a, b) => rowOf(a) - rowOf(b) || colOf(a) - colOf(b));
  for (const ref of refs) {
    const raw = cells[ref];
    if (raw === undefined) continue;
    const cell: FixtureCell = typeof raw === "object" ? raw : { v: raw };
    const t =
      cell.t ?? (typeof cell.v === "string" ? "s" : typeof cell.v === "boolean" ? "b" : "n");
    let inner: string;
    if (t === "s") inner = `<v>${shared(String(cell.v))}</v>`;
    else if (t === "inlineStr") {
      inner = `<is><t xml:space="preserve">${escapeXlsxText(String(cell.v))}</t></is>`;
    } else if (t === "b") inner = `<v>${cell.v ? 1 : 0}</v>`;
    else inner = `<v>${escapeXlsxText(String(cell.v))}</v>`;
    const f = cell.f ? `<f>${escapeXlsxText(cell.f)}</f>` : "";
    const s = cell.s === undefined ? "" : ` s="${cell.s}"`;
    const tAttr = t === "n" ? "" : ` t="${t}"`;
    const row = rowOf(ref);
    let list = byRow.get(row);
    if (!list) {
      list = [];
      byRow.set(row, list);
    }
    list.push(`<c r="${ref}"${s}${tAttr}>${f}${inner}</c>`);
  }
  const rows = [...byRow.entries()].map(([r, cs]) => `<row r="${r}">${cs.join("")}</row>`).join("");
  return (
    `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><dimension ref="A1"/>` +
    `<sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/>` +
    `<sheetData>${rows}</sheetData>` +
    `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`
  );
}

/** The bytes of a workbook. */
export function buildXlsx(wb: FixtureWorkbook): Uint8Array<ArrayBuffer> {
  const strings: string[] = [];
  const index = new Map<string, number>();
  const shared = (s: string): number => {
    let i = index.get(s);
    if (i === undefined) {
      i = strings.length;
      strings.push(s);
      index.set(s, i);
    }
    return i;
  };
  const files: Record<string, Uint8Array> = {};
  const sheetTags: string[] = [];
  const sheetRels: string[] = [];
  wb.sheets.forEach((sheet, i) => {
    const n = i + 1;
    sheetTags.push(
      `<sheet name="${escapeXlsxText(sheet.name)}" sheetId="${n}" r:id="rId${n}"${
        sheet.hidden ? ' state="hidden"' : ""
      }/>`,
    );
    const target = wb.absoluteTargets ? `/xl/worksheets/sheet${n}.xml` : `worksheets/sheet${n}.xml`;
    sheetRels.push(`<Relationship Id="rId${n}" Type="${NS_REL}/worksheet" Target="${target}"/>`);
    files[`xl/worksheets/sheet${n}.xml`] = strToU8(
      sheet.xml ?? sheetXml(sheet.cells ?? {}, shared),
    );
  });
  const n = wb.sheets.length;
  const styles = wb.styles ?? [0];
  const numFmts = Object.entries(wb.numFmts ?? {});
  files["[Content_Types].xml"] = strToU8(
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      wb.sheets
        .map(
          (_, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join("") +
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
  );
  files["_rels/.rels"] = strToU8(
    `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  files["xl/workbook.xml"] = strToU8(
    `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><workbookPr${
      wb.date1904 ? ' date1904="1"' : ""
    }/><sheets>${sheetTags.join("")}</sheets></workbook>`,
  );
  files["xl/_rels/workbook.xml.rels"] = strToU8(
    `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${sheetRels.join("")}` +
      `<Relationship Id="rId${n + 1}" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/>` +
      `<Relationship Id="rId${n + 2}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`,
  );
  files["xl/sharedStrings.xml"] = strToU8(
    wb.sharedStringsXml ??
      `${XML_HEAD}<sst xmlns="${NS_MAIN}" count="${strings.length}" uniqueCount="${strings.length}">${strings
        .map((s) => `<si><t xml:space="preserve">${escapeXlsxText(s)}</t></si>`)
        .join("")}</sst>`,
  );
  files["xl/styles.xml"] = strToU8(
    `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">${
      numFmts.length
        ? `<numFmts count="${numFmts.length}">${numFmts
            .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${escapeXlsxText(code)}"/>`)
            .join("")}</numFmts>`
        : ""
    }<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
      `<fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="${styles.length}">${styles
        .map(
          (id) =>
            `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0"${id ? ' applyNumberFormat="1"' : ""}/>`,
        )
        .join("")}</cellXfs></styleSheet>`,
  );
  for (const [name, text] of Object.entries(wb.extra ?? {})) files[name] = strToU8(text);
  return zipSync(files, { level: 6 });
}

/** A workbook as a `File`, for the component tests. */
export function xlsxFile(wb: FixtureWorkbook, name = "book.xlsx"): File {
  return new File([buildXlsx(wb)], name, { type: XLSX_MIME });
}
