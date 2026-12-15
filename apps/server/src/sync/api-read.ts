// The reader of the REST API v1 (contracts §115.6): the minimal server-side reader for an arbitrary
// person, per entity. What it lists is exactly what `bootstrap` sends that person — the states of
// the entity for which the read predicate (`canReadState`) holds — so an API list is the person's
// own bootstrap, and an operator never reads another's request here either (the property test
// says so). A record is `rawRow(state)` (the fields as stored); a purchase order adds `lines`. A
// page costs the page, not the entity: a sorted id array per entity and a PO's line index, kept
// until the entity gains or loses a record, and the predicate evaluated lazily (see «the indexes»).
//
// Two ways to list. **All mode**: the readable records, filtered, by `id`, after the cursor.
// **Changes mode** (`changed_since=<sync token>`): the records an accepted entry of `Authority.log`
// touched after the token's sequence — the server's own sequence, not the writing device's clock,
// so a change a phone kept offline for two days is not missed by a poller.
//
// Contracts §123.5: a list may also be filtered by columns (`?status=open,on_hold`), searched (`?q=`)
// and walked newest first (`?order=desc`). All of it runs lazily inside the same walk and changes
// nothing about who may read what: a filter only ever removes rows from what the person's bootstrap
// holds. The read predicate runs BEFORE `q` and the column filters, so the text of a row the person
// cannot read is never looked at and what it says moves neither the page nor the time it takes. The
// walk of a filtered list is bounded (`LIST_SCAN_MAX`) by the ids it WALKS, matching or not, readable
// or not, and a page that ends on the budget names the last id walked — which may be a row the
// person cannot read. So every cursor is SEALED (`api-cursor.ts`): opaque to the caller, bound to the
// resource, the filters and the person, never forgeable from the public query.

import { createHash } from "node:crypto";
import { isUlid, seesCosts } from "@lkup/schema";
import { type ActorCtx, canonicalJson, type EntityState } from "@lkup/sync";
import { FILTER_VALUES_MAX, filterValueSchema } from "./api-bodies.ts";
import type { CursorSealer } from "./api-cursor.ts";
import { type ApiResource, siteColumnOf } from "./api-resources.ts";
import { rawRow } from "./export.ts";
import type { SyncRuntime } from "./runtime.ts";
import { matrixActor } from "./session-actor.ts";

export const LIST_LIMIT_DEFAULT = 100;
export const LIST_LIMIT_MAX = 500;
/** A page of a filtered or searched list walks at most this many ids (changes mode: touched entries). */
export const LIST_SCAN_MAX = 20_000;
/** `q` is 1–100 characters after trimming. */
export const SEARCH_MAX = 100;
const LIST_PARAMS = [
  "limit",
  "cursor",
  "site_id",
  "include_deleted",
  "changed_since",
  "q",
  "order",
] as const;

/** A refusal the router answers as `{ error, message, detail? }`. */
export interface ApiFailure {
  ok: false;
  status: 400 | 409;
  error: "invalid_query" | "invalid_cursor" | "sync_token_expired";
  detail?: Record<string, unknown>;
}

/** The actor to read for: the person's ordinary `ActorCtx`, as `bootstrap` takes it. */
export type ReadActor = ActorCtx;

export interface ListQuery {
  limit: number;
  cursor: string | null;
  site_id: string | null;
  include_deleted: boolean;
  /** `{ epoch, seq }` of a sync token; null in all mode. */
  changed_since: { epoch: string; seq: number } | null;
  /** The raw `changed_since` (part of the cursor's filter hash). */
  changed_since_raw: string | null;
  /** Contracts §123.5: `q` trimmed and lower-cased; a row passes when a search column contains it. */
  q: string | null;
  /** Column filters, by column name, each with its distinct values sorted: «any of». */
  filters: Array<{ column: string; values: string[] }>;
  /** `desc` walks the id index downwards (all mode only). */
  order: "asc" | "desc";
}

