import { sql } from "drizzle-orm";
import { integer, text } from "drizzle-orm/sqlite-core";

/** Which op last wrote a column: its HLC, and its id as the tie-break (plan 5.2). */
export interface FieldClock {
  hlc: string;
  op_id: string;
}

/**
 * Per-field clocks for last-writer-wins merge: `{ [column]: { hlc, op_id } }`. The same JSON as
 * `EditableState._clocks` in `@lkup/sync`, so the server can persist a state verbatim.
 */
export type FieldClocks = Record<string, FieldClock>;

/** Forward-compatible bag for fields a newer client knows and this schema version does not. */
export type Extra = Record<string, unknown>;

/** ULID primary key. */
export const id = () => text("id").primaryKey();

/**
 * Columns shared by every editable entity (class `editable`, plan 5.2):
 * timestamps, soft delete (LWW fields) and the per-field clocks that drive LWW.
 */
export const editableColumns = () => ({
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
  deleted_at: integer("deleted_at"),
  deleted_by: text("deleted_by"),
  _clocks: text("_clocks", { mode: "json" }).$type<FieldClocks>().notNull().default(sql`'{}'`),
  _extra: text("_extra", { mode: "json" }).$type<Extra>(),
});

/**
 * Columns shared by every append-only entity (class `append-only`): the row is a fact with an
 * author and a time; corrections are new rows pointing at the corrected one via `retracts`.
 */
export const appendOnlyColumns = () => ({
  by: text("by").notNull(),
  at: integer("at").notNull(),
  retracts: text("retracts"),
  _extra: text("_extra", { mode: "json" }).$type<Extra>(),
});
