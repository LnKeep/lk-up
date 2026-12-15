// The history of a record (contracts §117): the pure part. One `change_log` line per accepted op of
// a synced entity whose effect is a change — the op's kind, the fields that really changed
// (`{ field: [before, after] }`, after the merge: a write that lost per-field LWW changes nothing),
// who and when, and the record whose history the line belongs to (its root). The runtime writes the
// lines inside the acceptance transaction of the op (`persist()`); `changeRowsFromLog` rebuilds
// the same lines from the durable log (the first start after the migration), through the same
// functions, so a replay and the live write cannot disagree.

import { lkMetaOf } from "@lkup/lk-contract";
import { isEntityName, ruleMetaOf, type SqliteDriver, SYSTEM_ACTOR_ID, specOf } from "@lkup/schema";
import {
  type AcceptedOp,
  canonicalJson,
  changeReasonText,
  type EntityState,
  EntityStore,
  type Epoch,
  effectiveFields,
  hlcPhysical,
  type LogFloor,
  type Op,
  type PolicyRegistry,
  type ReadableStore,
} from "@lkup/sync";
import { readMeta, writeMeta } from "../db/open.ts";

/** Entities nobody's record is made of: an inbox, list views and machine readings (117.2). */
export const CHANGE_LOG_SKIP: ReadonlySet<string> = new Set([
  "notification",
  "saved_view",
  "meter_reading",
]);

/** The line's own who and when, and forward-compatible unknowns (117.3, as §108's «Changes»). */
export const SKIP_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "created_at",
  "updated_at",
  "_extra",
  "by",
  "at",
]);

/** A value longer than this (its `canonicalJson`) is stored as `{ "$long": <length> }` (117.3). */
export const CHANGE_VALUE_MAX = 256;

/** The records that have a history page (117.4): the entities `GET /api/history/:entity/:id` serves. */
export const HISTORY_ROOTS = [
  "work_order",
  "request",
  "asset",
  "part",
  "pm_schedule",
  "procedure",
  "vendor",
  "purchase_order",
  // Contracts §147.6: a stop's own history, to say who made and ended it.
  "downtime_event",
  // Contracts §164.4: a component's own history (sent for repair, back in stock); its lines are
  // already rooted at itself.
  "component_instance",
] as const;
export type HistoryRoot = (typeof HISTORY_ROOTS)[number];

const ROOT_SET: ReadonlySet<string> = new Set(HISTORY_ROOTS);

export function isHistoryRoot(value: string): value is HistoryRoot {
  return ROOT_SET.has(value);
}

/** One `change_log` row without its rowid: what `changeRowOf` makes and the table stores. */
export interface ChangeRow {
  epoch_id: string;
  server_seq: number;
  entity: string;
  entity_id: string;
  root_entity: string;
  root_id: string;
  root2_entity: string | null;
  root2_id: string | null;
  site_id: string | null;
  actor_id: string;
  node_id: string;
  node_kind: string;
  /** The device's time: the physical part of the op's HLC. */
  at: number;
  /** The server's time of the commit. */
  received_at: number;
  kind: "create" | "update" | "delete" | "restore" | "append" | "retract";
  /** The canonical JSON of `{ field: [before, after] }`, or null. */
  fields: string | null;
  reason: string | null;
  /**
   * Contracts §119.16: the automation rule behind the line — its id, from the `_rule` marker of an
   * op the server signed as the system actor; null for every other line, and for lines written
   * before the migration. `rule_name` is the name the rule had when the line was written: the
   * marker carries the id only, so `changeRowOf` leaves the name null and `ChangeLog.record`
   * fills it from the rule table (it stays on the line when the rule is renamed or deleted).
   */
  rule_id: string | null;
  rule_name: string | null;
  /**
   * Contracts §147.5: the LineKeeper On device link behind the line — its id, from the `_lk` marker
   * of an op the bridge made as the system actor (§146.6); null for every other line, and for lines
   * written before the migration. `device_name` is the name the device had when the line was written:
   * the marker carries the id only, so `changeRowOf` leaves the name null and `ChangeLog.record`
   * fills it from the link table (it stays on the line when the device is renamed).
   */
  device_link_id: string | null;
  device_name: string | null;
}

/** What the store held before an op: the record, and for a retract the row it cancels (117.5). */
export interface Seen {
  before: EntityState | undefined;
  target: EntityState | undefined;
}

