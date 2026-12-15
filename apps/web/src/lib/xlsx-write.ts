// A small .xlsx writer (Office Open XML) for the template workbook (contracts §141): sheets with
// column widths and default styles, a frozen header, an auto-filter, drop-down and number
// validations, conditional formats, formulas, a tab colour; strings inline (no shared-strings part).
// The zip is written here too — fixed timestamps, so the same input gives the same bytes on every
// machine and `--check` can compare them; fflate only deflates. Browser-safe: the app can build a
// workbook at runtime, the Bun tool writes it to disk.

import { deflateSync, strToU8 } from "fflate";

/** A colour as ARGB hex, e.g. `FFD9D9D9`. */
export type Argb = string;

export interface XlsxFont {
  bold?: boolean;
  italic?: boolean;
  size?: number;
  color?: Argb;
}

export interface XlsxStyle {
  font?: XlsxFont;
  /** A solid fill. */
  fill?: Argb;
  /** A number format code (`@`, `0.00`, `yyyy-mm-dd`); General when absent. */
  numFmt?: string;
  wrap?: boolean;
  valign?: "top" | "center";
  bottomBorder?: boolean;
}

/** A differential style for conditional formats. */
export interface XlsxDxf {
  font?: XlsxFont;
  fill?: Argb;
}

export type XlsxValue = string | number | { f: string } | null;

export interface XlsxCell {
  v: XlsxValue;
  /** An index into the workbook's styles. */
  s?: number;
}

export interface XlsxColumn {
  width?: number;
  /** The style of the column's empty cells (what a typed value gets). */
  style?: number;
}

export interface XlsxValidation {
  /** A range such as `E2:E1000`. */
  ref: string;
  type: "list" | "date" | "whole" | "decimal";
  /** For a list: the values (inline, at most 255 characters together). */
  values?: readonly string[];
  /** Refuse other values (an error) instead of only suggesting (no error). */
  strict?: boolean;
  /** For whole / decimal: the minimum. */
  min?: number;
}

export interface XlsxCondition {
  ref: string;
  /** A formula written for the first row of `ref`. */
  formula: string;
  /** An index into the workbook's dxfs. */
  dxf: number;
}

export interface XlsxSheet {
  name: string;
  columns?: readonly XlsxColumn[];
  rows: readonly (readonly (XlsxCell | XlsxValue)[])[];
  /** Freeze this many rows at the top. */
  freezeRows?: number;
  /** An auto-filter on the header, over this range. */
  autoFilter?: string;
  validations?: readonly XlsxValidation[];
  conditions?: readonly XlsxCondition[];
  tabColor?: Argb;
}

export interface XlsxWorkbook {
  sheets: readonly XlsxSheet[];
  /** Cell styles; index 0 is the default. */
  styles: readonly XlsxStyle[];
  dxfs?: readonly XlsxDxf[];
  title?: string;
  creator?: string;
  /** ISO 8601, written as the document's creation time. */
  created?: string;
}

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAX_ROW = 1000;

const BUILTIN_FORMATS: Record<string, number> = { General: 0, "0": 1, "0.00": 2, "@": 49 };

