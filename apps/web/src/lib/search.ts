// Search over the replica (contracts §42): a memory index of the records this device holds, so
// `/search?q=` answers offline and the replica's read matrix decides what a person can find. Every
// indexed field is split into tokens (lower-cased, diacritics folded); a query word matches a
// token by prefix, a number matches a token exactly, and the whole query matches a code field
// (`A-0042`, `WO-12`, a serial) exactly — also with its punctuation and spaces removed
// (`6204 2rs` ≡ `6204-2RS`, contracts §72.4). The index is rebuilt incrementally: a record is
// re-tokenised only when its indexed fields changed, and gone records are dropped.
//
// Fuzzy fallback (contracts §72.4): a query word that matches no token of a group by prefix
// matches a token whose trigram set is similar enough (Jaccard ≥ `FUZZY_MIN`, two spaces of padding
// on each side, so one typo in a word of five letters or more passes); a code field also matches
// when its compact form is that similar to the compact query. Digits never blur: every run of
// digits of the word has to be a run of digits of the token (`6205` never finds `6204`). Ranking: an exact code,
// then the prefix matches as before, then the fuzzy ones by similarity. The result is always a
// superset of the plain rule's (`docMatches`), which a property test holds.

import type { EditableState, EntityState } from "@lkup/sync";
import { fold } from "./asset-tree.ts";

export const SEARCH_GROUPS = [
  "assets",
  "locations",
  "work_orders",
  "requests",
  "parts",
  "components",
  "documents",
] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];

/** Results shown per group before "Show all" (contracts §42). */
export const GROUP_LIMIT = 20;

export interface SearchField {
  name: string;
  text: string;
  /** A code or number: the whole value (folded) matches the whole query exactly. */
  code?: boolean;
}

/** One record as the index sees it and the page shows it. */
export interface SearchDoc {
  group: SearchGroup;
  id: string;
  href: string;
  /** The row: a mono lead (code, number, serial), the title, a meta line. */
  lead: string | null;
  title: string;
  meta: string | null;
  fields: SearchField[];
}

export interface SearchHit {
  doc: SearchDoc;
  /** The first indexed field the query matched, for the highlight. */
  field: string;
  /**
   * Higher first: the whole query as a code (3), then a lead field (2), then the title (1), then
   * the rest (0); a fuzzy match is below zero, `similarity − 1` (contracts §72.4).
   */
  rank: number;
}

/** Contracts §72.4: a token matches a query word fuzzily at this trigram similarity or above. */
export const FUZZY_MIN = 0.4;

/** Lower-cased, diacritics folded, split on anything that is not a letter or a digit. */
export function tokenize(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t !== "");
}

/** A folded whole value, spaces squeezed: what a code field matches exactly. */
export function codeKeyOf(text: string): string {
  return fold(text.trim().replace(/\s+/g, " "));
}

export function isNumberToken(token: string): boolean {
  return /^\p{N}+$/u.test(token);
}

/** A query word matches a token: a number exactly, anything else by prefix. */
export function tokenMatches(token: string, word: string): boolean {
  return isNumberToken(word) ? token === word : token.startsWith(word);
}

/** A folded value with everything but letters and digits removed: `6204-2RS` → `62042rs`. */
export function compactKeyOf(text: string): string {
  return fold(text).replace(/[^\p{L}\p{N}]+/gu, "");
}

const gramCache = new Map<string, ReadonlySet<string>>();
const GRAM_CACHE_MAX = 50_000;

/**
 * The trigrams of a folded word with two spaces of padding on each side (`  b`, ` be`, `bea`, …,
 * `g  `): the padding weighs the edges, so one typo in a word of five letters or more keeps a
 * similarity of at least 0.4.
 */
export function trigrams(word: string): ReadonlySet<string> {
  const cached = gramCache.get(word);
  if (cached) return cached;
  const padded = `  ${word}  `;
  const out = new Set<string>();
  const chars = [...padded];
  for (let i = 0; i + 3 <= chars.length; i += 1) out.add(chars.slice(i, i + 3).join(""));
  if (gramCache.size >= GRAM_CACHE_MAX) gramCache.clear();
  gramCache.set(word, out);
  return out;
}

