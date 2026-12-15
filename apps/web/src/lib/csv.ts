// CSV for the imports (plan 4.2, contracts §21): an RFC 4180 reader that also takes what
// spreadsheets actually write — a UTF-8 byte order mark, CRLF / LF / CR line ends, `;` as the
// separator when the header has no commas (Excel in Spanish and most of Europe), tabs, and an
// Excel `sep=;` first line — plus the matching writer for templates and tests. No dependency.

import { formatCsv } from "@lkup/schema/report-data";

export type CsvDelimiter = "," | ";" | "\t";

export interface CsvParseResult {
  /** Records as they appear; every value is kept verbatim (no trimming). */
  rows: string[][];
  delimiter: CsvDelimiter;
  /** A quoted field ran to the end of the text without its closing quote. */
  unterminatedQuote: boolean;
}

/** U+FEFF, written as a code so the source holds no invisible character. */
const BOM = String.fromCharCode(0xfeff);
const SEP_LINE = /^sep=(.)\r?\n?/i;

/** The first record's text up to the first line end outside quotes. */
function headerLine(text: string): string {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "\n" || ch === "\r")) return text.slice(0, i);
  }
  return text;
}

/** Counts `ch` outside quotes. */
function countOutside(line: string, ch: string): number {
  let quoted = false;
  let n = 0;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === ch) n += 1;
  }
  return n;
}

/**
 * The separator of a file: a comma when the header has one, else a semicolon when it has one,
 * else a tab when it has one, else a comma (a one-column file).
 */
export function detectDelimiter(text: string): CsvDelimiter {
  const header = headerLine(text.startsWith(BOM) ? text.slice(1) : text);
  if (countOutside(header, ",") > 0) return ",";
  if (countOutside(header, ";") > 0) return ";";
  if (countOutside(header, "\t") > 0) return "\t";
  return ",";
}

/**
 * Parses CSV text. Quoted fields may hold separators, quotes (doubled) and line ends. A quote
 * inside an unquoted field is literal; text after a closing quote is appended to the field.
 * A line end right before the end of the text does not start another record; an empty line in
 * the middle is a record with one empty value (the importers skip blank rows).
 */
export function parseCsv(input: string, opts: { delimiter?: CsvDelimiter } = {}): CsvParseResult {
  let text = input.startsWith(BOM) ? input.slice(1) : input;
  let delimiter = opts.delimiter;
  const sep = SEP_LINE.exec(text);
  if (sep && !delimiter) {
    const declared = sep[1];
    if (declared === "," || declared === ";" || declared === "\t") {
      delimiter = declared;
      text = text.slice(sep[0].length);
    }
  }
  delimiter ??= detectDelimiter(text);

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let atRecordStart = true;
  let i = 0;
  const n = text.length;

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    rows.push(row);
    row = [];
    atRecordStart = true;
  };

  while (i < n) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    atRecordStart = false;
    if (ch === '"' && field === "" && (row.length === 0 || text[i - 1] === delimiter)) {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      endField();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      endRecord();
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  const unterminatedQuote = quoted;
  if (!atRecordStart || quoted) endRecord();
  return { rows, delimiter, unterminatedQuote };
}

// The writer lives in @lkup/schema (contracts §91.3: a scheduled report's CSV is written by the
// same code); kept here by name.
export { formatCsv };

/** True when every value of a record is blank (spaces only). */
export function isBlankRow(row: readonly string[]): boolean {
  return row.every((v) => v.trim() === "");
}
