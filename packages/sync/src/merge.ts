// Merge rules (plan 5.2): editable entities are per-field LWW with `_clocks`; append-only entities
// are immutable rows, `retract` adds a row that references the cancelled one. The same code runs on
// the authority and on every replica, so a replica that has applied the same set of accepted ops as
// the authority holds the same state whatever the delivery order (property-tested in merge.test.ts).
//
// Contracts §57: a record, once in a store, is never written in place — a change replaces it with a
// changed copy — so a `StoreView` (a client's optimistic view: a confirmed store plus the effects of
// pending ops) can share the store's records instead of cloning the store, and a record's identity
// changes exactly when its content does. The view applies its ops copy-on-write through the same
// merge functions and never writes its base (property-tested in view.test.ts).

import { canonicalJson, isSafeKey } from "./canonical.ts";
import { hlcPhysical } from "./hlc.ts";
import { type AcceptedOp, isMetaKey, type Op } from "./op.ts";
import type { PolicyRegistry } from "./policy.ts";
import {
  type AppendRow,
  type ConflictNote,
  compareStamp,
  type EditableState,
  type EntityState,
  entityKey,
  type Stamp,
} from "./state.ts";

export const CONFLICT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Bookkeeping timestamps every write carries (the client fills them, see `ClientNode.localWrite`).
 * Two concurrent edits always disagree on them, so they never produce a conflict note.
 */
const STAMP_FIELDS: ReadonlySet<string> = new Set(["created_at", "updated_at"]);

export type ApplyOutcome =
  | { applied: true }
  | { applied: false; reason: "duplicate" | "unknown_entity" | "kind_mismatch" };

/**
 * Fields the op writes: its payload plus server-assigned values. Keys starting with `_` are op
 * metadata (`_base` on the payload, `_counter` on assigned values), never entity fields; `_extra`
 * is a real column and stays (see `isMetaKey`).
 */
export function effectiveFields(op: Op | AcceptedOp): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op.payload)) {
    if (!isMetaKey(k) && isSafeKey(k)) out[k] = v;
  }
  const assigned = "result" in op ? op.result.assigned : undefined;
  if (assigned) {
    for (const [k, v] of Object.entries(assigned)) {
      if (!isMetaKey(k) && isSafeKey(k)) out[k] = v;
    }
  }
  return out;
}

/**
 * `payload._base`: for each field the client overwrote, the op_id of the value it saw (null when it
 * saw no value). Lets every replica tell a concurrent edit from a sequential one.
 */
export function baseOf(op: Op): Record<string, string | null> | undefined {
  const base = op.payload._base;
  if (base === null || typeof base !== "object" || Array.isArray(base)) return undefined;
  return base as Record<string, string | null>;
}

/** A retract that arrived before its target row: the retract row's id and stamp. */
interface PendingRetract {
  by: string;
  stamp: Stamp;
}

/**
 * What the merge reads and writes, by record key (`entity/entity_id`). `EntityStore` implements it
 * on its own maps; `StoreView` copy-on-write over its base, which it never writes.
 */
interface MergeTarget {
  readonly policies: PolicyRegistry;
  hasApplied(opId: string): boolean;
  markApplied(opId: string): void;
  editableAt(key: string): EditableState | undefined;
  setEditable(key: string, state: EditableState): void;
  rowAt(key: string): AppendRow | undefined;
  setRow(key: string, row: AppendRow): void;
  pendingRetractAt(key: string): PendingRetract | undefined;
  setPendingRetract(key: string, value: PendingRetract | undefined): void;
  hasNoteKey(noteKey: string): boolean;
  addNote(noteKey: string, note: ConflictNote): void;
}

/** One entity's records of a store in key order, as the clone-and-apply view listed them. */
interface SortedRecords {
  readonly editable: readonly EditableState[];
  readonly rows: readonly AppendRow[];
}

/** What a view reads of its base beyond the public surface (module-internal). */
interface BaseAccess {
  pendingRetractAt(key: string): PendingRetract | undefined;
  hasNoteKey(noteKey: string): boolean;
  sorted(entity: string): SortedRecords;
}

const baseAccess = new WeakMap<EntityStore, BaseAccess>();

const NO_RECORDS: SortedRecords = { editable: [], rows: [] };