/** The Jaccard similarity of two trigram sets: shared ÷ all. */
export function gramSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const g of small) if (large.has(g)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** The trigram similarity of two folded words (contracts §72.4). */
export function similarity(a: string, b: string): number {
  return gramSimilarity(trigrams(a), trigrams(b));
}

/** Whether a query word may match fuzzily: three characters or more and not just a number. */
export function isFuzzyWord(word: string): boolean {
  return [...word].length >= 3 && !isNumberToken(word);
}

/**
 * Every run of digits of `word` is a whole run of digits of `token`: a typo never turns one
 * number into another (`6205` ≠ `6204`, `042` ≠ `0042`), as a number word matches only exactly.
 */
export function digitsAgree(word: string, token: string): boolean {
  const runs = word.match(/\p{N}+/gu);
  if (!runs) return true;
  const theirs = new Set(token.match(/\p{N}+/gu) ?? []);
  return runs.every((run) => theirs.has(run));
}

/** The similarity of a fuzzy word to a token, or 0 when the digits disagree. */
function wordSimilarity(word: string, token: string, grams?: ReadonlySet<string>): number {
  if (!digitsAgree(word, token)) return 0;
  return gramSimilarity(trigrams(word), grams ?? trigrams(token));
}

interface IndexedField {
  name: string;
  tokens: string[];
  code: string | null;
  /** Contracts §72.4: a code field's compact form (`62042rs`), null for other fields. */
  compact: string | null;
  /** The tokens' trigram sets, built with the index; computed on demand elsewhere. */
  grams?: ReadonlySet<string>[];
}

interface Indexed {
  doc: SearchDoc;
  fields: IndexedField[];
  /** What the fields were tokenised from; a record with the same signature is not touched. */
  signature: string;
}

export interface ParsedQuery {
  words: string[];
  whole: string;
  /** The whole query with its punctuation and spaces removed (contracts §72.4). */
  compact: string;
}

export function parseQuery(query: string): ParsedQuery {
  return { words: tokenize(query), whole: codeKeyOf(query), compact: compactKeyOf(query) };
}

/**
 * The rule of the index, spelled out for the property test: a field matches when its whole value
 * is the query (a code), or when every word of the query matches one of its tokens.
 */
export function fieldMatches(field: IndexedField, q: ParsedQuery): boolean {
  if (q.words.length === 0) return false;
  if (field.code !== null && field.code === q.whole) return true;
  return q.words.every((word) => field.tokens.some((token) => tokenMatches(token, word)));
}

/** A code field whose compact form is the compact query (`6204 2rs` ≡ `6204-2RS`). */
export function compactCodeMatches(field: IndexedField, q: ParsedQuery): boolean {
  return field.compact !== null && field.compact !== "" && field.compact === q.compact;
}

/**
 * The plain rule over a document's fields — §42 as it was before the fuzzy fallback: the property
 * test checks the index finds at least these.
 */
export function docMatches(doc: SearchDoc, query: string): boolean {
  const q = parseQuery(query);
  return doc.fields.some((f) => fieldMatches(indexField(f, false), q));
}

function indexField(f: SearchField, withGrams: boolean): IndexedField {
  const tokens = tokenize(f.text);
  return {
    name: f.name,
    tokens,
    code: f.code ? codeKeyOf(f.text) : null,
    compact: f.code ? compactKeyOf(f.text) : null,
    ...(withGrams ? { grams: tokens.map(trigrams) } : {}),
  };
}

function rankOf(doc: SearchDoc, field: IndexedField, q: ParsedQuery): number {
  if (field.code !== null && (field.code === q.whole || compactCodeMatches(field, q))) return 3;
  const index = doc.fields.findIndex((f) => f.name === field.name);
  return index === 0 ? 2 : index === 1 ? 1 : 0;
}

/**
 * A query that reads as one code (`6204-2RZ`, `p 0007`, `ACS580`): three characters or more with a
 * letter, every word carrying a digit or at most two characters long. Only such a query is
 * compared with a code field's compact form fuzzily — a phrase (`berring 6204`) never is.
 */
export function codeLikeQuery(q: ParsedQuery): boolean {
  return (
    [...q.compact].length >= 3 &&
    /\p{L}/u.test(q.compact) &&
    q.words.every((w) => /\p{N}/u.test(w) || [...w].length <= 2)
  );
}

/**
 * The fuzzy score of a field (contracts §72.4), or 0 when it does not match: every query word
 * matches one of its tokens — by prefix, or, for a word in `fuzzy` (it matched nothing in the
 * group by prefix), by similarity — and the score is the mean of the words' (a prefix counts 1);
 * a code field also scores the similarity of its compact form to the compact query.
 */
export function fuzzyScore(
  field: IndexedField,
  q: ParsedQuery,
  fuzzy: ReadonlySet<string>,
): number {
  let best = 0;
  if (field.compact && codeLikeQuery(q)) {
    const s = wordSimilarity(q.compact, field.compact);
    if (s >= FUZZY_MIN) best = s;
  }
  let sum = 0;
  for (const word of q.words) {
    let wordBest = 0;
    if (field.tokens.some((token) => tokenMatches(token, word))) wordBest = 1;
    else if (fuzzy.has(word)) {
      field.tokens.forEach((token, i) => {
        const s = wordSimilarity(word, token, field.grams?.[i]);
        if (s > wordBest) wordBest = s;
      });
    }
    if (wordBest < FUZZY_MIN) return best;
    sum += wordBest;
  }
  return Math.max(best, sum / q.words.length);
}

interface Entry {
  doc: SearchDoc;
  fields: IndexedField[];
}

/**
 * One group's hits for a parsed query, best first: the plain rule (and the compact code), then —
 * when some query words match no token of the group by prefix — the fuzzy fallback for the records
 * the plain rule left out.
 */
function rankGroup(entries: Iterable<Entry>, q: ParsedQuery): SearchHit[] {
  const hits: SearchHit[] = [];
  const missed: Entry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let best: SearchHit | null = null;
    for (const field of entry.fields) {
      if (!fieldMatches(field, q) && !compactCodeMatches(field, q)) continue;
      const rank = rankOf(entry.doc, field, q);
      if (!best || rank > best.rank) best = { doc: entry.doc, field: field.name, rank };
    }
    for (const field of entry.fields) {
      for (const token of field.tokens) {
        for (const word of q.words) if (tokenMatches(token, word)) seen.add(word);
      }
    }
    if (best) hits.push(best);
    else missed.push(entry);
  }
  const fuzzy = new Set(q.words.filter((w) => !seen.has(w) && isFuzzyWord(w)));
  const compactFuzzy = codeLikeQuery(q);
  if (fuzzy.size > 0 || (compactFuzzy && q.words.some((w) => !seen.has(w)))) {
    for (const entry of missed) {
      let best: SearchHit | null = null;
      for (const field of entry.fields) {
        const score = fuzzyScore(field, q, fuzzy);
        if (score < FUZZY_MIN) continue;
        const rank = score - 1;
        if (!best || rank > best.rank) best = { doc: entry.doc, field: field.name, rank };
      }
      if (best) hits.push(best);
    }
  }
  return hits.sort(
    (a, b) =>
      b.rank - a.rank || a.doc.title.localeCompare(b.doc.title) || a.doc.id.localeCompare(b.doc.id),
  );
}