export interface ListResult {
  ok: true;
  data: Array<Record<string, unknown>>;
  next_cursor: string | null;
  sync_token: string;
}

const fail = (
  error: ApiFailure["error"],
  status: ApiFailure["status"],
  detail?: Record<string, unknown>,
): ApiFailure => (detail ? { ok: false, status, error, detail } : { ok: false, status, error });

// ----- the query -------------------------------------------------------------------------------

/**
 * Parses and checks the query of a list (contracts §115.6): any other parameter, a repeated one, a
 * bad value, or `site_id` on a resource without a site column is `invalid_query`.
 */
export function parseListQuery(
  resource: ApiResource,
  params: URLSearchParams,
): ListQuery | ApiFailure {
  const known = new Set<string>([...LIST_PARAMS, ...(resource.filters ?? [])]);
  for (const key of new Set(params.keys())) {
    if (!known.has(key)) return fail("invalid_query", 400, { parameter: key });
    if (params.getAll(key).length > 1) return fail("invalid_query", 400, { parameter: key });
  }
  let limit = LIST_LIMIT_DEFAULT;
  const rawLimit = params.get("limit");
  if (rawLimit !== null) {
    if (!/^\d{1,4}$/.test(rawLimit)) return fail("invalid_query", 400, { parameter: "limit" });
    limit = Number(rawLimit);
    if (limit < 1 || limit > LIST_LIMIT_MAX) {
      return fail("invalid_query", 400, { parameter: "limit" });
    }
  }
  const cursor = params.get("cursor");
  if (cursor !== null && cursor === "") return fail("invalid_cursor", 400);
  const siteId = params.get("site_id");
  if (siteId !== null && (!isUlid(siteId) || siteColumnOf(resource) === null)) {
    return fail("invalid_query", 400, { parameter: "site_id" });
  }
  let includeDeleted = false;
  const rawDeleted = params.get("include_deleted");
  if (rawDeleted !== null) {
    if (rawDeleted !== "true" && rawDeleted !== "false") {
      return fail("invalid_query", 400, { parameter: "include_deleted" });
    }
    includeDeleted = rawDeleted === "true";
  }
  let changedSince: ListQuery["changed_since"] = null;
  const rawSince = params.get("changed_since");
  if (rawSince !== null) {
    const m = /^([^.]+)\.(\d{1,15})$/.exec(rawSince);
    if (!m || !isUlid(m[1])) return fail("invalid_query", 400, { parameter: "changed_since" });
    changedSince = { epoch: m[1] as string, seq: Number(m[2]) };
  }
  // ----- contracts §123.5: `q`, the column filters, `order` -----
  let search: string | null = null;
  const rawSearch = params.get("q");
  if (rawSearch !== null) {
    const trimmed = rawSearch.trim();
    if (!resource.search || trimmed.length < 1 || trimmed.length > SEARCH_MAX) {
      return fail("invalid_query", 400, { parameter: "q" });
    }
    search = trimmed.toLowerCase();
  }
  let order: ListQuery["order"] = "asc";
  const rawOrder = params.get("order");
  if (rawOrder !== null) {
    if ((rawOrder !== "asc" && rawOrder !== "desc") || changedSince !== null) {
      return fail("invalid_query", 400, { parameter: "order" });
    }
    order = rawOrder;
  }
  const filters: ListQuery["filters"] = [];
  for (const column of [...(resource.filters ?? [])].sort()) {
    const raw = params.get(column);
    if (raw === null) continue;
    const parts = raw.split(",");
    if (parts.length > FILTER_VALUES_MAX) return fail("invalid_query", 400, { parameter: column });
    const schema = filterValueSchema(resource, column);
    for (const part of parts) {
      if (!schema.safeParse(part).success) return fail("invalid_query", 400, { parameter: column });
    }
    filters.push({ column, values: [...new Set(parts)].sort() });
  }
  return {
    limit,
    cursor,
    site_id: siteId,
    include_deleted: includeDeleted,
    changed_since: changedSince,
    changed_since_raw: rawSince,
    q: search,
    filters,
    order,
  };
}

