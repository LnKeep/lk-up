// The server's parts search (contracts §72.5): an in-memory SQLite FTS5 table with the `trigram`
// tokenizer — no migration, no file on disk — built from the authority at start and after a
// restore or a recovery (`rebuild`), and kept by the authority's `onAccepted` for `part` ops
// (silent on recovery, which `rebuild` covers). A query of three characters or more becomes an OR
// of its trigrams — every word's, and the whole query's with punctuation and spaces removed, so
// `6204 2rs` finds `6204-2RS` and `berring` finds `bearing` — ranked by bm25 (the code and the
// manufacturer number weigh most), an exact code or manufacturer number (compact, any case) first.
// A shorter query falls back to a prefix `LIKE` on the code and the name. When this SQLite has no
// FTS5 with the trigram tokenizer, the start logs «search: FTS5 unavailable, LIKE fallback» and
// every query takes a `LIKE` over all the fields. The rows carry the part's site (null for an
// org-wide part, contracts §76); the route filters them by the person's readable sites
// (`readFilter` for `part`), and a `site` keeps that site's parts and the org-wide ones.

import { type Actor, readFilter } from "@lkup/schema";
import type { AcceptedOp, EntityState } from "@lkup/sync";
import type { SqliteDriver } from "../db/driver.ts";
import { openDatabase } from "../db/open.ts";

/** What the index reads: the authority's store (`get` / `scan`), current at every call. */
export interface PartsStoreView {
  get(entity: string, id: string): EntityState | undefined;
  scan(entity: string): Iterable<EntityState>;
}

export interface PartHit {
  id: string;
  /** Null: an org-wide part (contracts §76). */
  site_id: string | null;
  code: string | null;
  name: string;
  manufacturer: string | null;
  manufacturer_part_no: string | null;
  bin: string | null;
  unit: string;
  /** `code`: the whole query is the part's code or manufacturer number; else `text`. */
  match: "code" | "text";
}

export type SearchEngine = "fts5" | "like";

export interface PartsSearchOptions {
  state: () => PartsStoreView;
  log?: (message: string) => void;
}

/** Lower-cased, diacritics folded (what the trigram tokenizer compares with `remove_diacritics`). */
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/** Letters and digits only, folded: `6204-2RS` → `62042rs`. */
export function compactText(text: string): string {
  return foldText(text).replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The trigrams of a folded string (by code point). */
function gramsOf(text: string): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i + 3 <= chars.length; i += 1) out.push(chars.slice(i, i + 3).join(""));
  return out;
}

/**
 * The FTS5 query of a search text (contracts §72.5): every trigram of every word of three
 * characters or more, and of the compact whole, each a quoted string, OR-ed; null when the text
 * has no trigram at all.
 */
export function ftsQuery(text: string): string | null {
  const grams = new Set<string>();
  for (const word of foldText(text).split(/[^\p{L}\p{N}]+/u)) {
    for (const g of gramsOf(word)) grams.add(g);
  }
  for (const g of gramsOf(compactText(text))) grams.add(g);
  if (grams.size === 0) return null;
  return [...grams].map((g) => `"${g.replaceAll('"', '""')}"`).join(" OR ");
}

/** A `LIKE` pattern of the text with `%`, `_` and the escape itself escaped. */
function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

interface Row {
  part_id: string;
  site_id: string | null;
  code: string | null;
  name: string;
  manufacturer: string | null;
  mpn: string | null;
  description: string | null;
  bin: string | null;
  unit: string;
}

const COLUMNS = "name, code, mpn, manufacturer, description, bin, compact";
/** bm25 weights, in the order of `COLUMNS`: the code and the manufacturer number weigh most. */
const WEIGHTS = "4.0, 8.0, 6.0, 2.0, 1.0, 1.0, 6.0";

export class PartsSearch {
  private readonly opts: PartsSearchOptions;
  private readonly log: (message: string) => void;
  private db: SqliteDriver | null = null;
  private engineKind: SearchEngine = "like";