/** The hits of one group's documents without an index (the parts pickers, the parts list). */
export function searchDocs(docs: readonly SearchDoc[], query: string): SearchHit[] {
  const q = parseQuery(query);
  if (q.words.length === 0) return [];
  return rankGroup(
    docs.map((doc) => ({ doc, fields: doc.fields.map((f) => indexField(f, false)) })),
    q,
  );
}

export class SearchIndex {
  private readonly docs = new Map<string, Indexed>();
  private readonly byGroup = new Map<SearchGroup, Set<string>>();

  /** Replaces one group's records: changed ones re-tokenised, missing ones dropped. */
  update(group: SearchGroup, docs: readonly SearchDoc[]): void {
    const keys = this.byGroup.get(group) ?? new Set<string>();
    const seen = new Set<string>();
    for (const doc of docs) {
      const key = `${group}/${doc.id}`;
      seen.add(key);
      const signature = JSON.stringify([doc.href, doc.lead, doc.title, doc.meta, doc.fields]);
      const current = this.docs.get(key);
      if (current && current.signature === signature) continue;
      this.docs.set(key, { doc, fields: doc.fields.map((f) => indexField(f, true)), signature });
    }
    for (const key of keys) if (!seen.has(key)) this.docs.delete(key);
    this.byGroup.set(group, seen);
  }