/** `get` takes `include_deleted` (for the lines of an order) and nothing else. */
export function parseGetQuery(params: URLSearchParams): { include_deleted: boolean } | ApiFailure {
  for (const key of new Set(params.keys())) {
    if (key !== "include_deleted" || params.getAll(key).length > 1) {
      return fail("invalid_query", 400, { parameter: key });
    }
  }
  const raw = params.get("include_deleted");
  if (raw !== null && raw !== "true" && raw !== "false") {
    return fail("invalid_query", 400, { parameter: "include_deleted" });
  }
  return { include_deleted: raw === "true" };
}

// ----- cursor ----------------------------------------------------------------------------------

/** What a sealed cursor holds (`api-cursor.ts` adds `v: 2`); the filters are not in it: they are what it is bound to. */
interface CursorBody {
  m: "all" | "changes";
  e: string;
  s: number;
  q?: number;
  k: string | [number, string];
  /** Contracts §123.5: `"desc"` when the listing walks downwards; absent = ascending. */
  o?: "desc";
}

/**
 * The sha256 of the filters of a request (never its limit), the whole digest in hex (64 characters;
 * review 2, N6: a 64-bit piece of it let two query strings be found, by an offline search of about
 * 2^32 hashes, whose cursors open for each other). The keys of §115 always; contracts §123.5 adds only
 * the keys the request has — `q`, `order` when `desc`, and `filters` (each column with its sorted
 * values) — so a query without them hashes as it did before §123: §115's 16 characters are the first
 * 16 of this. The digest is what a cursor is bound to (`api-cursor.ts`), not something it carries.
 */
export function listFilterHash(resource: ApiResource, q: ListQuery): string {
  const body: Record<string, unknown> = {
    path: resource.path,
    site_id: q.site_id,
    include_deleted: q.include_deleted,
    changed_since: q.changed_since_raw,
  };
  if (q.q !== null) body.q = q.q;
  if (q.order === "desc") body.order = "desc";
  if (q.filters.length > 0) {
    body.filters = Object.fromEntries(q.filters.map((f) => [f.column, f.values]));
  }
  return createHash("sha256").update(canonicalJson(body), "utf8").digest("hex");
}

/** The shape of an opened cursor body, or null when it is not one. */
function cursorBodyOf(b: Record<string, unknown>): CursorBody | null {
  if (b.m !== "all" && b.m !== "changes") return null;
  if (typeof b.e !== "string") return null;
  if (b.o !== undefined && b.o !== "desc") return null;
  if (typeof b.s !== "number" || !Number.isInteger(b.s) || b.s < 0) return null;
  if (b.m === "all") {
    if (typeof b.k !== "string") return null;
  } else {
    if (typeof b.q !== "number" || !Number.isInteger(b.q) || b.q < 0) return null;
    const k = b.k;
    if (
      !Array.isArray(k) ||
      k.length !== 2 ||
      typeof k[0] !== "number" ||
      !Number.isInteger(k[0]) ||
      typeof k[1] !== "string"
    ) {
      return null;
    }
  }
  return b as unknown as CursorBody;
}

// ----- reading ---------------------------------------------------------------------------------

function isDeleted(state: EntityState): boolean {
  return state.cls === "editable" && state.fields.deleted_at != null;
}

/** `site_id` keeps the rows whose site column equals it (and, org-wide, those with no site). */
function inSite(resource: ApiResource, state: EntityState, siteId: string): boolean {
  const column = siteColumnOf(resource);
  if (column === null) return false;
  const value = column === "id" ? state.entity_id : state.fields[column];
  if (value === siteId) return true;
  return resource.orgWide === true && (value === null || value === undefined);
}

