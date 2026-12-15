// The SQLite side of a commit (plan 5.2): the `ops` row, the entity projection and the counters,
// written inside the transaction the runtime opens around `Authority.commit`. Also the reader that
// rebuilds memory at start: every op in `(epoch chain order, server_seq)` order.

import {
  columnsOf,
  type EntityName,
  isEntityName,
  type SqliteDriver,
  type SqlValue,
} from "@lkup/schema";
import type { AcceptedOp, EntityState, LogEntry, LogFloor, OpResult } from "@lkup/sync";

const OP_COLUMNS = [
  "op_id",
  "hlc",
  "node_id",
  "actor_id",
  "entity",
  "entity_id",
  "kind",
  "payload",
  "schema_v",
  "sig",
  "epoch_id",
  "server_seq",
  "content_hash",
  "result",
  "received_at",
] as const;

const INSERT_OP = `INSERT INTO ops (${OP_COLUMNS.join(", ")}) VALUES (${OP_COLUMNS.map((c) => `$${c}`).join(", ")})`;

interface OpRow {
  op_id: string;
  hlc: string;
  node_id: string;
  actor_id: string;
  entity: string;
  entity_id: string;
  kind: AcceptedOp["kind"];
  payload: string;
  schema_v: number;
  sig: string;
  epoch_id: string;
  server_seq: number;
  content_hash: string;
  result: string;
}

export class Projection {
  private readonly db: SqliteDriver;
  private readonly upserts = new Map<string, string>();

  constructor(db: SqliteDriver) {
    this.db = db;
  }

  /** The log row. Runs inside the commit transaction. */
  insertOp(entry: LogEntry, receivedAt: number): void {
    const { op } = entry;
    this.db.run(INSERT_OP, {
      op_id: op.op_id,
      hlc: op.hlc,
      node_id: op.node_id,
      actor_id: op.actor_id,
      entity: op.entity,
      entity_id: op.entity_id,
      kind: op.kind,
      payload: JSON.stringify(op.payload),
      schema_v: op.schema_v,
      sig: op.sig,
      epoch_id: op.epoch_id,
      server_seq: op.server_seq,
      content_hash: op.content_hash,
      result: JSON.stringify(op.result),
      received_at: receivedAt,
    });
  }

  /**
   * Writes the current in-memory state of one record to its entity table. Editable records carry
   * every field ever written plus `_clocks`; append rows are inserted once. Columns the state does
   * not mention keep their defaults, so a `create` with optional fields omitted works with FKs and
   * NOT NULL constraints exactly as the table defines them.
   */
  upsertState(state: EntityState): void {
    if (!isEntityName(state.entity)) throw new Error(`no table for entity ${state.entity}`);
    const columns = columnsOf(state.entity);
    const values: Record<string, SqlValue> = { id: state.entity_id };
    const present: string[] = ["id"];
    for (const column of columns) {
      if (column.name === "id") continue;
      if (column.name === "_clocks") {
        if (state.cls === "editable") {
          values._clocks = JSON.stringify(state._clocks);
          present.push("_clocks");
        }
        continue;
      }
      if (!(column.name in state.fields)) continue;
      const raw = state.fields[column.name];
      if (raw === undefined) continue;
      values[column.name] = toSqlValue(raw, column.json);
      present.push(column.name);
    }
    this.db.run(this.upsertSql(state.entity, present), values);
  }

  private upsertSql(entity: EntityName, present: readonly string[]): string {
    const key = `${entity}|${present.join(",")}`;
    let sql = this.upserts.get(key);
    if (!sql) {
      const cols = present.map((c) => `"${c}"`).join(", ");
      const params = present.map((c) => `$${c}`).join(", ");
      const updates = present
        .filter((c) => c !== "id")
        .map((c) => `"${c}" = excluded."${c}"`)
        .join(", ");
      sql = `INSERT INTO "${entity}" (${cols}) VALUES (${params})`;
      sql +=
        updates.length > 0
          ? ` ON CONFLICT(id) DO UPDATE SET ${updates}`
          : " ON CONFLICT(id) DO NOTHING";
      this.upserts.set(key, sql);
    }
    return sql;
  }

  /** Keeps `counters` at the highest value handed out (dense numbering, plan 5.2). */
  bumpCounter(result: OpResult): void {
    const c = result.assigned?._counter;
    if (!c || typeof c !== "object" || !("name" in c) || !("value" in c)) return;
    const { name, value } = c as { name: unknown; value: unknown };
    if (typeof name !== "string" || typeof value !== "number") return;
    this.db.run(
      "INSERT INTO counters (name, value) VALUES ($name, $value) ON CONFLICT(name) DO UPDATE SET value = max(counters.value, excluded.value)",
      { name, value },
    );
  }

  /** Every committed op, oldest epoch first, then by sequence: the input of `Authority.loadLog`. */
  loadOps(): AcceptedOp[] {
    const rows = this.db.all<OpRow>(
      `SELECT ${OP_COLUMNS.filter((c) => c !== "received_at")
        .map((c) => `ops.${c}`)
        .join(", ")}
       FROM ops JOIN epochs ON epochs.id = ops.epoch_id
       WHERE ops.server_seq IS NOT NULL
       ORDER BY epochs.created_at, epochs.id, ops.server_seq`,
    );
    return rows.map((r) => ({
      op_id: r.op_id,
      hlc: r.hlc,
      node_id: r.node_id,
      actor_id: r.actor_id,
      entity: r.entity,
      entity_id: r.entity_id,
      kind: r.kind,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
      schema_v: r.schema_v,
      sig: r.sig,
      epoch_id: r.epoch_id,
      server_seq: r.server_seq,
      content_hash: r.content_hash,
      result: JSON.parse(r.result) as OpResult,
    }));
  }

  /** Highest `server_seq` of an epoch: its log rows or its retention floor, whichever is higher. */
  seqHighOf(epochId: string): number {
    const row = this.db.get<{ n: number | null }>(
      "SELECT max(server_seq) AS n FROM ops WHERE epoch_id = $epoch",
      { epoch: epochId },
    );
    const floor = this.hasLogFloor()
      ? this.db.get<{ seq: number }>("SELECT seq FROM log_floor WHERE epoch_id = $epoch", {
          epoch: epochId,
        })
      : undefined;
    return Math.max(row?.n ?? 0, floor?.seq ?? 0);
  }

  /** The retention floors on file by epoch (at most one exists, see `Retention`). */
  loadFloors(): Map<string, LogFloor> {
    if (!this.hasLogFloor()) return new Map();
    const rows = this.db.all<{ epoch_id: string; seq: number; states: string; counters: string }>(
      "SELECT epoch_id, seq, states, counters FROM log_floor",
    );
    return new Map(
      rows.map((r) => [
        r.epoch_id,
        {
          seq: r.seq,
          states: JSON.parse(r.states) as EntityState[],
          counters: JSON.parse(r.counters) as Record<string, number>,
        },
      ]),
    );
  }

  /** A snapshot taken before migration 0003 has no `log_floor` table; read it as "no floor". */
  private hasLogFloor(): boolean {
    return (
      this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'log_floor'") !==
      undefined
    );
  }
}

function toSqlValue(value: unknown, json: boolean): SqlValue {
  if (value === null) return null;
  if (json) return JSON.stringify(value);
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
      return value;
    default:
      return value instanceof Uint8Array ? value : JSON.stringify(value);
  }
}