  constructor(opts: PartsSearchOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  /** Which engine answers: FTS5 with trigrams, or the `LIKE` fallback. */
  get engine(): SearchEngine {
    return this.engineKind;
  }

  /**
   * Opens the in-memory database and checks FTS5 with the trigram tokenizer (contracts §72.5);
   * logs «search: FTS5 unavailable, LIKE fallback» when this SQLite has none. Idempotent.
   */
  async open(): Promise<void> {
    if (this.db) return;
    const db = await openDatabase(":memory:");
    const cols =
      "part_id UNINDEXED, site_id UNINDEXED, unit UNINDEXED, name, code, mpn, manufacturer, description, bin, compact";
    try {
      db.exec(
        `CREATE VIRTUAL TABLE part_search USING fts5(${cols}, tokenize = 'trigram remove_diacritics 1')`,
      );
      this.engineKind = "fts5";
    } catch {
      db.exec(
        "CREATE TABLE part_search (part_id TEXT PRIMARY KEY, site_id TEXT, unit TEXT, name TEXT, code TEXT, mpn TEXT, manufacturer TEXT, description TEXT, bin TEXT, compact TEXT)",
      );
      this.engineKind = "like";
      this.log("search: FTS5 unavailable, LIKE fallback");
    }
    this.db = db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** Every live part of the store, afresh: at start, after a restore, after a recovery. */
  rebuild(): void {
    const db = this.db;
    if (!db) return;
    db.transaction(() => {
      db.run("DELETE FROM part_search");
      for (const s of this.opts.state().scan("part")) this.insert(db, s);
    });
  }

  /** The authority's `onAccepted` (never for a replay or a recovery): one part op, one row. */
  onAccepted(op: AcceptedOp): void {
    if (op.entity !== "part" || op.result.status !== "accepted" || !this.db) return;
    const db = this.db;
    db.transaction(() => {
      db.run("DELETE FROM part_search WHERE part_id = ?", [op.entity_id]);
      const state = this.opts.state().get("part", op.entity_id);
      if (state) this.insert(db, state);
    });
  }

  /** How many parts the index holds (tests). */
  size(): number {
    return this.db?.get<{ n: number }>("SELECT count(*) AS n FROM part_search")?.n ?? 0;
  }

  private insert(db: SqliteDriver, s: EntityState): void {
    if (s.cls !== "editable" || s.fields.deleted_at != null) return;
    const f = s.fields;
    const code = str(f.code);
    const mpn = str(f.manufacturer_part_no);
    db.run(
      "INSERT INTO part_search (part_id, site_id, unit, name, code, mpn, manufacturer, description, bin, compact) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        s.entity_id,
        // contracts §76: null for an org-wide part, so `readFilter`'s `site_id IS NULL` finds it
        str(f.site_id),
        str(f.unit) ?? "pc",
        str(f.name) ?? "",
        code,
        mpn,
        str(f.manufacturer),
        str(f.description),
        str(f.bin),
        [code, mpn]
          .filter((v): v is string => v !== null)
          .map(compactText)
          .join(" "),
      ],
    );
  }

  /**
   * The parts the actor reads (`readFilter`, optionally one site) that the query finds, best
   * first, at most `limit`.
   */
  search(actor: Actor, query: string, opts: { site?: string | null; limit: number }): PartHit[] {
    const db = this.db;
    if (!db) return [];
    const filter = readFilter(actor, "part", "p");
    if (filter.kind === "none" || filter.kind === "via-parent") return [];
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.kind === "where") {
      where.push(`(${filter.sql})`);
      params.push(...(filter.params as Array<string | number>));
    }
    if (opts.site) {
      // a site's parts and the org-wide ones (contracts §76.5)
      where.push("(p.site_id = ? OR p.site_id IS NULL)");
      params.push(opts.site);
    }
    const text = query.trim();
    const folded = foldText(text);
    const compact = compactText(text);
    const select =
      "SELECT p.part_id, p.site_id, p.code, p.name, p.manufacturer, p.mpn, p.description, p.bin, p.unit FROM part_search p";
    let rows: Row[];
    const fts = this.engineKind === "fts5" && [...folded].length >= 3 ? ftsQuery(text) : null;
    if (fts !== null) {
      // bm25 over the OR of the trigrams; a wide page of candidates, then the exact code first
      rows = db.all<Row>(
        `${select} WHERE part_search MATCH ?${where.length ? ` AND ${where.join(" AND ")}` : ""} ORDER BY bm25(part_search, 0, 0, 0, ${WEIGHTS}), p.code, p.part_id LIMIT ?`,
        [fts, ...params, Math.max(opts.limit, 200)],
      );
    } else if (this.engineKind === "fts5" || [...folded].length < 3) {
      // contracts §72.5: shorter than three characters — a prefix of the code or of a word of
      // the name
      const prefix = `${likeEscape(folded)}%`;
      const word = `% ${likeEscape(folded)}%`;
      rows = db.all<Row>(
        `${select} WHERE (lower(p.code) LIKE ? ESCAPE '\\' OR lower(p.name) LIKE ? ESCAPE '\\' OR lower(p.name) LIKE ? ESCAPE '\\')${where.length ? ` AND ${where.join(" AND ")}` : ""} ORDER BY p.code, p.name, p.part_id LIMIT ?`,
        [prefix, prefix, word, ...params, Math.max(opts.limit, 200)],
      );
    } else {
      // no FTS5: every word somewhere in the part's text
      const words = folded.split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "");
      const hay =
        "lower(coalesce(p.name,'') || ' ' || coalesce(p.code,'') || ' ' || coalesce(p.mpn,'') || ' ' || coalesce(p.manufacturer,'') || ' ' || coalesce(p.description,'') || ' ' || coalesce(p.bin,'') || ' ' || coalesce(p.compact,''))";
      const conds = words.map(() => `${hay} LIKE ? ESCAPE '\\'`);
      rows = db.all<Row>(
        `${select} WHERE ${[...conds, ...where].join(" AND ") || "1"} ORDER BY p.code, p.name, p.part_id LIMIT ?`,
        [...words.map((w) => `%${likeEscape(w)}%`), ...params, Math.max(opts.limit, 200)],
      );
    }
    const exact = (r: Row) =>
      compact !== "" &&
      ((r.code !== null && compactText(r.code) === compact) ||
        (r.mpn !== null && compactText(r.mpn) === compact));
    const hits = rows.map((r) => ({ r, exact: exact(r) }));
    // stable: the exact ones first, then bm25's (or the LIKE's) order
    hits.sort((a, b) => Number(b.exact) - Number(a.exact));
    return hits.slice(0, opts.limit).map(({ r, exact: isExact }) => ({
      id: r.part_id,
      site_id: r.site_id,
      code: r.code,
      name: r.name,
      manufacturer: r.manufacturer,
      manufacturer_part_no: r.mpn,
      bin: r.bin,
      unit: r.unit,
      match: isExact ? "code" : "text",
    }));
  }
}
