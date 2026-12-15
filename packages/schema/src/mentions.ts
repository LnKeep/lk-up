// Mentions in a comment (contracts §47; plan 3.3 item 11). A comment body carries a mention as
// `@[Name](person ulid)` — text only: no column, no migration, and a client that knows nothing
// about mentions still shows a readable comment. The composer writes the markup from what the
// person picked, the timeline renders it as a chip, and the server's `mention` rule tells the
// people named who may read the record. Pure functions, shared by the web and the server.

const ULID = "[0-9A-HJKMNP-TV-Z]{26}";

/**
 * One mention as it is written: `@[` name `](` person id `)`. The name never holds `]`, a line
 * break or another `@[` — so a mention never swallows a stray `@[` typed before it (`@[a@[A](id)`
 * is the text `@[a` and the mention `A`), and the parse is the same wherever it starts.
 */
export const MENTION_PATTERN = new RegExp(
  `@\\[((?:(?!@\\[)[^\\]\\r\\n]){1,200})\\]\\((${ULID})\\)`,
  "g",
);

export interface Mention {
  /** The name as it was picked (the person may be renamed later; the id is what counts). */
  name: string;
  person_id: string;
}

/** A comment body split for rendering: literal text and the mentions in order. */
export type MentionPart = string | Mention;

/** A name as it may go into the markup: no `]`, no line breaks, no `@[`, 1–200 characters. */
export function mentionName(name: string): string {
  const safe = name
    .replace(/[\]\r\n]+/g, " ")
    .replace(/@\[/g, "@ [")
    .trim()
    .slice(0, 200);
  return safe === "" ? "?" : safe;
}

/** `@[Name](person id)`. */
export function mentionMarkup(mention: Mention): string {
  return `@[${mentionName(mention.name)}](${mention.person_id})`;
}

/**
 * The body as text and mentions, in order; malformed markup (`@[x]`, `@[x](not-an-id)`) stays
 * text. Adjacent text is one part, so a body without mentions is `[body]` (and `""` is `[]`).
 */
export function splitMentions(body: string): MentionPart[] {
  const parts: MentionPart[] = [];
  let last = 0;
  const re = new RegExp(MENTION_PATTERN.source, "g");
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    if (m.index > last) parts.push(body.slice(last, m.index));
    parts.push({ name: m[1] ?? "", person_id: m[2] ?? "" });
    last = m.index + m[0].length;
  }
  if (last < body.length) parts.push(body.slice(last));
  return parts;
}

/** The people mentioned, each once, in the order of their first mention. */
export function parseMentions(body: string): Mention[] {
  const out: Mention[] = [];
  for (const part of splitMentions(body)) {
    if (typeof part === "string" || out.some((m) => m.person_id === part.person_id)) continue;
    out.push(part);
  }
  return out;
}

/** The body as a reader without chips sees it: every mention as `@Name`. */
export function plainMentions(body: string): string {
  return splitMentions(body)
    .map((part) => (typeof part === "string" ? part : `@${part.name}`))
    .join("");
}

/** Characters of the excerpt a mention notification carries (`params.excerpt`, contracts §47). */
export const MENTION_EXCERPT_MAX = 120;

/**
 * The first line-ish of the comment for a notification: mentions as `@Name`, whitespace
 * collapsed, cut at `max` characters with an ellipsis.
 */
export function mentionExcerpt(body: string, max = MENTION_EXCERPT_MAX): string {
  const plain = plainMentions(body).replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  return `${plain.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}