/**
 * Reads the record an op is about (and a retract's target) from the store — call it before the op
 * is applied: the merge never writes a record in place, so what it returns stays the before-state
 * after `apply()` (contracts §57).
 */
export function seenBefore(store: ReadableStore, op: Op): Seen {
  const before = store.get(op.entity, op.entity_id);
  if (op.kind !== "retract") return { before, target: undefined };
  const targetId = op.payload.retracts;
  return {
    before,
    target: typeof targetId === "string" ? store.get(op.entity, targetId) : undefined,
  };
}

export interface Roots {
  root_entity: string;
  root_id: string;
  root2_entity: string | null;
  root2_id: string | null;
}

/** Children of a work order, by the column that names it (117.4). */
const WORK_ORDER_CHILDREN: ReadonlySet<string> = new Set([
  "wo_status_transition",
  "checklist_result",
  "signature_proof",
  "labor_entry",
  "additional_cost",
  "approval",
  "scan_confirmation",
  "work_order_asset",
  "work_timer",
  "part_reservation",
]);

/** Rows that name the record they belong to by an `entity` / `entity_id` pair. */
const PAIR_CHILDREN: ReadonlySet<string> = new Set([
  "comment",
  "attachment_link",
  "custom_field_value",
  "document_link",
]);

const PART_CHILDREN: ReadonlySet<string> = new Set([
  "part_compatibility",
  "part_site_limits",
  "part_storeroom_limits",
]);

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function own(entity: string, id: string): Roots {
  return { root_entity: entity, root_id: id, root2_entity: null, root2_id: null };
}

function under(entity: string, id: string | null, fallback: Roots): Roots {
  return id === null ? fallback : own(entity, id);
}

/**
 * The record whose history a row belongs to (contracts §117.4), from the row's fields (the
 * after-state; for a retract the target's). An entity that is not listed — and a child whose
 * parent column is empty — is its own root.
 */
export function rootsOf(entity: string, fields: Record<string, unknown>, id: string): Roots {
  const itself = own(entity, id);
  if (ROOT_SET.has(entity)) return itself;
  if (WORK_ORDER_CHILDREN.has(entity) || entity === "inventory_movement") {
    return under("work_order", str(fields.work_order_id), itself);
  }
  if (PAIR_CHILDREN.has(entity)) {
    const parent = str(fields.entity);
    const parentId = str(fields.entity_id);
    return parent !== null && parentId !== null && ROOT_SET.has(parent)
      ? own(parent, parentId)
      : itself;
  }
  switch (entity) {
    case "wo_link": {
      const from = str(fields.from_id);
      const to = str(fields.to_id);
      if (from === null) return itself;
      return {
        root_entity: "work_order",
        root_id: from,
        root2_entity: to === null ? null : "work_order",
        root2_id: to,
      };
    }
    case "purchase_order_line":
    case "po_approval":
      return under("purchase_order", str(fields.purchase_order_id), itself);
    case "vendor_part": {
      const partId = str(fields.part_id);
      const vendorId = str(fields.vendor_id);
      if (partId === null) return itself;
      return {
        root_entity: "part",
        root_id: partId,
        root2_entity: vendorId === null ? null : "vendor",
        root2_id: vendorId,
      };
    }
    case "vendor_document":
      return under("vendor", str(fields.vendor_id), itself);
    case "request_feedback":
      return under("request", str(fields.request_id), itself);
    default:
      return PART_CHILDREN.has(entity) ? under("part", str(fields.part_id), itself) : itself;
  }
}

