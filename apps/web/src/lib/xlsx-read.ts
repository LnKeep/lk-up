// Reads an Excel workbook (.xlsx, Office Open XML) into rows of text for the imports (contracts
// §140). The zip is opened with fflate and the few parts that matter — the workbook, its
// relationships, the shared strings, the styles, the worksheets — are read by a small tokenizer:
// no DOM, no spreadsheet library. Every cell becomes the text a CSV export of the sheet would
// carry: strings verbatim, numbers as the shortest decimal of 15 significant digits (what the
// sheet shows), a number in a date-formatted cell as `YYYY-MM-DD` or `YYYY-MM-DD HH:MM[:SS]`,
// booleans TRUE / FALSE, a formula by its cached result, an error by its text.

import { strFromU8, unzipSync } from "fflate";

export type XlsxErrorKind = "not_zip" | "old_xls" | "no_workbook";

/** The file is not a workbook this reader takes; `kind` picks the message. */
export class XlsxError extends Error {
  readonly kind: XlsxErrorKind;
  constructor(kind: XlsxErrorKind) {
    super(`xlsx: ${kind}`);
    this.name = "XlsxError";
    this.kind = kind;
  }
}

export interface XlsxSheet {
  /** The tab's name. */
  name: string;
  /**
   * Rows from the first to the last that has a value, every row as wide as the widest; a cell
   * without a value is "". A sheet without values has no rows.
   */
  rows: string[][];
}

export interface XlsxWorkbook {
  /** The visible sheets in the workbook's order (hidden tabs are left out). */
  sheets: XlsxSheet[];
}

export type DateKind = "date" | "datetime" | "time";

/** The parts read; pictures and the rest of the package are not even inflated. */
const WANTED =
  /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML entities and Excel's `_xHHHH_` escapes of control characters. */
function decodeXml(s: string): string {
  if (!s.includes("&") && !s.includes("_x")) return s;
  return s
    .replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e] ?? m;
      const code = e[1] === "x" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : m;
    })
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
}

/** The attributes of one tag. */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1] ?? ""] = m[2] ?? m[3] ?? "";
  }
  return out;
}

/** The text of the `<t>` runs of a plain or rich string; phonetic guides (`<rPh>`) are left out. */
function textRuns(xml: string): string {
  const plain = xml.includes("<rPh") ? xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "") : xml;
  let out = "";
  for (const m of plain.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += decodeXml(m[1] ?? "");
  return out;
}

function sharedStrings(xml: string | undefined): string[] {
  const out: string[] = [];
  if (!xml) return out;
  for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) {
    out.push(m[1] ? textRuns(m[1]) : "");
  }
  return out;
}

/**
 * The built-in number formats that show a date or a time (ECMA-376 18.8.30); 27–36 and 50–58
 * are the East Asian date formats.
 */
function builtinDateKind(id: number): DateKind | null {
  if (id === 22) return "datetime";
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return "date";
  if ((id >= 18 && id <= 21) || (id >= 45 && id <= 47)) return "time";
  return null;
}

/**
 * Whether a number format shows a date, a time or both: the date and time letters outside
 * quotes, escapes and brackets. An elapsed time (`[h]`, `[mm]`, `[ss]`) is a duration, not a
 * date, and stays a number.
 */
export function dateKindOf(code: string): DateKind | null {
  if (/\[(h+|m+|s+)\]/i.test(code)) return null;
  const letters = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/AM\/PM|A\/P/gi, "")
    .toLowerCase();
  const time = /[hs]/.test(letters);
  const date = /[yd]/.test(letters) || (/m/.test(letters) && !time);
  if (date && time) return "datetime";
  if (date) return "date";
  if (time) return "time";
  return null;
}

/** For every cell style (an index into `cellXfs`): the date kind its number format shows. */
function styleDateKinds(xml: string | undefined): (DateKind | null)[] {
  const out: (DateKind | null)[] = [];
  if (!xml) return out;
  const custom = new Map<number, DateKind | null>();
  for (const m of xml.matchAll(/<numFmt\b([^>]*?)\/?>/g)) {
    const a = attrs(m[1] ?? "");
    const id = Number(a.numFmtId);
    if (Number.isInteger(id)) custom.set(id, dateKindOf(decodeXml(a.formatCode ?? "")));
  }
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
  for (const m of xfs.matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)) {
    const id = Number(attrs(m[1] ?? "").numFmtId ?? "0");
    out.push(custom.has(id) ? (custom.get(id) ?? null) : builtinDateKind(id));
  }
  return out;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * The shortest decimal of 15 significant digits — what the sheet shows for the stored double;
 * a whole number is written out in full, a very small one keeps its exponent (`1e-7`).
 */
export function numberText(n: number): string {
  const r = Number(n.toPrecision(15));
  const s = String(r);
  return /e/i.test(s) && Number.isInteger(r) ? BigInt(r).toString() : s;
}

const DAY_MS = 86_400_000;

/**
 * A date serial as the text the cell shows. The 1900 system counts from serial 1 = 1900-01-01
 * and keeps Excel's phantom 29 February 1900 (serial 60); the 1904 system counts from
 * serial 0 = 1904-01-01. The time is the fraction of the day, rounded to the second.
 */
