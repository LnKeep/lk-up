import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const OP_KINDS = ["create", "update", "append", "retract", "delete"] as const;

/**
 * The kinds of a `change_log` line (contracts §117.1): the op kinds, with `restore` for an update
 * that took `deleted_at` back to null.
 */
export const CHANGE_KINDS = ["create", "update", "delete", "restore", "append", "retract"] as const;

/**
 * Result of applying an op, stored with it and signed into the receipt (plan 5.2). The same
 * shape as `OpResult` in `@lkup/sync`: `assigned` keys not starting with `_` are merged into the
 * entity as fields (`number`, `code`), `_`-keys are authority bookkeeping (`_counter`).
 */
export interface OpResult {
  status: "accepted" | "rejected";
  reason?: string;
  assigned?: Record<string, unknown>;
}

/**
 * The operation log (plan 5.2). Shape fixed in the phase 0 contracts; track E's op format
 * must match column for column. `(epoch_id, server_seq)` is the authority's total order.
 */
export const ops = sqliteTable(
  "ops",
  {
    op_id: text("op_id").primaryKey(),
    hlc: text("hlc").notNull(),
    node_id: text("node_id").notNull(),
    actor_id: text("actor_id").notNull(),
    entity: text("entity").notNull(),
    entity_id: text("entity_id").notNull(),
    kind: text("kind", { enum: OP_KINDS }).notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    schema_v: integer("schema_v").notNull(),
    sig: text("sig").notNull(),
    epoch_id: text("epoch_id"),
    server_seq: integer("server_seq"),
    content_hash: text("content_hash"),
    result: text("result", { mode: "json" }).$type<OpResult>(),
    received_at: integer("received_at"),
  },
  (t) => [
    uniqueIndex("ops_epoch_seq_uq").on(t.epoch_id, t.server_seq),
    index("ops_entity_idx").on(t.entity, t.entity_id),
    index("ops_hlc_idx").on(t.hlc),
  ],
);

/** Server epochs; a restore that lost the journal starts a new epoch (plan 5.2, recovery). */
export const epochs = sqliteTable("epochs", {
  id: text("id").primaryKey(),
  restored_from_epoch: text("restored_from_epoch"),
  restored_seq: integer("restored_seq"),
  created_at: integer("created_at").notNull(),
});

/** Dense numbering counters (`WO-1042`, `A-0042`); see `nextNumber()`. */
export const counters = sqliteTable("counters", {
  name: text("name").primaryKey(),
  value: integer("value").notNull(),
});

/**
 * Server-only (plan 5.2, retention): the authority's state at the moment the log was pruned. The
 * retention task deletes `ops` rows of the current epoch up to `seq` (and every row of earlier
 * epochs) and writes this row in the same transaction; at start the server loads it through
 * `Authority.loadFloor` before replaying the remaining tail. `states` is the JSON of
 * `EntityStore.states()` (every record), `counters` the numbering counters by name.
 */
export const log_floor = sqliteTable("log_floor", {
  epoch_id: text("epoch_id").primaryKey(),
  seq: integer("seq").notNull(),
  states: text("states", { mode: "json" }).$type<unknown[]>().notNull(),
  counters: text("counters", { mode: "json" }).$type<Record<string, number>>().notNull(),
  created_at: integer("created_at").notNull(),
});

/**
 * Server-only (contracts §117.1): the durable history of the records. One line per accepted op of
 * a synced entity whose effect is a change, written in the acceptance transaction of the op
 * (`persist()`), so a restore rebuilds it with the log and the retention of the op log (180 days)
 * never prunes it. `fields` is the JSON of `{ field: [before, after] }`; `root_*` name the record
 * whose history the line belongs to (`root2_*` a second one, a work order link's other end).
 * `id` is the rowid: acceptance order across epochs and the page cursor of the history route. No
 * foreign keys: a log outlives what it names.
 */
export const change_log = sqliteTable(
  "change_log",
  {
    id: integer("id").primaryKey(),
    epoch_id: text("epoch_id").notNull(),
    server_seq: integer("server_seq").notNull(),
    entity: text("entity").notNull(),
    entity_id: text("entity_id").notNull(),
    root_entity: text("root_entity").notNull(),
    root_id: text("root_id").notNull(),
    root2_entity: text("root2_entity"),
    root2_id: text("root2_id"),
    site_id: text("site_id"),
    actor_id: text("actor_id").notNull(),
    node_id: text("node_id").notNull(),
    node_kind: text("node_kind").notNull(),
    at: integer("at").notNull(),
    received_at: integer("received_at").notNull(),
    kind: text("kind", { enum: CHANGE_KINDS }).notNull(),
    fields: text("fields"),
    reason: text("reason"),
    /**
     * Contracts §119.16 (migration `00NN_automations`): the rule behind a line written by the
     * server as the system actor — its id and its name when the op was made. Null for every other
     * line and for lines written before the migration.
     */
    rule_id: text("rule_id"),
    rule_name: text("rule_name"),
    /**
     * Contracts §147.5 (migration `downtime_source`): the LineKeeper On device link behind a line
     * written by the bridge as the system actor (an op with an `_lk` marker, §146.6) and the
     * device's name when the op was made. Null for every other line and for lines written before
     * the migration.
     */
    device_link_id: text("device_link_id"),
    device_name: text("device_name"),
  },
  (t) => [
    uniqueIndex("change_log_epoch_seq_uq").on(t.epoch_id, t.server_seq),
    index("change_log_root_idx").on(t.root_entity, t.root_id, t.id),
    index("change_log_root2_idx")
      .on(t.root2_entity, t.root2_id, t.id)
      .where(sql`${t.root2_id} IS NOT NULL`),
  ],
);
