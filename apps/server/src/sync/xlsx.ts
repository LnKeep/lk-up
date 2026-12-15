// A one-sheet Excel workbook (contracts §70.3; plan 6.1 П1, parity A9 "Excel / PDF of reports"):
// an `.xlsx` is a zip of XML parts, written here with `fflate` (already a server dependency) —
// no spreadsheet library. Six parts: `[Content_Types].xml`, `_rels/.rels`, `xl/workbook.xml`,
// `xl/_rels/workbook.xml.rels`, `xl/styles.xml` (a regular and a bold font, two number formats)
// and `xl/worksheets/sheet1.xml`. The first row is the header, bold and frozen; every other cell
// is an inline string, XML-escaped with the characters XML refuses removed — so a text that
// starts with `=`, `+`, `-` or `@` is a string, never a formula (no `<f>` is ever written) —
// except in a column that says `numeric`, where a plain number (`12`, `-3`, `38.50`, the CSV's
// form of contracts §59.3) becomes a number cell; anything else there stays text. Dates stay text
// in the reader's format (no date serials: no time-zone surprises). Column widths follow the
// longest cell, capped.

import { strToU8, zipSync } from "fflate";

export interface XlsxColumn {
  label: string;
  /** Plain numbers in this column are number cells (else every cell is text). */
  numeric?: boolean;
  /** How a number cell shows: money with two decimals, a unit price with two to four (§67). */
  format?: "money" | "price";
}

export interface XlsxSheet {
  /** The sheet's tab name (cleaned: at most 31 characters, none of `[]:*?/\`). */
  name: string;
  columns: readonly XlsxColumn[];
  rows: readonly (readonly string[])[];
}

/** A plain number as the CSV writes one (contracts §59.3): no exponent, a dot for decimals. */
const PLAIN_NUMBER = /^-?\d{1,15}(\.\d{1,15})?$/;

/** The widest column, in characters (Excel's unit). */
const MAX_WIDTH = 60;
const MIN_WIDTH = 6;

/** Style indexes of `styles.xml`'s `cellXfs`. */
const STYLE = { header: 1, money: 2, price: 3 } as const;

/**
 * `text` without what XML 1.0 refuses: control characters other than tab and line feed, a
 * carriage return (a line end is `\n` in a cell), the C1 controls, lone surrogates, U+FFFE/U+FFFF.
 */
export function xmlSafe(text: string): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) continue;
    if (cp >= 0x7f && cp <= 0x9f) continue;
    if (cp === 0xfffe || cp === 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) continue;
    out += ch;
  }
  return out;
}

/** `xmlSafe(text)` with `& < > "` escaped. */
export function xmlText(text: string): string {
  return xmlSafe(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** `A`, `B`, …, `Z`, `AA`: the letters of a 0-based column. */
export function columnLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A tab name Excel accepts: none of `[]:*?/\`, no edge apostrophes, 1–31 characters. */
export function sheetName(name: string): string {
  const cleaned = xmlSafe(name)
    .replace(/[[\]:*?/\\\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "")
    .trim();
  const short = [...cleaned].slice(0, 31).join("").trim();
  return short === "" ? "Sheet1" : short;
}

function cellXml(ref: string, value: string, column: XlsxColumn | undefined): string {
  if (value === "") return "";
  if (column?.numeric && PLAIN_NUMBER.test(value)) {
    const style =
      column.format === "money" ? STYLE.money : column.format === "price" ? STYLE.price : 0;
    return `<c r="${ref}"${style ? ` s="${style}"` : ""}><v>${value}</v></c>`;
  }
  const text = xmlText(value);
  if (text === "") return "";
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function headerCellXml(ref: string, label: string): string {
  return `<c r="${ref}" s="${STYLE.header}" t="inlineStr"><is><t xml:space="preserve">${xmlText(label)}</t></is></c>`;
}

/** The longest line of a cell, in characters. */
function cellWidth(value: string): number {
  let widest = 0;
  for (const line of value.split("\n")) widest = Math.max(widest, [...line].length);
  return widest;
}

function sheetXml(sheet: XlsxSheet): string {
  const { columns, rows } = sheet;
  const count = columns.length;
  const widths = columns.map((c) => cellWidth(c.label) + 2);
  const parts: string[] = [];
  const header = columns.map((c, i) => headerCellXml(`${columnLetters(i)}1`, c.label)).join("");
  parts.push(`<row r="1">${header}</row>`);
  rows.forEach((row, r) => {
    const n = r + 2;
    let cells = "";
    for (let i = 0; i < count; i++) {
      const value = row[i] ?? "";
      widths[i] = Math.max(widths[i] ?? 0, cellWidth(value) + 2);
      cells += cellXml(`${columnLetters(i)}${n}`, value, columns[i]);
    }
    parts.push(`<row r="${n}">${cells}</row>`);
  });
  const cols = widths
    .map((w, i) => {
      const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w));
      return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
    })
    .join("");
  const last = count > 0 ? columnLetters(count - 1) : "A";
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<dimension ref="A1:${last}${rows.length + 1}"/>` +
    `<sheetViews><sheetView workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` +
    `</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>` +
    (cols ? `<cols>${cols}</cols>` : "") +
    `<sheetData>${parts.join("")}</sheetData>` +
    `</worksheet>`
  );
}

const CONTENT_TYPES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
  `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
  `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
  `</Types>`;

const ROOT_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
  `</Relationships>`;

const WORKBOOK_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
  `</Relationships>`;

// Fonts: 0 regular, 1 bold. Fills: the two Excel requires. Number formats: 2 is Excel's own
// "0.00" (money, §67.2); 164 "0.00##" (a unit price, two to four decimals, §67.1).
const STYLES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<numFmts count="1"><numFmt numFmtId="164" formatCode="0.00##"/></numFmts>` +
  `<fonts count="2">` +
  `<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>` +
  `<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>` +
  `</fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="4">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `</styleSheet>`;

function workbookXml(name: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${xmlText(sheetName(name))}" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`
  );
}

/** The workbook's bytes; `now` stamps the zip's entries (default: the current time). */
export function xlsxBytes(sheet: XlsxSheet, now: number = Date.now()): Uint8Array {
  const mtime = new Date(now);
  return zipSync(
    {
      "[Content_Types].xml": strToU8(CONTENT_TYPES),
      "_rels/.rels": strToU8(ROOT_RELS),
      "xl/workbook.xml": strToU8(workbookXml(sheet.name)),
      "xl/_rels/workbook.xml.rels": strToU8(WORKBOOK_RELS),
      "xl/styles.xml": strToU8(STYLES),
      "xl/worksheets/sheet1.xml": strToU8(sheetXml(sheet)),
    },
    { level: 6, mtime },
  );
}

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