/** Text inside an element (formulas, names): the three XML characters. */
function escText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Text in an attribute. */
function esc(s: string): string {
  return escText(s).replace(/"/g, "&quot;");
}

/** A cell's text: Excel's `_x` escape too, so a literal `_x0041_` survives. */
function escCell(s: string): string {
  return escText(s).replace(/_x([0-9A-Fa-f]{4})_/g, "_x005F_x$1_");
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

/** `'Work orders'!$A$1:$Q$1000` — a sheet name quoted for a formula. */
function sheetRef(name: string, range: string): string {
  return `'${name.replace(/'/g, "''")}'!${range.replace(/([A-Z]+)(\d+)/g, "$$$1$$$2")}`;
}

function fontXml(f: XlsxFont | undefined, dxf: boolean): string {
  const parts: string[] = [];
  if (f?.bold) parts.push("<b/>");
  if (f?.italic) parts.push("<i/>");
  if (!dxf) parts.push(`<sz val="${f?.size ?? 11}"/>`);
  else if (f?.size) parts.push(`<sz val="${f.size}"/>`);
  if (f?.color) parts.push(`<color rgb="${f.color}"/>`);
  if (!dxf) parts.push('<name val="Calibri"/><family val="2"/>');
  return `<font>${parts.join("")}</font>`;
}

/** The styles part: formats, fonts, fills and borders collected from the styles, one xf each. */
function stylesXml(styles: readonly XlsxStyle[], dxfs: readonly XlsxDxf[]): string {
  const numFmts = new Map<string, number>();
  const fonts: string[] = [fontXml(undefined, false)];
  const fills: string[] = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
  ];
  const borders: string[] = ["<border><left/><right/><top/><bottom/><diagonal/></border>"];
  const index = (list: string[], xml: string): number => {
    const i = list.indexOf(xml);
    if (i >= 0) return i;
    list.push(xml);
    return list.length - 1;
  };
  const xfs = styles.map((st) => {
    let numFmtId = 0;
    if (st.numFmt && st.numFmt !== "General") {
      const builtin = BUILTIN_FORMATS[st.numFmt];
      if (builtin !== undefined) numFmtId = builtin;
      else {
        let id = numFmts.get(st.numFmt);
        if (id === undefined) {
          id = 164 + numFmts.size;
          numFmts.set(st.numFmt, id);
        }
        numFmtId = id;
      }
    }
    const fontId = index(fonts, fontXml(st.font, false));
    const fillId = st.fill
      ? index(
          fills,
          `<fill><patternFill patternType="solid"><fgColor rgb="${st.fill}"/><bgColor indexed="64"/></patternFill></fill>`,
        )
      : 0;
    const borderId = st.bottomBorder
      ? index(
          borders,
          '<border><left/><right/><top/><bottom style="thin"><color auto="1"/></bottom><diagonal/></border>',
        )
      : 0;
    const align =
      st.wrap || st.valign
        ? `<alignment${st.wrap ? ' wrapText="1"' : ""}${st.valign ? ` vertical="${st.valign}"` : ""}/>`
        : "";
    return (
      `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"` +
      `${numFmtId ? ' applyNumberFormat="1"' : ""}${fontId ? ' applyFont="1"' : ""}` +
      `${fillId ? ' applyFill="1"' : ""}${borderId ? ' applyBorder="1"' : ""}${align ? ' applyAlignment="1"' : ""}` +
      `${align ? `>${align}</xf>` : "/>"}`
    );
  });
  const numFmtsXml = numFmts.size
    ? `<numFmts count="${numFmts.size}">${[...numFmts]
        .map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`)
        .join("")}</numFmts>`
    : "";
  const dxfXml = dxfs
    .map(
      (d) =>
        `<dxf>${d.font ? fontXml(d.font, true) : ""}${
          d.fill ? `<fill><patternFill><bgColor rgb="${d.fill}"/></patternFill></fill>` : ""
        }</dxf>`,
    )
    .join("");
  return (
    `${HEAD}<styleSheet xmlns="${NS_MAIN}">${numFmtsXml}` +
    `<fonts count="${fonts.length}">${fonts.join("")}</fonts>` +
    `<fills count="${fills.length}">${fills.join("")}</fills>` +
    `<borders count="${borders.length}">${borders.join("")}</borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    `<dxfs count="${dxfs.length}">${dxfXml}</dxfs></styleSheet>`
  );
}

function cellXml(ref: string, cell: XlsxCell | XlsxValue): string {
  const c: XlsxCell = cell !== null && typeof cell === "object" && "v" in cell ? cell : { v: cell };
  const s = c.s ? ` s="${c.s}"` : "";
  const v = c.v;
  if (v === null || v === "") return c.s ? `<c r="${ref}"${s}/>` : "";
  if (typeof v === "number") return `<c r="${ref}"${s}><v>${v}</v></c>`;
  if (typeof v === "object") return `<c r="${ref}"${s}><f>${escText(v.f)}</f></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escCell(v)}</t></is></c>`;
}

function validationXml(v: XlsxValidation): string {
  const strict = v.strict !== false;
  const attrs =
    `type="${v.type}" allowBlank="1" showInputMessage="1" showErrorMessage="${strict ? 1 : 0}"` +
    `${strict ? "" : ' errorStyle="information"'}` +
    `${v.type === "list" ? "" : ' operator="greaterThanOrEqual"'} sqref="${v.ref}"`;
  const formula =
    v.type === "list"
      ? `"${(v.values ?? []).join(",")}"`
      : v.type === "date"
        ? "1"
        : String(v.min ?? 0);
  return `<dataValidation ${attrs}><formula1>${escText(formula)}</formula1></dataValidation>`;
}

