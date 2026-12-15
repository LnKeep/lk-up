// Contracts §93: the help pages. Each page is `<key>.<lang>.md` in this folder, bundled into the
// app at build time (eager `import.meta.glob`), so the help works offline on the phone and in the
// browser alike — no request, no cache. A page starts with a front matter block:
//
//   ---
//   title: Work orders
//   video:
//   ---
//
// `video` is the page's video slot: a URL once there is somewhere to host lessons, empty until then
// (the sheet shows nothing for an empty slot). The body is the small Markdown of `markdown.tsx`.

import type { Locale } from "../i18n.ts";

export interface HelpPage {
  key: string;
  locale: Locale;
  title: string;
  /** The video slot of the front matter; null while empty. */
  video: string | null;
  /** The Markdown body after the front matter. */
  body: string;
}

const FILES = import.meta.glob<string>("./*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** Splits `---` front matter (`key: value` lines) from the body; no front matter → empty fields. */
export function parseHelpFile(source: string): { fields: Record<string, string>; body: string } {
  const text = source.replace(/\r\n?/g, "\n");
  const fields: Record<string, string> = {};
  if (!text.startsWith("---\n")) return { fields, body: text.trim() };
  const end = text.indexOf("\n---", 4);
  if (end < 0) return { fields, body: text.trim() };
  for (const line of text.slice(4, end).split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  const rest = text.slice(end + 4);
  return { fields, body: rest.replace(/^[^\n]*\n?/, "").trim() };
}

function pageOf(path: string, source: string): HelpPage | null {
  const m = /\/([a-z0-9-]+)\.(en|es)\.md$/.exec(path);
  if (!m?.[1] || !m[2]) return null;
  const { fields, body } = parseHelpFile(source);
  return {
    key: m[1],
    locale: m[2] as Locale,
    title: fields.title || m[1],
    video: fields.video ? fields.video : null,
    body,
  };
}

const PAGES: HelpPage[] = Object.entries(FILES)
  .map(([path, source]) => pageOf(path, source))
  .filter((p): p is HelpPage => p !== null);

const BY_ID = new Map(PAGES.map((p) => [`${p.key}.${p.locale}`, p]));

/** Every help key that has at least one file. */
export function helpKeys(): string[] {
  return [...new Set(PAGES.map((p) => p.key))].sort();
}

/** The page in `locale`, else its English file, else null. */
export function helpPage(key: string, locale: string): HelpPage | null {
  return BY_ID.get(`${key}.${locale}`) ?? BY_ID.get(`${key}.en`) ?? null;
}

/** Whether `key` has a file in exactly this locale (the router test). */
export function hasHelpFile(key: string, locale: Locale): boolean {
  return BY_ID.has(`${key}.${locale}`);
}

/**
 * «All help»: every page in the locale, by title — without the `hidden` keys (contracts §95.1:
 * the help of a module turned off for the organization).
 */
export function helpIndex(locale: string, hidden: ReadonlySet<string> = new Set()): HelpPage[] {
  return helpKeys()
    .filter((key) => !hidden.has(key))
    .map((key) => helpPage(key, locale))
    .filter((p): p is HelpPage => p !== null)
    .sort((a, b) => a.title.localeCompare(b.title, locale));
}

/** Lower case without accents, so «conexion» finds «Conexión». */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The body as plain text: Markdown marks and link targets out. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*]|\d+\.)\s+/gm, "")
    .replace(/\*\*|`/g, "");
}

export interface HelpHit {
  page: HelpPage;
  /** The first line of the body with a word of the query, for the result list. */
  snippet: string;
}

/**
 * Search over the help in `locale`: every word of the query must appear in the title or the body
 * (case- and accent-insensitive); pages whose title has the words come first.
 */
export function searchHelp(
  query: string,
  locale: string,
  hidden: ReadonlySet<string> = new Set(),
): HelpHit[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits: { hit: HelpHit; rank: number }[] = [];
  for (const page of helpIndex(locale, hidden)) {
    const title = fold(page.title);
    const lines = plainText(page.body)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const all = `${title}\n${fold(lines.join("\n"))}`;
    if (!words.every((w) => all.includes(w))) continue;
    const snippet = lines.find((l) => words.some((w) => fold(l).includes(w))) ?? lines[0] ?? "";
    const rank = words.every((w) => title.includes(w)) ? 0 : 1;
    hits.push({ hit: { page, snippet }, rank });
  }
  return hits.sort((a, b) => a.rank - b.rank).map((h) => h.hit);
}