  size(): number {
    return this.docs.size;
  }

  /** Every record the query matches, best first inside each group; groups in `SEARCH_GROUPS` order. */
  search(query: string): Map<SearchGroup, SearchHit[]> {
    const q = parseQuery(query);
    const ordered = new Map<SearchGroup, SearchHit[]>();
    if (q.words.length === 0) return ordered;
    for (const group of SEARCH_GROUPS) {
      const keys = this.byGroup.get(group);
      if (!keys || keys.size === 0) continue;
      const entries: Indexed[] = [];
      for (const key of keys) {
        const entry = this.docs.get(key);
        if (entry) entries.push(entry);
      }
      const list = rankGroup(entries, q);
      if (list.length > 0) ordered.set(group, list);
    }
    return ordered;
  }
}

/** A run of the text to highlight: `[start, end)` over the original string. */
export interface Highlight {
  start: number;
  end: number;
}

/**
 * The tokens of `text` the query words match, as ranges over the original text (the whole token,
 * diacritics and case as written); a code field that equals the whole query (or its compact form,
 * contracts §72.4) is highlighted whole. A word that matches no token of the text by prefix
 * highlights the tokens it matches fuzzily.
 */
export function highlights(text: string, query: string, code = false): Highlight[] {
  const q = parseQuery(query);
  if (q.words.length === 0) return [];
  if (
    code &&
    (codeKeyOf(text) === q.whole || (q.compact !== "" && compactKeyOf(text) === q.compact))
  )
    return [{ start: 0, end: text.length }];
  const re = /[\p{L}\p{N}]+/gu;
  const found = [...text.matchAll(re)].map((m) => ({ m, token: fold(m[0]) }));
  const fuzzy = q.words.filter(
    (word) => isFuzzyWord(word) && !found.some(({ token }) => tokenMatches(token, word)),
  );
  const out: Highlight[] = [];
  for (const { m, token } of found) {
    if (
      q.words.some((word) => tokenMatches(token, word)) ||
      fuzzy.some((word) => wordSimilarity(word, token) >= FUZZY_MIN)
    ) {
      out.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

// ----- the records -----

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function field(name: string, text: string | null, code = false): SearchField[] {
  return text === null ? [] : [{ name, text, ...(code ? { code: true } : {}) }];
}

function live(states: readonly EntityState[]): EditableState[] {
  return states.filter((s): s is EditableState => s.cls === "editable" && !s.fields.deleted_at);
}

export interface SearchLabels {
  /** The wording of a work order's status, a request's status, a component's status. */
  woStatus: (status: string) => string;
  requestStatus: (status: string) => string;
  componentStatus: (status: string) => string;
}

/** The asset records: code, name, serial, model, manufacturer (contracts §42). */
export function assetDocs(states: readonly EntityState[]): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    const meta = [str(f, "manufacturer"), str(f, "model"), str(f, "serial")]
      .filter(Boolean)
      .join(" · ");
    return {
      group: "assets",
      id: s.entity_id,
      href: `/assets/${s.entity_id}`,
      lead: str(f, "code"),
      title: str(f, "name") ?? "",
      meta: meta || null,
      fields: [
        ...field("code", str(f, "code"), true),
        ...field("name", str(f, "name")),
        ...field("serial", str(f, "serial"), true),
        ...field("model", str(f, "model")),
        ...field("manufacturer", str(f, "manufacturer")),
      ],
    };
  });
}

