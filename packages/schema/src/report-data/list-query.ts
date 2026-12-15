// The state of a list (contracts §56): its filters, its sort and its search, serialized in the
// URL query (`?status=open,in_progress&assignee=me&priority=high&sort=-due&q=pump`). Pure: every
// list declares a `QuerySpec` — the filter keys it knows with their closed value sets, the sort
// keys and whether it searches — and this module parses, normalizes and serializes against it.
// Unknown keys and values are dropped; `?asset=<id>` (contracts §39) is a filter like the others;
// parse ∘ serialize is the identity on a normalized query; `me` stays `me` in the URL and in a
// saved view and resolves to the signed-in person when a list filters (`resolveMe`).

export type SortDir = "asc" | "desc";

export interface ListSort {
  key: string;
  dir: SortDir;
}

export interface ListQuery {
  /** Filter key → its values in canonical order; a key without values is absent. */
  filters: Readonly<Record<string, readonly string[]>>;
  /** Null: the list's own default order. */
  sort: ListSort | null;
  /** The search text as typed; `""` when there is none. */
  q: string;
}

export interface FilterSpec {
  key: string;
  /** A closed set in its canonical order (statuses, priorities); absent = free tokens (ids). */
  values?: readonly string[];
  /** At most one value (a due bucket, a period): the first one wins. */
  single?: boolean;
}

export interface QuerySpec {
  filters: readonly FilterSpec[];
  /** The sort keys the list accepts. */
  sorts: readonly string[];
  /** Whether the list has a search box (`q`). */
  search?: boolean;
}

export const EMPTY_QUERY: ListQuery = Object.freeze({
  filters: Object.freeze({}),
  sort: null,
  q: "",
});

/**
 * What a free value may look like: a ULID, `me`, `unassigned`, `any`, `none`, a period such as
 * `30d` or `2026-09-01..2026-09-30`. Never a comma (the separator) or a space.
 */
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Longest search text kept in the URL. */
export const SEARCH_MAX = 200;

/** `sort` and `q` are the query's own; a filter may never take those names. */
const RESERVED = new Set(["sort", "q"]);

/** The text without lone surrogates, which `encodeURIComponent` cannot encode (it throws). */
function wellFormed(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += text.charAt(i);
  }
  return out;
}

function normalizeSearch(q: string): string {
  const text = wellFormed(q.slice(0, SEARCH_MAX));
  return text.trim() === "" ? "" : text;
}

/** The values of one filter as the spec keeps them: known, unique, canonical order. */
function normalizeValues(spec: FilterSpec, raw: readonly string[]): string[] {
  let values: string[];
  if (spec.values) {
    const given = new Set(raw);
    values = spec.values.filter((v) => given.has(v));
    if (spec.single) {
      const first = raw.find((v) => spec.values?.includes(v));
      values = first === undefined ? [] : [first];
    }
  } else {
    const valid = raw.filter((v) => TOKEN.test(v));
    values = spec.single ? valid.slice(0, 1) : [...new Set(valid)].sort();
  }
  return values;
}

/** The query as the spec keeps it; `normalizeQuery(normalizeQuery(q)) = normalizeQuery(q)`. */
export function normalizeQuery(query: ListQuery, spec: QuerySpec): ListQuery {
  const filters: Record<string, readonly string[]> = {};
  for (const f of spec.filters) {
    if (RESERVED.has(f.key)) continue;
    const raw = query.filters[f.key];
    if (!raw || raw.length === 0) continue;
    const values = normalizeValues(f, raw);
    if (values.length > 0) filters[f.key] = values;
  }
  const sort = query.sort && spec.sorts.includes(query.sort.key) ? query.sort : null;
  const q = spec.search ? normalizeSearch(query.q) : "";
  return {
    filters,
    sort: sort ? { key: sort.key, dir: sort.dir === "desc" ? "desc" : "asc" } : null,
    q,
  };
}

/** Reads a URL query (`?a=b` or `a=b`) against the list's spec. */
export function parseListQuery(search: string, spec: QuerySpec): ListQuery {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const filters: Record<string, string[]> = {};
  for (const f of spec.filters) {
    const all = params.getAll(f.key);
    if (all.length === 0) continue;
    filters[f.key] = all.flatMap((v) => v.split(",")).map((v) => v.trim());
  }
  let sort: ListSort | null = null;
  const rawSort = params.get("sort");
  if (rawSort) {
    const desc = rawSort.startsWith("-");
    sort = { key: desc ? rawSort.slice(1) : rawSort, dir: desc ? "desc" : "asc" };
  }
  return normalizeQuery({ filters, sort, q: params.get("q") ?? "" }, spec);
}

/** Writes the query in the spec's key order, no leading `?`; `""` for the list as it opens. */
export function serializeListQuery(query: ListQuery, spec: QuerySpec): string {
  const q = normalizeQuery(query, spec);
  const parts: string[] = [];
  for (const f of spec.filters) {
    const values = q.filters[f.key];
    if (values && values.length > 0) {
      parts.push(`${f.key}=${values.map((v) => encodeURIComponent(v)).join(",")}`);
    }
  }
  if (q.sort)
    parts.push(`sort=${q.sort.dir === "desc" ? "-" : ""}${encodeURIComponent(q.sort.key)}`);
  if (q.q) parts.push(`q=${encodeURIComponent(q.q)}`);
  return parts.join("&");
}

/** The values of a filter (empty when the filter is off). */
export function filterValues(query: ListQuery, key: string): readonly string[] {
  return query.filters[key] ?? [];
}

/** The query with one filter replaced (`[]` removes it). */
export function withFilter(query: ListQuery, key: string, values: readonly string[]): ListQuery {
  const filters = { ...query.filters };
  if (values.length === 0) delete filters[key];
  else filters[key] = [...values];
  return { ...query, filters };
}

/** The query with one value of a filter switched on or off. */
export function toggleValue(query: ListQuery, key: string, value: string): ListQuery {
  const current = filterValues(query, key);
  return withFilter(
    query,
    key,
    current.includes(value) ? current.filter((v) => v !== value) : [...current, value],
  );
}

/** How many filter values are on (the Filter button's badge). */
export function activeFilterCount(query: ListQuery): number {
  let n = 0;
  for (const values of Object.values(query.filters)) n += values.length;
  return n;
}

/** Whether anything narrows or reorders the list: a filter, a search or a sort. */
export function isNarrowed(query: ListQuery): boolean {
  return activeFilterCount(query) > 0 || query.q.trim() !== "" || query.sort !== null;
}

/** Whether two queries are the same list once normalized (a saved view against the URL). */
export function sameQuery(a: ListQuery, b: ListQuery, spec: QuerySpec): boolean {
  return serializeListQuery(a, spec) === serializeListQuery(b, spec);
}

/** `me` → the signed-in person's id; every other value as it is. */
export function resolveMe(values: readonly string[], personId: string | null): string[] {
  return values.map((v) => (v === "me" ? (personId ?? "me") : v));
}

/** The sort `key` in its default direction, or the other direction when it is already on. */
export function nextSort(current: ListSort | null, key: string, defaultDir: SortDir): ListSort {
  if (current?.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  return { key, dir: defaultDir };
}
