import { describe, expect, it } from "vitest";
import { ulid } from "../src/ids.ts";
import { SCHEMA_VERSION } from "../src/version.ts";
import { openDb } from "./helpers.ts";

const insertOp =
  "INSERT INTO ops (op_id, hlc, node_id, actor_id, entity, entity_id, kind, payload, schema_v, sig, epoch_id, server_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

function op(epoch: string | null, seq: number | null) {
  return [
    ulid(),
    "0000000001-0000-node",
    ulid(),
    ulid(),
    "asset",
    ulid(),
    "create",
    "{}",
    SCHEMA_VERSION,
    "sig",
    epoch,
    seq,
  ];
}

describe("ops table", () => {
  it("enforces unique (epoch_id, server_seq)", () => {
    const db = openDb();
    const epoch = ulid();
    db.run("INSERT INTO epochs (id, created_at) VALUES (?, ?)", [epoch, Date.now()]);
    db.run(insertOp, op(epoch, 1));
    db.run(insertOp, op(epoch, 2));
    expect(() => db.run(insertOp, op(epoch, 1))).toThrow(/UNIQUE/);
    // Another epoch may reuse the sequence number.
    db.run(insertOp, op(ulid(), 1));
    expect(db.get<{ n: number }>("SELECT COUNT(*) n FROM ops")?.n).toBe(3);
    db.close();
  });

  it("allows many unnumbered ops (epoch_id / server_seq NULL until accepted)", () => {
    const db = openDb();
    db.run(insertOp, op(null, null));
    db.run(insertOp, op(null, null));
    expect(db.get<{ n: number }>("SELECT COUNT(*) n FROM ops WHERE server_seq IS NULL")?.n).toBe(2);
    db.close();
  });

  it("op_id is the primary key: redelivery of the same op is rejected", () => {
    const db = openDb();
    const params = op(null, null);
    db.run(insertOp, params);
    expect(() => db.run(insertOp, params)).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});