export function locationDocs(states: readonly EntityState[]): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    return {
      group: "locations",
      id: s.entity_id,
      href: `/locations/${s.entity_id}`,
      lead: str(f, "code"),
      title: str(f, "name") ?? "",
      meta: null,
      fields: [...field("code", str(f, "code"), true), ...field("name", str(f, "name"))],
    };
  });
}

/** Work orders: number, title, description, cause, action. */
export function workOrderDocs(states: readonly EntityState[], labels: SearchLabels): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    return {
      group: "work_orders",
      id: s.entity_id,
      href: `/work-orders/${s.entity_id}`,
      lead: str(f, "number"),
      title: str(f, "title") ?? "",
      meta: labels.woStatus(String(f.status ?? "open")),
      fields: [
        ...field("number", str(f, "number"), true),
        ...field("title", str(f, "title")),
        ...field("description", str(f, "description")),
        ...field("cause", str(f, "cause")),
        ...field("action", str(f, "action")),
      ],
    };
  });
}

/** Requests: number, title, description (the replica holds only what the person may read). */
export function requestDocs(states: readonly EntityState[], labels: SearchLabels): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    return {
      group: "requests",
      id: s.entity_id,
      href: `/requests/${s.entity_id}`,
      lead: str(f, "number"),
      title: str(f, "title") ?? "",
      meta: labels.requestStatus(String(f.status ?? "new")),
      fields: [
        ...field("number", str(f, "number"), true),
        ...field("title", str(f, "title")),
        ...field("description", str(f, "description")),
      ],
    };
  });
}

/** Parts: code, name, manufacturer part number, bin, manufacturer, description (§35, §72.4). */
export function partDocs(states: readonly EntityState[]): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    const meta = [str(f, "manufacturer_part_no"), str(f, "bin")].filter(Boolean).join(" · ");
    return {
      group: "parts",
      id: s.entity_id,
      href: `/parts/${s.entity_id}`,
      lead: str(f, "code"),
      title: str(f, "name") ?? "",
      meta: meta || null,
      fields: [
        ...field("code", str(f, "code"), true),
        ...field("name", str(f, "name")),
        ...field("manufacturer_part_no", str(f, "manufacturer_part_no"), true),
        ...field("bin", str(f, "bin"), true),
        ...field("manufacturer", str(f, "manufacturer")),
        ...field("description", str(f, "description")),
      ],
    };
  });
}

/** Components: serial, name (contracts §37). */
export function componentDocs(states: readonly EntityState[], labels: SearchLabels): SearchDoc[] {
  return live(states).map((s) => {
    const f = s.fields;
    return {
      group: "components",
      id: s.entity_id,
      href: `/components/${s.entity_id}`,
      lead: str(f, "serial"),
      title: str(f, "name") ?? "",
      meta: labels.componentStatus(String(f.status ?? "spare")),
      fields: [
        ...field("serial", str(f, "serial"), true),
        ...field("name", str(f, "name")),
        ...field("model", str(f, "model")),
        ...field("manufacturer", str(f, "manufacturer")),
      ],
    };
  });
}

/** Documents: title and the file names of their revisions (contracts §27). */
export function documentDocs(
  states: readonly EntityState[],
  revisions: readonly EntityState[],
): SearchDoc[] {
  const files = new Map<string, string[]>();
  for (const r of revisions) {
    if (r.cls !== "row" || r.retracted_by !== null) continue;
    const doc = str(r.fields, "document_id");
    const name = str(r.fields, "file_name");
    if (!doc || !name) continue;
    const list = files.get(doc) ?? [];
    if (!list.includes(name)) list.push(name);
    files.set(doc, list);
  }
  return live(states).map((s) => {
    const f = s.fields;
    const names = files.get(s.entity_id) ?? [];
    return {
      group: "documents",
      id: s.entity_id,
      href: `/documents/${s.entity_id}`,
      lead: null,
      title: str(f, "title") ?? "",
      meta: names[0] ?? null,
      fields: [
        ...field("title", str(f, "title")),
        ...names.map((name) => ({ name: "file_name", text: name, code: true })),
      ],
    };
  });
}