function sheetXml(sheet: XlsxSheet, first: boolean): string {
  const width = Math.max(sheet.columns?.length ?? 0, ...sheet.rows.map((r) => r.length));
  const rows = sheet.rows
    .map((row, r) => {
      const cells = row.map((cell, c) => cellXml(`${columnName(c)}${r + 1}`, cell)).join("");
      return cells ? `<row r="${r + 1}">${cells}</row>` : "";
    })
    .join("");
  const cols = sheet.columns?.length
    ? `<cols>${sheet.columns
        .map(
          (col, i) =>
            `<col min="${i + 1}" max="${i + 1}" width="${col.width ?? 10}" customWidth="1"${
              col.style ? ` style="${col.style}"` : ""
            }/>`,
        )
        .join("")}</cols>`
    : "";
  const pane = sheet.freezeRows
    ? `<pane ySplit="${sheet.freezeRows}" topLeftCell="A${sheet.freezeRows + 1}" activePane="bottomLeft" state="frozen"/>` +
      `<selection pane="bottomLeft" activeCell="A${sheet.freezeRows + 1}" sqref="A${sheet.freezeRows + 1}"/>`
    : "";
  const conditions = (sheet.conditions ?? [])
    .map(
      (c, i) =>
        `<conditionalFormatting sqref="${c.ref}"><cfRule type="expression" dxfId="${c.dxf}" priority="${
          i + 1
        }"><formula>${escText(c.formula)}</formula></cfRule></conditionalFormatting>`,
    )
    .join("");
  const validations = sheet.validations?.length
    ? `<dataValidations count="${sheet.validations.length}">${sheet.validations
        .map(validationXml)
        .join("")}</dataValidations>`
    : "";
  return (
    `${HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    `${sheet.tabColor ? `<sheetPr><tabColor rgb="${sheet.tabColor}"/></sheetPr>` : ""}` +
    `<dimension ref="A1:${columnName(Math.max(width, 1) - 1)}${Math.max(sheet.rows.length, 1)}"/>` +
    `<sheetViews><sheetView workbookViewId="0"${first ? ' tabSelected="1"' : ""}>${pane}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows}</sheetData>` +
    `${sheet.autoFilter ? `<autoFilter ref="${sheet.autoFilter}"/>` : ""}${conditions}${validations}` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>'
  );
}

/** CRC-32 of the bytes (the zip's checksum). */
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

export function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function u16(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function u32(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

/** A zip of the parts, deflated, with fixed timestamps (1980-01-01): the same bytes everywhere. */
export function zipParts(parts: Record<string, string>): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const nameBytes = strToU8(name);
    const data = strToU8(text);
    const packed = deflateSync(data, { level: 6 });
    const crc = crc32(data);
    const common = [...u16(20), ...u16(0x0800), ...u16(8), ...u16(0), ...u16(0x21)];
    const sizes = [
      ...u32(crc),
      ...u32(packed.length),
      ...u32(data.length),
      ...u16(nameBytes.length),
    ];
    const local = new Uint8Array([...u32(0x04034b50), ...common, ...sizes, ...u16(0)]);
    locals.push(local, nameBytes, packed);
    const central = new Uint8Array([
      ...u32(0x02014b50),
      ...u16(20),
      ...common,
      ...sizes,
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(offset),
    ]);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const count = Object.keys(parts).length;
  const end = new Uint8Array([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(count),
    ...u16(count),
    ...u32(cdSize),
    ...u32(offset),
    ...u16(0),
  ]);
  const total = offset + cdSize + end.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let at = 0;
  for (const chunk of [...locals, ...centrals, end]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** The bytes of the workbook. */
export function writeXlsx(wb: XlsxWorkbook): Uint8Array<ArrayBuffer> {
  const parts: Record<string, string> = {};
  const n = wb.sheets.length;
  const created = wb.created ?? "2026-01-01T00:00:00Z";
  parts["[Content_Types].xml"] =
    `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    wb.sheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join("") +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    "</Types>";
  parts["_rels/.rels"] =
    `${HEAD}<Relationships xmlns="${NS_PKG_REL}">` +
    `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    `<Relationship Id="rId3" Type="${NS_REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`;
  parts["docProps/core.xml"] =
    `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${escText(wb.title ?? "")}</dc:title><dc:creator>${escText(wb.creator ?? "")}</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${created}</dcterms:modified></cp:coreProperties>`;
  parts["docProps/app.xml"] =
    `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    `<Application>${escText(wb.creator ?? "LineKeeper Up")}</Application></Properties>`;
  const definedNames = wb.sheets
    .map((s, i) =>
      s.autoFilter
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escText(
            sheetRef(s.name, s.autoFilter),
          )}</definedName>`
        : "",
    )
    .join("");
  parts["xl/workbook.xml"] =
    `${HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><workbookPr/>` +
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="28800" windowHeight="16000" activeTab="0"/></bookViews>' +
    `<sheets>${wb.sheets
      .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join("")}</sheets>` +
    `${definedNames ? `<definedNames>${definedNames}</definedNames>` : ""}` +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>';
  parts["xl/_rels/workbook.xml.rels"] = `${HEAD}<Relationships xmlns="${NS_PKG_REL}">${wb.sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    )
    .join(
      "",
    )}<Relationship Id="rId${n + 1}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`;
  parts["xl/styles.xml"] = stylesXml(wb.styles, wb.dxfs ?? []);
  wb.sheets.forEach((s, i) => {
    parts[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(s, i === 0);
  });
  return zipParts(parts);
}

export { MAX_ROW };
