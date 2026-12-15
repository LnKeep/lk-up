// What a person types into the Telegram bot, read as untrusted text (contracts §159.3, §159.7):
// cleaning, the words that mean «done», machine-code words, the record link inside a notification,
// the title and description of a request. Pure functions, no I/O, so the rules are tested alone.

import { isUlid } from "@lkup/schema";

/** The hard caps (contracts §159.7): a title, and the description or comment under it. */
export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 2000;
export const COMMENT_MAX = 2000;

/**
 * Bidirectional overrides and isolates (they can reorder what the next reader sees), the zero-width
 * space, the word joiner and the byte-order mark. The joiner and non-joiner stay: emoji and some
 * scripts are written with them.
 */
const INVISIBLE = new Set([
  0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2068,
  0x2069, 0x061c, 0xfeff,
]);

function dropped(code: number): boolean {
  // C0 and C1 controls, except tab and newline (a carriage return is turned into a newline first).
  if (code < 0x20) return code !== 0x09 && code !== 0x0a;
  if (code >= 0x7f && code <= 0x9f) return true;
  return INVISIBLE.has(code);
}

/**
 * The text as the server may store and repeat it: control and invisible characters removed, line
 * ends as `\n`, trailing blanks off each line, never more than one empty line in a row, trimmed.
 */
export function cleanText(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (const ch of raw.replace(/\r\n?/g, "\n")) {
    if (!dropped(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A database value in a plain reply: one line, no control characters, at most `max` characters. */
export function plainValue(raw: string | null | undefined, max = 80): string {
  const one = cleanText(raw).replace(/\s+/g, " ");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const DONE_WORDS = new Set([
  "done",
  "finished",
  "complete",
  "completed",
  "listo",
  "lista",
  "hecho",
  "hecha",
  "terminado",
  "terminada",
  "finalizado",
  "finalizada",
  "✅",
  "✔",
  "☑",
]);

/** Whether the whole text is one word of «done» (a check mark, `done.`, `¡Listo!`). */
export function isDoneWord(text: string): boolean {
  const word = text
    .replace(/️/g, "")
    .trim()
    .toLowerCase()
    .replace(/^[¡\s]+/, "")
    .replace(/[.!\s]+$/, "");
  return DONE_WORDS.has(word);
}

export type LinkedEntity = "work_order" | "request" | "asset";

const LINK = /\/(work-orders|requests|assets)\/([0-9A-Za-z]{26})(?![0-9A-Za-z])/g;
const LINK_ENTITY: Record<string, LinkedEntity> = {
  "work-orders": "work_order",
  requests: "request",
  assets: "asset",
};

/** The record a notification's link names: the last `/work-orders|requests|assets/<ULID>` in `text`. */
export function recordLinkOf(
  text: string | null | undefined,
): { entity: LinkedEntity; id: string } | null {
  if (typeof text !== "string") return null;
  let found: { entity: LinkedEntity; id: string } | null = null;
  for (const m of text.matchAll(LINK)) {
    const id = m[2] ?? "";
    const entity = LINK_ENTITY[m[1] ?? ""];
    if (entity && isUlid(id)) found = { entity, id };
  }
  return found;
}

const WORD = /[^\s,;:()[\]{}"'<>!?¡¿]+/gu;

/** A machine code as the text shows it: a word without the dots, hyphens and hash marks around it. */
function codeWord(word: string): string {
  return word.replace(/^[#.\-–—]+/, "").replace(/[.\-–—]+$/, "");
}

/** The words of a text that may be a machine code (`A-0042.` → `A-0042`), in order, without repeats. */
export function codeWords(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WORD)) {
    const word = codeWord(m[0]);
    if (word !== "" && !out.includes(word)) out.push(word);
  }
  return out;
}

/** The shape of a code even when no machine has it (`A-0042`): letters, a hyphen, digits. */
export function looksLikeCode(word: string): boolean {
  return /^[A-Za-z]{1,6}-\d{1,8}$/.test(word);
}

/** The text without the given code words and the punctuation they leave at the front. */
export function withoutWords(text: string, drop: ReadonlySet<string>): string {
  return text
    .replace(WORD, (w) => (drop.has(codeWord(w)) ? "" : w))
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .replace(/^[\s:,;.\-–—]+/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The first line as the title (≤ `TITLE_MAX`), the rest as the description (≤ `DESCRIPTION_MAX`). */
export function splitTitle(text: string): { title: string; description: string | null } {
  const lines = text.split("\n");
  const first = (lines[0] ?? "").trim();
  const rest = lines.slice(1).join("\n").trim();
  if (first.length > TITLE_MAX) {
    return {
      title: `${first.slice(0, TITLE_MAX - 1)}…`,
      description: text.slice(0, DESCRIPTION_MAX),
    };
  }
  return { title: first, description: rest === "" ? null : rest.slice(0, DESCRIPTION_MAX) };
}

/** `callback_data` of a machine button: `m:<6-character key>:<asset id>` (≤ 64 bytes). */
export function tapData(key: string, assetId: string): string {
  return `m:${key}:${assetId}`;
}

export function parseTap(data: string | undefined): { key: string; assetId: string } | null {
  const m = /^m:([A-Za-z0-9_-]{6}):([0-9A-Za-z]{26})$/.exec(data ?? "");
  return m?.[1] && m[2] && isUlid(m[2]) ? { key: m[1], assetId: m[2] } : null;
}
