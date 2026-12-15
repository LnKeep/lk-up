// Entity state as seen by every replica and by the authority (plan 5.2 "entity classes").

import { compareHlc } from "./hlc.ts";

/** Which op last wrote a field: HLC first, op_id as tie-break. */
export interface Stamp {
  hlc: string;
  op_id: string;
}

/** Editable entity: per-field LWW; `_clocks` holds the winning stamp for every field. */
export interface EditableState {
  cls: "editable";
  entity: string;
  entity_id: string;
  fields: Record<string, unknown>;
  _clocks: Record<string, Stamp>;
}

/** Append-only entity: one immutable row per `append`; corrections are new rows with `retracts`. */
export interface AppendRow {
  cls: "row";
  entity: string;
  entity_id: string;
  op_id: string;
  hlc: string;
  actor_id: string;
  fields: Record<string, unknown>;
  /** entity_id of the retract row that cancelled this one, or null. */
  retracted_by: string | null;
}

export type EntityState = EditableState | AppendRow;

export interface ConflictNote {
  entity: string;
  entity_id: string;
  field: string;
  losing_op_id: string;
  winning_op_id: string;
  losing_value: unknown;
  winning_value: unknown;
  /** Physical time of the later of the two writes. */
  at: number;
}

export function entityKey(entity: string, entityId: string): string {
  return `${entity}/${entityId}`;
}

export function compareStamp(a: Stamp, b: Stamp): number {
  const byHlc = compareHlc(a.hlc, b.hlc);
  if (byHlc !== 0) return byHlc;
  if (a.op_id === b.op_id) return 0;
  return a.op_id < b.op_id ? -1 : 1;
}

export function cloneState<T extends EntityState>(state: T): T {
  return structuredClone(state);
}