/** A stored value: raw, null for absent, a length marker for a long one (117.3). */
function stored(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  const json = canonicalJson(value);
  return json.length > CHANGE_VALUE_MAX ? { $long: json.length } : value;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

function pairs(entries: Array<[string, unknown, unknown]>): string | null {
  if (entries.length === 0) return null;
  const out: Record<string, [unknown, unknown]> = {};
  for (const [field, before, after] of entries.sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    out[field] = [stored(before), stored(after)];
  }
  return canonicalJson(out);
}

function siteOf(
  entity: string,
  entityId: string,
  ...fieldSets: Array<Record<string, unknown> | undefined>
): string | null {
  if (!isEntityName(entity)) return null;
  const column = specOf(entity).siteColumn;
  if (column === null) return null;
  if (column === "id") return entityId;
  for (const fields of fieldSets) {
    const site = fields ? str(fields[column]) : null;
    if (site !== null) return site;
  }
  return null;
}

export interface ChangeRowContext {
  /** The server's time of the commit (`ops.received_at`). */
  receivedAt: number;
  /** The kind of node that sent the op, as 117.6 words it. */
  nodeKind: string;
}

/**
 * The line an accepted op leaves (contracts §117.3), or null when it leaves none: a refused op,
 * an entity in `CHANGE_LOG_SKIP`, an update that changed nothing (it lost per-field LWW, or wrote
 * the value the record had), deleting a deleted record. `seen` is read before the op was applied,
 * `after` is the record after it.
 */
export function changeRowOf(
  op: AcceptedOp,
  seen: Seen,
  after: EntityState | undefined,
  ctx: ChangeRowContext,
): ChangeRow | null {
  if (op.result.status !== "accepted" || CHANGE_LOG_SKIP.has(op.entity) || !after) return null;
  const { before, target } = seen;
  let kind: ChangeRow["kind"];
  let fields: string | null;
  let rootFields = after.fields;
  if (op.kind === "create" || op.kind === "append") {
    kind = op.kind;
    fields = pairs(
      Object.entries(after.fields)
        .filter(([k, v]) => !SKIP_FIELDS.has(k) && v !== null && v !== undefined)
        .map(([k, v]) => [k, null, v]),
    );
  } else if (op.kind === "retract") {
    kind = "retract";
    const was = target?.fields ?? {};
    const entries: Array<[string, unknown, unknown]> = [];
    const targetId = op.payload.retracts;
    entries.push(["retracts", null, typeof targetId === "string" ? targetId : null]);
    for (const k of new Set([...Object.keys(was), ...Object.keys(after.fields)])) {
      if (SKIP_FIELDS.has(k) || k === "retracts") continue;
      if (!same(was[k], after.fields[k])) entries.push([k, was[k], after.fields[k]]);
    }
    fields = pairs(entries);
    if (target) rootFields = target.fields;
  } else {
    const was = before?.fields ?? {};
    const deletedBefore = was.deleted_at ?? null;
    const deletedAfter = after.fields.deleted_at ?? null;
    kind =
      deletedBefore === null && deletedAfter !== null
        ? "delete"
        : deletedBefore !== null && deletedAfter === null
          ? "restore"
          : "update";
    const entries: Array<[string, unknown, unknown]> = [];
    for (const k of Object.keys(effectiveFields(op))) {
      if (SKIP_FIELDS.has(k) || k === "deleted_at" || k === "deleted_by") continue;
      if (!same(was[k], after.fields[k])) entries.push([k, was[k], after.fields[k]]);
    }
    fields = pairs(entries);
    if (kind === "update" && fields === null) return null;
  }
  const roots = rootsOf(op.entity, rootFields, op.entity_id);
  // Contracts §119.16, §119.17 d: `_rule` counts only on the system actor's ops — on a phone's or a
  // token's op it is ignored metadata, never shown as a rule.
  const rule = op.actor_id === SYSTEM_ACTOR_ID ? ruleMetaOf(op.payload) : null;
  // Contracts §147.5: `_lk` counts only on the system actor's ops, as `_rule` does.
  const device = op.actor_id === SYSTEM_ACTOR_ID ? lkMetaOf(op.payload) : null;
  return {
    epoch_id: op.epoch_id,
    server_seq: op.server_seq,
    entity: op.entity,
    entity_id: op.entity_id,
    ...roots,
    site_id: siteOf(op.entity, op.entity_id, after.fields, target?.fields),
    actor_id: op.actor_id,
    node_id: op.node_id,
    node_kind: ctx.nodeKind,
    at: hlcPhysical(op.hlc),
    received_at: ctx.receivedAt,
    kind,
    fields,
    reason: changeReasonText(op.payload._reason),
    rule_id: rule?.id ?? null,
    // The marker has no name (119.16): the writer of the line looks it up.
    rule_name: null,
    device_link_id: device?.link ?? null,
    // The marker has no name either (146.6): the writer of the line looks it up.
    device_name: null,
  };
}

export interface ChangeLogSource {
  policies: PolicyRegistry;
  /** The epoch chain, oldest first. */
  chain: readonly Epoch[];
  /** The retention floors on file, by epoch. */
  floors: ReadonlyMap<string, LogFloor>;
  /** Every logged op in `(epoch chain order, server_seq)` order, the input of `Authority.loadLog`. */
  ops: readonly AcceptedOp[];
  receivedAt: (op: AcceptedOp) => number;
  nodeKind: (op: AcceptedOp) => string;
}

/**
 * The lines the log still holds (contracts §117.8), in order: a fresh store, each epoch's floor
 * put in chain order, then every accepted op through the same `seenBefore` / `apply` /
 * `changeRowOf` as `persist()`. The store lives only for the pass.
 */
export function changeRowsFromLog(source: ChangeLogSource): ChangeRow[] {
  const store = new EntityStore(source.policies);
  for (const epoch of source.chain) {
    const floor = source.floors.get(epoch.id);
    if (floor) for (const state of floor.states) store.put(state);
  }
  const rows: ChangeRow[] = [];
  for (const op of source.ops) {
    if (op.result.status !== "accepted") continue;
    const seen = seenBefore(store, op);
    store.apply(op);
    const row = changeRowOf(op, seen, store.get(op.entity, op.entity_id), {
      receivedAt: source.receivedAt(op),
      nodeKind: source.nodeKind(op),
    });
    if (row) rows.push(row);
  }
  return rows;
}

/** The `meta` key that says from when the table is complete (contracts §117.8). */
export const CHANGE_LOG_SINCE_KEY = "change_log_since";

/** A stored line: the row with its rowid, which is the acceptance order and the page cursor. */
export interface ChangeLogRow extends ChangeRow {
  id: number;
}

const INSERT_LINE = `INSERT OR IGNORE INTO change_log (epoch_id, server_seq, entity, entity_id, root_entity, root_id, root2_entity, root2_id, site_id, actor_id, node_id, node_kind, at, received_at, kind, fields, reason, rule_id, rule_name, device_link_id, device_name)
 VALUES ($epoch_id, $server_seq, $entity, $entity_id, $root_entity, $root_id, $root2_entity, $root2_id, $site_id, $actor_id, $node_id, $node_kind, $at, $received_at, $kind, $fields, $reason, $rule_id, $rule_name, $device_link_id, $device_name)`;

export interface ChangeLogDeps {
  /** The live database (it is swapped by a restore, so asked for each time). */
  db: () => SqliteDriver;
  /** The authority's state: the signer's actor tells a contractor from a requester. */
  state: () => ReadableStore;
  log: (message: string) => void;
}

/**
 * The table and its upkeep (contracts §117): `record` inside the acceptance transaction, the
 * backfill at the first start after the migration, the node kind of 117.6, and the page the
 * history route reads.
 */
export class ChangeLog {
  private readonly deps: ChangeLogDeps;

  constructor(deps: ChangeLogDeps) {
    this.deps = deps;
  }

  /**
   * Writes one line; the (epoch, seq) pair is unique, so a replay never doubles it (117.5). A line
   * a rule made (119.16) gets the rule's name now, from the rule table, and keeps it: a rule renamed
   * or deleted later does not change what the line says. A rule already gone has no name to give —
   * the line reads «Server · a rule».
   */
  record(row: ChangeRow): void {
    const db = this.deps.db();
    const name =
      row.rule_id !== null && row.rule_name === null
        ? (db.get<{ name: string }>("SELECT name FROM automation_rule WHERE id = $id", {
            id: row.rule_id,
          })?.name ?? null)
        : row.rule_name;
    // Contracts §147.5: a line the bridge made gets the device's name now, from the link table: the
    // name the device reported in its hello, else the name the admin gave the link.
    const link =
      row.device_link_id !== null && row.device_name === null
        ? db.get<{ device_name: string | null; name: string }>(
            "SELECT device_name, name FROM lk_device_link WHERE id = $id",
            { id: row.device_link_id },
          )
        : undefined;
    const deviceName = link ? (link.device_name ?? link.name) : row.device_name;
    db.run(INSERT_LINE, { ...row, rule_name: name, device_name: deviceName });
  }

  /**
   * Where a line's node stands as 117.6 words it, at write time: the node row's kind; a node with
   * a `station` row is a `station`; the signer is a `contractor_link` when its actor's person is a
   * contractor, a `telegram` message (contracts §159.9) when it is any other person, else a
   * `survey_link` (its actor is a link's id); no node row, `unknown`. Two primary-key reads.
   */
  nodeKind(op: { node_id: string; actor_id: string }): string {
    const db = this.deps.db();
    const node = db.get<{ kind: string }>("SELECT kind FROM node WHERE id = $id", {
      id: op.node_id,
    });
    if (!node) return "unknown";
    if (node.kind === "signer") {
      const person = this.deps.state().get("person", op.actor_id);
      if (person?.fields.kind === "contractor") return "contractor_link";
      return person ? "telegram" : "survey_link";
    }
    const station = db.get("SELECT 1 AS found FROM station WHERE node_id = $id", {
      id: op.node_id,
    });
    return station ? "station" : node.kind;
  }

  /** The time from which the table is complete, in ms; null when it holds everything (`0`). */
  since(): number | null {
    const raw = readMeta(this.deps.db(), CHANGE_LOG_SINCE_KEY);
    const n = raw === undefined ? 0 : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * The first start after the migration (and a restored pre-migration snapshot): fills the table
   * from what the log still holds and records `change_log_since`, in one transaction (a crash
   * redoes it). `OR IGNORE`, so lines already there stay. Does nothing once `meta` has the key.
   */
  backfillIfNeeded(input: {
    policies: PolicyRegistry;
    chain: readonly Epoch[];
    floors: ReadonlyMap<string, LogFloor>;
    ops: readonly AcceptedOp[];
    now: number;
  }): void {
    const db = this.deps.db();
    if (readMeta(db, CHANGE_LOG_SINCE_KEY) !== undefined) return;
    const received = new Map<string, number>();
    for (const r of db.all<{ op_id: string; received_at: number | null }>(
      "SELECT op_id, received_at FROM ops WHERE server_seq IS NOT NULL",
    )) {
      if (r.received_at !== null) received.set(r.op_id, r.received_at);
    }
    const rows = changeRowsFromLog({
      policies: input.policies,
      chain: input.chain,
      floors: input.floors,
      ops: input.ops,
      receivedAt: (op) => received.get(op.op_id) ?? hlcPhysical(op.hlc),
      nodeKind: (op) => this.nodeKind(op),
    });
    let oldest = Number.POSITIVE_INFINITY;
    for (const at of received.values()) if (at < oldest) oldest = at;
    const since = input.floors.size === 0 ? 0 : Number.isFinite(oldest) ? oldest : input.now;
    db.transaction(() => {
      for (const row of rows) this.record(row);
      writeMeta(db, CHANGE_LOG_SINCE_KEY, String(since));
    });
    this.deps.log(`change log: ${rows.length} lines backfilled`);
  }

  /**
   * The lines of one record's history, newest first: those whose root or second root it is, with
   * `id < before`, at most `limit` (contracts §117.12; one indexed range per root).
   */
  page(root: { entity: string; id: string }, before: number | null, limit: number): ChangeLogRow[] {
    const cap = before ?? Number.MAX_SAFE_INTEGER;
    const params = { entity: root.entity, id: root.id, before: cap, limit };
    return this.deps.db().all<ChangeLogRow>(
      `SELECT * FROM (SELECT * FROM change_log WHERE root_entity = $entity AND root_id = $id AND id < $before ORDER BY id DESC LIMIT $limit)
       UNION
       SELECT * FROM (SELECT * FROM change_log WHERE root2_entity = $entity AND root2_id = $id AND id < $before ORDER BY id DESC LIMIT $limit)
       ORDER BY id DESC LIMIT $limit`,
      params,
    );
  }

  /**
   * The newest line that changed a person's `email` (contracts §120.7 step 3): who wrote it and the
   * value it left. `null` when the table holds none (an address last changed before a retention
   * floor, or never written). One indexed range on `change_log_root_idx`, newest first.
   */
  lastEmailWrite(personId: string): { actor_id: string; after: unknown } | null {
    const row = this.deps.db().get<{ actor_id: string; fields: string }>(
      `SELECT actor_id, fields FROM change_log
         WHERE root_entity = 'person' AND root_id = $id AND entity = 'person' AND entity_id = $id
           AND json_extract(fields, '$.email') IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      { id: personId },
    );
    if (!row) return null;
    try {
      const pair = (JSON.parse(row.fields) as { email?: unknown }).email;
      return Array.isArray(pair) && pair.length === 2
        ? { actor_id: row.actor_id, after: pair[1] }
        : null;
    } catch {
      return null;
    }
  }

  /** Whether the record's own `create` line is in the table (the history is complete). */
  hasCreate(root: { entity: string; id: string }): boolean {
    return (
      this.deps
        .db()
        .get(
          "SELECT 1 AS found FROM change_log WHERE root_entity = $entity AND root_id = $id AND entity = $entity AND entity_id = $id AND kind = 'create' LIMIT 1",
          { entity: root.entity, id: root.id },
        ) !== undefined
    );
  }
}