function byId(a: EntityState, b: EntityState): number {
  // Within one entity the key order (`states()`) is the id order: the keys share the prefix.
  return a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0;
}

/**
 * Freezes a record and everything under it when `EntityStore.freezeStates` is on (tests), so a
 * reader that writes into what it read fails at once instead of changing a shared record.
 */
function frozen<T>(value: T): T {
  if (!EntityStore.freezeStates) return value;
  deepFreeze(value);
  return value;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  if (ArrayBuffer.isView(value)) return;
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
}

/** The read side of a store: what the app reads, from the replica or from a view. */
export interface ReadableStore {
  readonly policies: PolicyRegistry;
  readonly conflictNotes: readonly ConflictNote[];
  get(entity: string, entityId: string): EntityState | undefined;
  has(entity: string, entityId: string): boolean;
  hasApplied(opId: string): boolean;
  readonly lookup: (entity: string, entityId: string) => EntityState | undefined;
  /** Every record of one entity (editable states or rows), for predicates that need a scan. */
  readonly scan: (entity: string) => Iterable<EntityState>;
  /** Every record, sorted by key. */
  states(): EntityState[];
  /** Deep copy of all records. */
  snapshot(): EntityState[];
}

/**
 * Each entity's records, mirroring the store's maps and their order, its change count and its
 * membership count (records added or removed, not changed).
 */
interface EntityRecords {
  readonly editable: Map<string, EditableState>;
  readonly rows: Map<string, AppendRow>;
  changes: number;
  members: number;
}

export class EntityStore implements ReadableStore {
  /**
   * Tests turn it on (`apps/web/src/test-setup.ts`, `view.test.ts`): every record and conflict note
   * a store or a view holds is deep-frozen, so a caller that writes into a record it read — which
   * would now write the confirmed replica, the view sharing its records (contracts §57) — throws.
   * Off in the apps: freezing costs time on every record.
   */
  static freezeStates = false;

  readonly policies: PolicyRegistry;
  readonly editable = new Map<string, EditableState>();
  readonly rows = new Map<string, AppendRow>();
  readonly conflictNotes: ConflictNote[] = [];
  private readonly appliedOps = new Set<string>();
  /** Retracts that arrived before their target: target key -> retract row entity_id. */
  private readonly pendingRetracts = new Map<string, PendingRetract>();
  private readonly noteKeys = new Set<string>();
  /** `editable` and `rows` split by entity, so a scan reads one entity, not every record. */
  private readonly byEntity = new Map<string, EntityRecords>();
  /** An entity's records in key order for views, until the entity changes. */
  private readonly sortedCache = new Map<string, SortedRecords & { at: number }>();
  private changeCount = 0;

  private readonly target: MergeTarget;

  constructor(policies: PolicyRegistry) {
    this.policies = policies;
    this.target = {
      policies,
      hasApplied: (opId) => this.appliedOps.has(opId),
      markApplied: (opId) => {
        this.appliedOps.add(opId);
      },
      editableAt: (key) => this.editable.get(key),
      setEditable: (key, state) => this.setEditable(key, state),
      rowAt: (key) => this.rows.get(key),
      setRow: (key, row) => this.setRow(key, row),
      pendingRetractAt: (key) => this.pendingRetracts.get(key),
      setPendingRetract: (key, value) => {
        if (value) this.pendingRetracts.set(key, value);
        else this.pendingRetracts.delete(key);
      },
      hasNoteKey: (noteKey) => this.noteKeys.has(noteKey),
      addNote: (noteKey, note) => {
        this.noteKeys.add(noteKey);
        this.conflictNotes.push(frozen(note));
        // A view shows the notes too: an op that only adds one still changes the view.
        this.changeCount += 1;
      },
    };
    baseAccess.set(this, {
      pendingRetractAt: (key) => this.pendingRetracts.get(key),
      hasNoteKey: (noteKey) => this.noteKeys.has(noteKey),
      sorted: (entity) => this.sorted(entity),
    });
  }

  /**
   * Grows on every change of a record or of the conflict notes: a view built at another count is
   * out of date.
   */
  get changes(): number {
    return this.changeCount;
  }

