// The records a report reads (contracts §91.3): the shape of a replica's states, structurally — the
// web's `EditableState` / `AppendRow` of @lkup/sync and the server's projection both fit it, so
// the report's data side (`report-data/*`) runs on the device and on the server alike without
// this package depending on @lkup/sync.

/** An editable record: its id and its fields (soft-deleted ones carry `deleted_at`). */
export interface EditableLike {
  cls: "editable";
  entity?: string;
  entity_id: string;
  fields: Record<string, unknown>;
  /** The replica's field clocks; not read here. */
  _clocks?: unknown;
}

/** An append-only row: its id, its fields and the retract row that cancelled it, if any. */
export interface RowLike {
  cls: "row";
  entity?: string;
  entity_id: string;
  fields: Record<string, unknown>;
  retracted_by: string | null;
  /** The op that appended it and who wrote it; not read here. */
  op_id?: string;
  hlc?: string;
  actor_id?: string;
}

export type StateLike = EditableLike | RowLike;

/** Reads the states of one entity (every state, soft-deleted ones included) and one state. */
export interface StateSource {
  scan(entity: string): Iterable<StateLike>;
  get(entity: string, id: string): StateLike | undefined;
}

/** A string field of a state, or null when missing / not a string. */
export function fieldString(state: StateLike | undefined, key: string): string | null {
  const value = state?.fields[key];
  return typeof value === "string" ? value : null;
}

/** Editable states that are not soft-deleted. */
export function liveEditable(states: Iterable<StateLike>): EditableLike[] {
  const out: EditableLike[] = [];
  for (const state of states) {
    if (state.cls === "editable" && !state.fields.deleted_at) out.push(state);
  }
  return out;
}