/** Contracts §123.5: the column filters and `q`, on the fields as stored (null never matches). */
function matches(resource: ApiResource, q: ListQuery, state: EntityState): boolean {
  for (const { column, values } of q.filters) {
    const value = state.fields[column];
    if (value === null || value === undefined || !values.includes(String(value))) return false;
  }
  if (q.q !== null) {
    const needle = q.q;
    const hit = (resource.search ?? []).some((column) => {
      const value = state.fields[column];
      return typeof value === "string" && value.toLowerCase().includes(needle);
    });
    if (!hit) return false;
  }
  return true;
}

/**
 * Whether the person reads the state: the read predicate `bootstrap` applies and, for the resources
 * that are money all through (labour, other costs; contracts §123.5, §122.7), `seesCosts` at the
 * row's own site — a manager at one site and an operator at another reads the first one's costs only.
 */
function readerFor(
  runtime: SyncRuntime,
  actor: ReadActor,
  resource: ApiResource,
): (state: EntityState) => boolean {
  if (!resource.money) return (state) => runtime.canReadState(actor, state);
  const matrix = matrixActor(actor);
  return (state) => {
    if (!runtime.canReadState(actor, state)) return false;
    const site = state.fields.site_id;
    return typeof site === "string" && seesCosts(matrix, site);
  };
}

// ----- the indexes ------------------------------------------------------------------------------
//
// A page must not cost the whole entity. Per entity the reader keeps the ids in ascending order
// (`idsOf`) and, for an order, the ids of its lines grouped by order (`lineIdsOf`). Both are good
// until a record of the entity is added or removed — `EntityStore.membership(entity)`, the store's
// own per-entity signal, which an update of a record does not move — and are then built again by
// the next list. They hold ids only: the state of a row is read from the store when the page
// reaches it, so a change of a field is seen at once. A page binary-searches to its cursor and
// reads on, applying the filters and the read predicate lazily, until `limit + 1` rows qualify.

interface Indexed<T> {
  at: number;
  value: T;
}
type Store = SyncRuntime["authority"]["store"];
const idIndexes = new WeakMap<Store, Map<string, Indexed<string[]>>>();
const lineIndexes = new WeakMap<Store, Map<string, Indexed<Map<string, string[]>>>>();

function indexOf<T>(
  caches: WeakMap<Store, Map<string, Indexed<T>>>,
  store: Store,
  name: string,
  at: number,
  build: () => T,
): T {
  let per = caches.get(store);
  if (!per) {
    per = new Map();
    caches.set(store, per);
  }
  const hit = per.get(name);
  if (hit && hit.at === at) return hit.value;
  const value = build();
  per.set(name, { at, value });
  return value;
}

/** Every id of one entity in ascending order (ULIDs: code-unit order is id order). */
function idsOf(store: Store, entity: string): readonly string[] {
  return indexOf(idIndexes, store, entity, store.membership(entity), () => {
    const ids: string[] = [];
    for (const state of store.scan(entity)) ids.push(state.entity_id);
    return ids.sort();
  });
}

/** The lines of an order resource grouped by order: line ids, ascending, once per generation. */
function lineIdsOf(store: Store, resource: ApiResource): Map<string, string[]> {
  if (!resource.lines) return new Map();
  const { entity, parent } = resource.lines;
  return indexOf(lineIndexes, store, entity, store.membership(entity), () => {
    const byOrder = new Map<string, string[]>();
    for (const id of idsOf(store, entity)) {
      const order = store.get(entity, id)?.fields[parent];
      if (typeof order !== "string") continue;
      const list = byOrder.get(order);
      if (list) list.push(id);
      else byOrder.set(order, [id]);
    }
    return byOrder;
  });
}