  /**
   * Grows whenever a record of `entity` is added or removed, and only then (not when one is
   * changed): a list of the entity's ids is good until it moves. The REST API's reader
   * (`apps/server/src/sync/api-read.ts`, contracts §115.6) keeps a sorted id array per entity and
   * a PO's line index on it.
   */
  membership(entity: string): number {
    return this.byEntity.get(entity)?.members ?? 0;
  }

  get(entity: string, entityId: string): EntityState | undefined {
    const key = entityKey(entity, entityId);
    return this.editable.get(key) ?? this.rows.get(key);
  }

  has(entity: string, entityId: string): boolean {
    return this.get(entity, entityId) !== undefined;
  }

  hasApplied(opId: string): boolean {
    return this.appliedOps.has(opId);
  }

  readonly lookup = (entity: string, entityId: string): EntityState | undefined =>
    this.get(entity, entityId);

  /** Every record of one entity (editable states or rows), for predicates that need a scan. */
  readonly scan = (entity: string): Iterable<EntityState> => this.iterate(entity);

  private *iterate(entity: string): IterableIterator<EntityState> {
    const records = this.byEntity.get(entity);
    if (!records) return;
    yield* records.editable.values();
    yield* records.rows.values();
  }

  /** Every record, sorted by key so two stores can be compared with deep equality. */
  states(): EntityState[] {
    const all = [...this.editable.values(), ...this.rows.values()];
    all.sort((a, b) => {
      const ka = entityKey(a.entity, a.entity_id);
      const kb = entityKey(b.entity, b.entity_id);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return all;
  }

  /** Deep copy of all records (conflict notes and bookkeeping excluded). */
  snapshot(): EntityState[] {
    return structuredClone(this.states());
  }

  /** Replace a record wholesale (bootstrap, `resend`). */
  put(state: EntityState): void {
    const key = entityKey(state.entity, state.entity_id);
    if (state.cls === "editable") {
      this.deleteRow(key, state.entity);
      this.setEditable(key, structuredClone(state));
    } else {
      this.deleteEditable(key, state.entity);
      this.setRow(key, structuredClone(state));
    }
  }

  /** Drop a record (`forget`): the node may no longer see it. */
  remove(entity: string, entityId: string): boolean {
    const key = entityKey(entity, entityId);
    return this.deleteEditable(key, entity) || this.deleteRow(key, entity);
  }

  clone(): EntityStore {
    const copy = new EntityStore(this.policies);
    for (const s of this.states()) copy.put(s);
    for (const id of this.appliedOps) copy.appliedOps.add(id);
    for (const [k, v] of this.pendingRetracts) copy.pendingRetracts.set(k, { ...v });
    copy.conflictNotes.push(...frozen(structuredClone(this.conflictNotes)));
    for (const k of this.noteKeys) copy.noteKeys.add(k);
    return copy;
  }

  /** Applies one op. Applying the same op_id twice is a no-op. */
  apply(op: Op | AcceptedOp): ApplyOutcome {
    return applyOp(this.target, op);
  }

  private recordsOf(entity: string): EntityRecords {
    let records = this.byEntity.get(entity);
    if (!records) {
      records = { editable: new Map(), rows: new Map(), changes: 0, members: 0 };
      this.byEntity.set(entity, records);
    }
    return records;
  }

  private touched(records: EntityRecords): void {
    records.changes += 1;
    this.changeCount += 1;
  }

  private setEditable(key: string, state: EditableState): void {
    frozen(state);
    this.editable.set(key, state);
    const records = this.recordsOf(state.entity);
    if (!records.editable.has(key)) records.members += 1;
    records.editable.set(key, state);
    this.touched(records);
  }

  private setRow(key: string, row: AppendRow): void {
    frozen(row);
    this.rows.set(key, row);
    const records = this.recordsOf(row.entity);
    if (!records.rows.has(key)) records.members += 1;
    records.rows.set(key, row);
    this.touched(records);
  }

  private deleteEditable(key: string, entity: string): boolean {
    if (!this.editable.delete(key)) return false;
    const records = this.recordsOf(entity);
    records.editable.delete(key);
    records.members += 1;
    this.touched(records);
    return true;
  }

  private deleteRow(key: string, entity: string): boolean {
    if (!this.rows.delete(key)) return false;
    const records = this.recordsOf(entity);
    records.rows.delete(key);
    records.members += 1;
    this.touched(records);
    return true;
  }

  /** The entity's records in key order, cached until one of them changes. */
  private sorted(entity: string): SortedRecords {
    const records = this.byEntity.get(entity);
    if (!records) return NO_RECORDS;
    const hit = this.sortedCache.get(entity);
    if (hit && hit.at === records.changes) return hit;
    const entry = {
      at: records.changes,
      editable: [...records.editable.values()].sort(byId),
      rows: [...records.rows.values()].sort(byId),
    };
    this.sortedCache.set(entity, entry);
    return entry;
  }
}

/**
 * The optimistic view of a client (plan 5.2; contracts §57): a confirmed store (`base`) plus the
 * effects of ops applied on top, without copying the store. The ops go through the same merge
 * functions as `EntityStore.apply`; a record they change is copied into the view first
 * (copy-on-write per key), so the base is never written, and the records they leave alone are the
 * base's own (never written in place, see the header). A view reads exactly as
 * `base.clone()` + `apply(op)` for each op would: `get` of every key, `scan` of every entity in the
 * same order (the base's records in key order, then the records the ops added in the order they
 * were added), `states()`, the conflict notes. Building one costs O(ops); reading an entity costs
 * O(its records). Read-only: the ops are given at construction. A view is meant for the base as it
 * was when it was built; the client builds a new one whenever the base or its ops change.
 */
export class StoreView implements ReadableStore {
  readonly policies: PolicyRegistry;
  /** The base's notes, then the ones the view's ops added. */
  readonly conflictNotes: ConflictNote[];
  private readonly base: EntityStore;
  private readonly baseAccess: BaseAccess;
  /** Records the ops wrote (copies of the base's, or new ones), by key. */
  private readonly editable = new Map<string, EditableState>();
  private readonly rows = new Map<string, AppendRow>();
  /** Keys the ops added that the base does not hold, per entity, in the order they were added. */
  private readonly added = new Map<string, { editable: string[]; rows: string[] }>();
  /** Entities with records of the view's own: the others read as the base's, untouched. */
  private readonly touched = new Set<string>();
  private readonly appliedOps = new Set<string>();
  /** The view's own pending retracts; `null` = one of the base's that the view consumed. */
  private readonly pendingRetracts = new Map<string, PendingRetract | null>();
  private readonly noteKeys = new Set<string>();

  constructor(base: EntityStore, ops: Iterable<Op | AcceptedOp> = []) {
    const access = baseAccess.get(base);
    if (!access) throw new Error("StoreView: the base is not an EntityStore");
    this.base = base;
    this.baseAccess = access;
    this.policies = base.policies;
    this.conflictNotes = [...base.conflictNotes];
    const target: MergeTarget = {
      policies: base.policies,
      hasApplied: (opId) => this.hasApplied(opId),
      markApplied: (opId) => {
        this.appliedOps.add(opId);
      },
      editableAt: (key) => this.editable.get(key) ?? base.editable.get(key),
      setEditable: (key, state) => {
        if (!this.editable.has(key) && !base.editable.has(key)) {
          this.addedOf(state.entity).editable.push(key);
        }
        this.touched.add(state.entity);
        this.editable.set(key, frozen(state));
      },
      rowAt: (key) => this.rows.get(key) ?? base.rows.get(key),
      setRow: (key, row) => {
        if (!this.rows.has(key) && !base.rows.has(key)) this.addedOf(row.entity).rows.push(key);
        this.touched.add(row.entity);
        this.rows.set(key, frozen(row));
      },
      pendingRetractAt: (key) =>
        this.pendingRetracts.has(key)
          ? (this.pendingRetracts.get(key) ?? undefined)
          : access.pendingRetractAt(key),
      setPendingRetract: (key, value) => {
        this.pendingRetracts.set(key, value ?? null);
      },
      hasNoteKey: (noteKey) => this.noteKeys.has(noteKey) || access.hasNoteKey(noteKey),
      addNote: (noteKey, note) => {
        this.noteKeys.add(noteKey);
        this.conflictNotes.push(frozen(note));
      },
    };
    for (const op of ops) applyOp(target, op);
  }

  get(entity: string, entityId: string): EntityState | undefined {
    const key = entityKey(entity, entityId);
    return this.editable.get(key) ?? this.rows.get(key) ?? this.base.get(entity, entityId);
  }

  has(entity: string, entityId: string): boolean {
    return this.get(entity, entityId) !== undefined;
  }

  hasApplied(opId: string): boolean {
    return this.appliedOps.has(opId) || this.base.hasApplied(opId);
  }

  readonly lookup = (entity: string, entityId: string): EntityState | undefined =>
    this.get(entity, entityId);

  readonly scan = (entity: string): Iterable<EntityState> => this.iterate(entity);

  private *iterate(entity: string): IterableIterator<EntityState> {
    const sorted = this.baseAccess.sorted(entity);
    const added = this.added.get(entity);
    const own = this.touched.has(entity);
    for (const s of sorted.editable) {
      yield own ? (this.editable.get(entityKey(entity, s.entity_id)) ?? s) : s;
    }
    if (added) for (const key of added.editable) yield this.editable.get(key) as EditableState;
    for (const r of sorted.rows) {
      yield own ? (this.rows.get(entityKey(entity, r.entity_id)) ?? r) : r;
    }
    if (added) for (const key of added.rows) yield this.rows.get(key) as AppendRow;
  }

  states(): EntityState[] {
    const all: EntityState[] = [];
    for (const [key, s] of this.base.editable) all.push(this.editable.get(key) ?? s);
    for (const [key, r] of this.base.rows) all.push(this.rows.get(key) ?? r);
    for (const added of this.added.values()) {
      for (const key of added.editable) all.push(this.editable.get(key) as EditableState);
      for (const key of added.rows) all.push(this.rows.get(key) as AppendRow);
    }
    all.sort((a, b) => {
      const ka = entityKey(a.entity, a.entity_id);
      const kb = entityKey(b.entity, b.entity_id);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return all;
  }

  snapshot(): EntityState[] {
    return structuredClone(this.states());
  }

  private addedOf(entity: string): { editable: string[]; rows: string[] } {
    let added = this.added.get(entity);
    if (!added) {
      added = { editable: [], rows: [] };
      this.added.set(entity, added);
    }
    return added;
  }
}

/** Applies one op to a merge target. Applying the same op_id twice is a no-op. */
function applyOp(t: MergeTarget, op: Op | AcceptedOp): ApplyOutcome {
  if (t.hasApplied(op.op_id)) return { applied: false, reason: "duplicate" };
  const policy = t.policies.get(op.entity);
  if (!policy) return { applied: false, reason: "unknown_entity" };
  const stamp: Stamp = { hlc: op.hlc, op_id: op.op_id };

  if (policy.kind === "editable") {
    if (op.kind === "append" || op.kind === "retract") {
      return { applied: false, reason: "kind_mismatch" };
    }
    const fields =
      op.kind === "delete"
        ? {
            deleted_at: op.payload.deleted_at ?? hlcPhysical(op.hlc),
            deleted_by: op.payload.deleted_by ?? op.actor_id,
          }
        : effectiveFields(op);
    mergeEditable(t, op.entity, op.entity_id, fields, stamp, baseOf(op));
  } else {
    if (op.kind !== "append" && op.kind !== "retract") {
      return { applied: false, reason: "kind_mismatch" };
    }
    insertRow(t, op, stamp);
  }
  t.markApplied(op.op_id);
  return { applied: true };
}

/**
 * Per-field LWW. `create` and `update` are the same operation here: a field is taken when the
 * incoming stamp is greater than the stamp currently recorded for that field. This is what makes
 * the merge commutative — a create that arrives after an update does not reset the field. The
 * record is changed on a copy that replaces it (a record is never written in place).
 */
function mergeEditable(
  t: MergeTarget,
  entity: string,
  entityId: string,
  fields: Record<string, unknown>,
  stamp: Stamp,
  base: Record<string, string | null> | undefined,
): void {
  const key = entityKey(entity, entityId);
  const prev = t.editableAt(key);
  const state: EditableState = prev
    ? { ...prev, fields: { ...prev.fields }, _clocks: { ...prev._clocks } }
    : { cls: "editable", entity, entity_id: entityId, fields: {}, _clocks: {} };
  let changed = prev === undefined;
  for (const [field, value] of Object.entries(fields)) {
    // The authority rejects such payloads; a replica must still never write them.
    if (value === undefined || !isSafeKey(field)) continue;
    const existing = state._clocks[field];
    if (!existing) {
      state.fields[field] = structuredClone(value);
      state._clocks[field] = stamp;
      changed = true;
      continue;
    }
    const cmp = compareStamp(stamp, existing);
    if (cmp === 0) continue;
    const existingValue = state.fields[field];
    // A conflict is a write made without seeing the current value. With `_base` we know exactly
    // what the writer saw; without it we can only tell when the incoming write loses (a writer
    // who had seen the current value would carry a later clock).
    const concurrent = base ? base[field] !== existing.op_id : cmp < 0;
    if (
      concurrent &&
      !STAMP_FIELDS.has(field) &&
      canonicalJson(existingValue) !== canonicalJson(value)
    ) {
      noteConflict(
        t,
        state,
        field,
        cmp > 0 ? existing : stamp,
        cmp > 0 ? stamp : existing,
        cmp > 0 ? existingValue : value,
        cmp > 0 ? value : existingValue,
      );
    }
    if (cmp > 0) {
      state.fields[field] = structuredClone(value);
      state._clocks[field] = stamp;
      changed = true;
    }
  }
  if (changed) t.setEditable(key, state);
}

/** A field write that lost to (or was overtaken by) another write within 24 h (plan 5.2). */
function noteConflict(
  t: MergeTarget,
  state: EditableState,
  field: string,
  loser: Stamp,
  winner: Stamp,
  losingValue: unknown,
  winningValue: unknown,
): void {
  const tLoser = hlcPhysical(loser.hlc);
  const tWinner = hlcPhysical(winner.hlc);
  if (Math.abs(tWinner - tLoser) > CONFLICT_WINDOW_MS) return;
  const noteKey = `${state.entity}/${state.entity_id}/${field}/${loser.op_id}/${winner.op_id}`;
  if (t.hasNoteKey(noteKey)) return;
  t.addNote(noteKey, {
    entity: state.entity,
    entity_id: state.entity_id,
    field,
    losing_op_id: loser.op_id,
    winning_op_id: winner.op_id,
    losing_value: structuredClone(losingValue),
    winning_value: structuredClone(winningValue),
    at: Math.max(tLoser, tWinner),
  });
}

function insertRow(t: MergeTarget, op: Op | AcceptedOp, stamp: Stamp): void {
  const key = entityKey(op.entity, op.entity_id);
  const existing = t.rowAt(key);
  // Two different ops claiming one row id: keep the smaller stamp so every order agrees.
  if (existing && compareStamp({ hlc: existing.hlc, op_id: existing.op_id }, stamp) <= 0) return;
  const row: AppendRow = {
    cls: "row",
    entity: op.entity,
    entity_id: op.entity_id,
    op_id: op.op_id,
    hlc: op.hlc,
    actor_id: op.actor_id,
    fields: structuredClone(effectiveFields(op)),
    // A retraction targets the row id, so it survives the row being replaced.
    retracted_by: existing ? existing.retracted_by : null,
  };
  const pending = t.pendingRetractAt(key);
  if (pending) {
    row.retracted_by = pending.by;
    t.setPendingRetract(key, undefined);
  }
  t.setRow(key, row);
  if (op.kind === "retract") markRetracted(t, op, stamp);
}

function markRetracted(t: MergeTarget, op: Op | AcceptedOp, stamp: Stamp): void {
  const targetId = op.payload.retracts;
  if (typeof targetId !== "string") return;
  const targetKey = entityKey(op.entity, targetId);
  const target = t.rowAt(targetKey);
  if (!target) {
    const pending = t.pendingRetractAt(targetKey);
    if (!pending || compareStamp(stamp, pending.stamp) < 0) {
      t.setPendingRetract(targetKey, { by: op.entity_id, stamp });
    }
    return;
  }
  if (target.retracted_by === null) {
    t.setRow(targetKey, { ...target, retracted_by: op.entity_id });
    return;
  }
  // Two retracts of one row: the earlier (smaller stamp) retract wins deterministically.
  const current = t.rowAt(entityKey(op.entity, target.retracted_by));
  if (current && compareStamp(stamp, { hlc: current.hlc, op_id: current.op_id }) < 0) {
    t.setRow(targetKey, { ...target, retracted_by: op.entity_id });
  }
}