export function serialToText(n: number, kind: DateKind, date1904: boolean): string {
  let days = Math.floor(n);
  let secs = Math.round((n - days) * 86_400);
  if (secs >= 86_400) {
    secs -= 86_400;
    days += 1;
  }
  if (days < 0 || days > 2_958_465 || (!date1904 && days < 1 && kind !== "time")) {
    return numberText(n);
  }
  const epoch = date1904
    ? Date.UTC(1904, 0, 1)
    : days < 61
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);
  const d = new Date(epoch + days * DAY_MS);
  const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const ss = secs % 60;
  const time = `${pad2(Math.floor(secs / 3600))}:${pad2(Math.floor(secs / 60) % 60)}${
    ss ? `:${pad2(ss)}` : ""
  }`;
  if (kind === "date") return date;
  if (kind === "time") return time;
  return `${date} ${time}`;
}

/** `AB12` → column 27 (0-based), row 12; a reference without a row has row 0. */
function parseRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Za-z]{1,3})([0-9]*)$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of (m[1] ?? "").toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: m[2] ? Number(m[2]) : 0 };
}

function cellText(
  a: Record<string, string>,
  inner: string,
  shared: readonly string[],
  kinds: readonly (DateKind | null)[],
  date1904: boolean,
): string {
  const t = a.t ?? "n";
  if (t === "inlineStr") return textRuns(inner);
  const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)?.[1];
  if (v === undefined || v.trim() === "") return "";
  if (t === "s") return shared[Number(v)] ?? "";
  if (t === "b") return v.trim() === "1" ? "TRUE" : "FALSE";
  if (t === "str" || t === "e" || t === "d") return decodeXml(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return decodeXml(v);
  const kind = a.s === undefined ? null : (kinds[Number(a.s)] ?? null);
  return kind ? serialToText(n, kind, date1904) : numberText(n);
}

/** The rows of one worksheet, dense, trimmed to the last row and column with a value. */
function sheetRows(
  xml: string,
  shared: readonly string[],
  kinds: readonly (DateKind | null)[],
  date1904: boolean,
): string[][] {
  const data = /<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/.exec(xml)?.[1];
  if (!data) return [];
  const sparse: (string[] | undefined)[] = [];
  let row = 0;
  let col = 0;
  let width = 0;
  for (const m of data.matchAll(/<row\b([^>]*?)\/?>|<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    if (m[1] !== undefined) {
      const r = Number(attrs(m[1]).r);
      row = Number.isInteger(r) && r > 0 ? r : row + 1;
      col = 0;
      continue;
    }
    const a = attrs(m[2] ?? "");
    const ref = a.r ? parseRef(a.r) : null;
    if (ref) {
      col = ref.col;
      if (ref.row > 0) row = ref.row;
    }
    if (row < 1) row = 1;
    const c = col;
    col += 1;
    const text = cellText(a, m[3] ?? "", shared, kinds, date1904);
    if (text === "") continue;
    let line = sparse[row - 1];
    if (!line) {
      line = [];
      sparse[row - 1] = line;
    }
    line[c] = text;
    if (c + 1 > width) width = c + 1;
  }
  const rows: string[][] = [];
  for (let i = 0; i < sparse.length; i++) {
    const line = sparse[i] ?? [];
    const dense: string[] = [];
    for (let c = 0; c < width; c++) dense.push(line[c] ?? "");
    rows.push(dense);
  }
  return rows;
}

/** An OLE compound file: the old binary .xls (or .doc, .ppt). */
export function isOleFile(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

/** A zip archive, which every .xlsx is. */
export function isZipFile(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4
  );
}

/** Reads a workbook; throws `XlsxError` when the bytes are not one. */
export function readXlsx(bytes: Uint8Array): XlsxWorkbook {
  if (isOleFile(bytes)) throw new XlsxError("old_xls");
  if (!isZipFile(bytes)) throw new XlsxError("not_zip");
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (f) => WANTED.test(f.name) });
  } catch {
    throw new XlsxError("not_zip");
  }
  const part = (name: string): string | undefined => {
    const u = files[name];
    return u ? strFromU8(u) : undefined;
  };
  const workbook = part("xl/workbook.xml");
  if (!workbook) throw new XlsxError("no_workbook");
  const date1904 = /<workbookPr\b[^>]*\bdate1904\s*=\s*"(1|true)"/.test(workbook);
  const rels = new Map<string, string>();
  for (const m of (part("xl/_rels/workbook.xml.rels") ?? "").matchAll(
    /<Relationship\b([^>]*?)\/?>/g,
  )) {
    const a = attrs(m[1] ?? "");
    if (a.Id && a.Target) rels.set(a.Id, a.Target);
  }
  const shared = sharedStrings(part("xl/sharedStrings.xml"));
  const kinds = styleDateKinds(part("xl/styles.xml"));
  const sheets: XlsxSheet[] = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const a = attrs(m[1] ?? "");
    if (a.state === "hidden" || a.state === "veryHidden") continue;
    const relId = Object.entries(a).find(([k]) => k === "r:id" || k.endsWith(":id"))?.[1] ?? "";
    const target = rels.get(relId) ?? "";
    const path = target.startsWith("/")
      ? target.slice(1)
      : target.startsWith("xl/")
        ? target
        : `xl/${target}`;
    const xml = part(path);
    sheets.push({
      name: decodeXml(a.name ?? ""),
      rows: xml ? sheetRows(xml, shared, kinds, date1904) : [],
    });
  }
  if (sheets.length === 0) throw new XlsxError("no_workbook");
  return { sheets };
}