/** The first index whose id is greater than `after` (the ids are ascending). */
function firstAfter(ids: readonly string[], after: string): number {
  let lo = 0;
  let hi = ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((ids[mid] as string) <= after) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first index whose id is not smaller than `at` (the ids are ascending). */
function firstAtLeast(ids: readonly string[], at: string): number {
  let lo = 0;
  let hi = ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((ids[mid] as string) < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The readable lines of the given orders, by order and ascending by id, as records. Deleted lines
 * are left out unless asked for (and always in changes mode).
 */
function linesOf(
  runtime: SyncRuntime,
  actor: ReadActor,
  resource: ApiResource,
  orderIds: readonly string[],
  includeDeleted: boolean,
): Map<string, Array<Record<string, unknown>>> {
  const out = new Map<string, Array<Record<string, unknown>>>();
  if (!resource.lines || orderIds.length === 0) return out;
  const { store } = runtime.authority;
  const { entity, parent } = resource.lines;
  const grouped = lineIdsOf(store, resource);
  for (const order of orderIds) {
    const list: Array<Record<string, unknown>> = [];
    for (const id of grouped.get(order) ?? []) {
      const line = store.get(entity, id);
      if (!line || line.fields[parent] !== order) continue;
      if (!includeDeleted && isDeleted(line)) continue;
      if (runtime.canReadState(actor, line)) list.push(rawRow(line));
    }
    out.set(order, list);
  }
  return out;
}

/** The records of a page: `rawRow`, and for an order its `lines`. */
function recordsOf(
  runtime: SyncRuntime,
  actor: ReadActor,
  resource: ApiResource,
  states: readonly EntityState[],
  includeDeletedLines: boolean,
): Array<Record<string, unknown>> {
  if (!resource.lines) return states.map(rawRow);
  const lines = linesOf(
    runtime,
    actor,
    resource,
    states.map((s) => s.entity_id),
    includeDeletedLines,
  );
  return states.map((s) => ({ ...rawRow(s), lines: lines.get(s.entity_id) ?? [] }));
}

/** One record by id: readable (a soft-deleted one too) or null — unknown and unreadable alike. */
export function getRecord(
  runtime: SyncRuntime,
  actor: ReadActor,
  resource: ApiResource,
  id: string,
  includeDeletedLines = false,
): Record<string, unknown> | null {
  if (!isUlid(id)) return null;
  const state = runtime.authority.store.get(resource.entity, id);
  if (!state || !readerFor(runtime, actor, resource)(state)) return null;
  return recordsOf(runtime, actor, resource, [state], includeDeletedLines)[0] ?? null;
}

// ----- the log, for changes mode ----------------------------------------------------------------

/** The index of the first entry of the log with `server_seq > seq` (the log ascends). */
function firstEntryAfter(log: SyncRuntime["authority"]["log"], seq: number): number {
  let lo = 0;
  let hi = log.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((log[mid]?.op.server_seq ?? 0) <= seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The records an accepted entry touched in a range of the log, by the seq of their last such entry. */
interface Touched {
  ids: string[];
  seqs: number[];
}

/**
 * The ids touched by accepted entries with `from < server_seq ≤ to`, each with the seq of its last
 * such entry, ordered by that seq and then by id: the record the entry names; for a retract also
 * the row it cancels (its `retracted_by` changed); for the lines of an order, the order. The log
 * is read in place (no copy of its tail). A range of an epoch's log never changes once it is
 * closed, so the last few are kept: the pages of one listing read the log once.
 */
const touchedMemo = new WeakMap<object, Map<string, Touched>>();
const TOUCHED_MEMO_MAX = 4;

function touchedIds(
  runtime: SyncRuntime,
  resource: ApiResource,
  from: number,
  to: number,
): Touched {
  const { authority } = runtime;
  let memo = touchedMemo.get(authority);
  if (!memo) {
    memo = new Map();
    touchedMemo.set(authority, memo);
  }
  const memoKey = `${authority.epoch}|${resource.path}|${from}|${to}`;
  const kept = memo.get(memoKey);
  if (kept) return kept;
  const touched = new Map<string, number>();
  const { log } = authority;
  for (let i = firstEntryAfter(log, from); i < log.length; i++) {
    const op = (log[i] as (typeof log)[number]).op;
    if (op.server_seq > to) break;
    if (op.result.status !== "accepted") continue;
    if (op.entity === resource.entity) {
      touched.set(op.entity_id, op.server_seq);
      if (op.kind === "retract" && typeof op.payload.retracts === "string") {
        touched.set(op.payload.retracts, op.server_seq);
      }
    } else if (resource.lines && op.entity === resource.lines.entity) {
      const line = authority.store.get(op.entity, op.entity_id);
      const order = line?.fields[resource.lines.parent] ?? op.payload[resource.lines.parent];
      if (typeof order === "string") touched.set(order, op.server_seq);
    }
  }
  const ranked = [...touched].sort(
    (a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  const result: Touched = { ids: ranked.map((r) => r[0]), seqs: ranked.map((r) => r[1]) };
  memo.set(memoKey, result);
  if (memo.size > TOUCHED_MEMO_MAX) memo.delete(memo.keys().next().value as string);
  return result;
}

/**
 * The first index of `touched` after the position `(seq, id)` in (seq, id) order (the cursor of
 * changes mode).
 */
function firstTouchedAfter(touched: Touched, seq: number, id: string): number {
  let lo = 0;
  let hi = touched.ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const s = touched.seqs[mid] as number;
    const i = touched.ids[mid] as string;
    if (s < seq || (s === seq && i <= id)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** What a listing needs besides the query: the sealer of its cursors, and (tests) a smaller scan budget. */
export interface ListOptions {
  sealer: CursorSealer;
  /** Ids a filtered page walks at most; the router never passes it. */
  scanMax?: number;
}

/**
 * A page of a list (contracts §115.6, §123.5). `limit + 1` records are read to know whether a next
 * page exists; `next_cursor` names the last record of the page. The cost is that of the page, not of
 * the entity (the indexes above), plus the rows the filters and the read predicate skip on the way.
 *
 * A filtered or searched list (`q` or a column filter) walks at most `scanMax` ids per page: reaching
 * it the page ends with what it found — possibly nothing — and `next_cursor` names the last id
 * WALKED, so the next page goes on from there. The walk counts every id it passes, matching or not,
 * readable or not, so where such a page ends is a function of the entity's id list and of the rows
 * the person can read. The read predicate comes before `q` and the filters: the text of a row the
 * person cannot read is never looked at, so it moves neither the page nor its time. The id the cursor
 * names may be a row they cannot read, which is why the cursor is sealed: the caller cannot read it
 * and cannot make one (review of §123, M1).
 */
export function listRecords(
  runtime: SyncRuntime,
  actor: ReadActor,
  resource: ApiResource,
  q: ListQuery,
  opts: ListOptions,
): ListResult | ApiFailure {
  const { authority } = runtime;
  const { store } = authority;
  const epoch = authority.epoch;
  const scanMax = opts.scanMax ?? LIST_SCAN_MAX;
  const changes = q.changed_since !== null;
  const desc = q.order === "desc";
  const scanning = q.q !== null || q.filters.length > 0;
  const canRead = readerFor(runtime, actor, resource);
  const binding = {
    resource: resource.path,
    filter: listFilterHash(resource, q),
    person: actor.actor_id,
  };
  const seal = (body: CursorBody): string => opts.sealer.seal({ ...body }, binding);
  let cursor: CursorBody | null = null;
  if (q.cursor !== null) {
    const opened = opts.sealer.open(q.cursor, binding);
    cursor = opened ? cursorBodyOf(opened) : null;
    if (!cursor || (cursor.m === "changes") !== changes || (cursor.o === "desc") !== desc) {
      return fail("invalid_cursor", 400);
    }
    if (cursor.e !== epoch) return fail("sync_token_expired", 409);
  }
  // The sequence this listing is read up to: kept from the first page in the cursor.
  const high = cursor ? cursor.s : authority.seq_high;
  const syncToken = `${epoch}.${high}`;

  if (!changes) {
    const ids = idsOf(store, resource.entity);
    const after = cursor && typeof cursor.k === "string" ? cursor.k : null;
    const found: EntityState[] = [];
    let walked = 0;
    let lastWalked: string | null = null;
    let budgetHit = false;
    let i: number;
    if (desc) i = after === null ? ids.length - 1 : firstAtLeast(ids, after) - 1;
    else i = after === null ? 0 : firstAfter(ids, after);
    for (; desc ? i >= 0 : i < ids.length; desc ? i-- : i++) {
      if (found.length > q.limit) break;
      if (scanning && walked >= scanMax) {
        budgetHit = true;
        break;
      }
      walked += 1;
      const id = ids[i] as string;
      lastWalked = id;
      const state = store.get(resource.entity, id);
      if (!state) continue;
      if (q.site_id !== null && !inSite(resource, state, q.site_id)) continue;
      if (!q.include_deleted && isDeleted(state)) continue;
      // the read predicate first: a row the person cannot read is never matched (review of §123 L2)
      if (!canRead(state)) continue;
      if (!matches(resource, q, state)) continue;
      found.push(state);
    }
    const more = found.length > q.limit;
    const shown = more ? found.slice(0, q.limit) : found;
    const last = shown[shown.length - 1];
    const next = more && last ? last.entity_id : budgetHit ? lastWalked : null;
    return {
      ok: true,
      data: recordsOf(runtime, actor, resource, shown, q.include_deleted),
      next_cursor:
        next !== null
          ? seal({
              m: "all",
              e: epoch,
              s: high,
              k: next,
              ...(desc ? { o: "desc" as const } : {}),
            })
          : null,
      sync_token: syncToken,
    };
  }

  // Changes mode: the token's epoch must be the current one and its sequence still in the log.
  const since = q.changed_since as { epoch: string; seq: number };
  if (
    since.epoch !== epoch ||
    since.seq < authority.floor_seq ||
    since.seq > authority.seq_high ||
    (cursor && cursor.q !== since.seq)
  ) {
    return fail("sync_token_expired", 409);
  }
  const touched = touchedIds(runtime, resource, since.seq, high);
  let start = 0;
  if (cursor && Array.isArray(cursor.k)) {
    start = firstTouchedAfter(touched, cursor.k[0], cursor.k[1]);
  }
  const found: Array<{ state: EntityState; seq: number }> = [];
  let walked = 0;
  let lastWalked: [number, string] | null = null;
  let budgetHit = false;
  for (let i = start; i < touched.ids.length; i++) {
    if (found.length > q.limit) break;
    if (scanning && walked >= scanMax) {
      budgetHit = true;
      break;
    }
    walked += 1;
    lastWalked = [touched.seqs[i] as number, touched.ids[i] as string];
    const state = store.get(resource.entity, touched.ids[i] as string);
    if (!state) continue;
    if (q.site_id !== null && !inSite(resource, state, q.site_id)) continue;
    if (!canRead(state)) continue;
    if (!matches(resource, q, state)) continue;
    found.push({ state, seq: touched.seqs[i] as number });
  }
  const more = found.length > q.limit;
  const shown = more ? found.slice(0, q.limit) : found;
  const last = shown[shown.length - 1];
  const next: [number, string] | null =
    more && last ? [last.seq, last.state.entity_id] : budgetHit ? lastWalked : null;
  return {
    ok: true,
    data: recordsOf(
      runtime,
      actor,
      resource,
      shown.map((r) => r.state),
      true,
    ),
    next_cursor:
      next !== null ? seal({ m: "changes", e: epoch, s: high, q: since.seq, k: next }) : null,
    sync_token: syncToken,
  };
}

// ----- one list at a time -----------------------------------------------------------------------

/**
 * Runs the list computations of the process one at a time, and yields to the event loop after
 * each: a page is one synchronous stretch, and a burst of list requests must not run back to back
 * while the phones' sync, the websockets and the other routes wait. A task that throws does not
 * break the line.
 */
export class ListQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => T): Promise<T> {
    const result = this.tail.then(task);
    const yielded = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    this.tail = result.then(yielded, yielded);
    return result;
  }
}

/** The one queue of the process: every list of `/api/v1` goes through it. */
export const listQueue = new ListQueue();
