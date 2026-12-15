// The ClientDb contract, run against the Node backend (better-sqlite3) and the memory fallback.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttentionItem, EntityState, HeldOp, Op, Receipt } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aesGcmOutboxCipher, ENC_PREFIX, generateOutboxKey, isEncrypted } from "./cipher.ts";
import { MemoryClientDb } from "./memory-db.ts";
import { nodeSqlite, openNodeClientDb } from "./node.ts";
import { META_SCHEMA_KEY, SCHEMA_VERSION } from "./schema.ts";
import { SqlClientDb } from "./sql-db.ts";
import type { ClientDb, OutboxCipher } from "./types.ts";

const NODE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

function op(id: string, entity = "work_order", entityId = "E1", actor = "A1"): Op {
  return {
    op_id: id,
    hlc: `0001750000000000-0000-${NODE}`,
    node_id: NODE,
    actor_id: actor,
    entity,
    entity_id: entityId,
    kind: "create",
    payload: { title: `t-${id}` },
    schema_v: 1,
    sig: "sig",
  };
}

function receipt(id: string, status: "accepted" | "rejected" = "accepted"): Receipt {
  return {
    op_id: id,
    epoch_id: "EP1",
    server_seq: 1,
    content_hash: "h",
    result: status === "accepted" ? { status } : { status, reason: "nope" },
    sig: "rsig",
  };
}

function editable(entity: string, id: string): EntityState {
  return {
    cls: "editable",
    entity,
    entity_id: id,
    fields: { title: id },
    _clocks: { title: { hlc: `0001750000000000-0000-${NODE}`, op_id: "X" } },
  };
}

function held(id: string, entity = "work_order", entityId = "E1"): HeldOp {
  return { op: op(id, entity, entityId, "B1"), receipt: receipt(id) };
}

const backends: Array<[string, () => Promise<ClientDb>]> = [
  ["node (better-sqlite3 :memory:)", () => openNodeClientDb(":memory:")],
  ["memory fallback", async () => new MemoryClientDb("test")],
];

describe.each(backends)("ClientDb on %s", (_name, open) => {
  let db: ClientDb;
  afterEach(async () => {
    await db?.close();
  });

  it("round-trips meta, states, held ops, outbox rows and attention items", async () => {
    db = await open();
    const item: AttentionItem = {
      op: op("O3"),
      receipt: receipt("O3", "rejected"),
      reason: "nope",
      status: "open",
    };
    await db.write([
      { t: "meta", key: "epoch", value: "EP1" },
      { t: "meta", key: "cursor", value: "7" },
      { t: "state", state: editable("work_order", "E1") },
      { t: "state", state: editable("asset", "A1") },
      { t: "held", held: held("H1") },
      { t: "held", held: held("H2", "work_order", "E2") },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O2", op: op("O2"), status: "pending", receipt: null },
      },
      { t: "attention", row: { op_id: "O3", actor_id: "A1", item } },
    ]);
    expect(await db.meta("epoch")).toBe("EP1");
    expect(await db.meta("missing")).toBeNull();
    const meta = await db.allMeta();
    expect(meta.get("cursor")).toBe("7");
    expect(meta.has(META_SCHEMA_KEY)).toBe(false);
    expect((await db.states()).map((s) => s.entity_id).sort()).toEqual(["A1", "E1"]);
    expect((await db.held()).map((h) => h.op.op_id)).toEqual(["H1", "H2"]);
    expect(await db.outbox()).toEqual([
      { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      { actor_id: "A1", op_id: "O2", op: op("O2"), status: "pending", receipt: null },
    ]);
    expect(await db.attention()).toEqual([{ op_id: "O3", actor_id: "A1", item }]);
  });

  it("keeps the insertion order of an outbox row that becomes confirmed", async () => {
    db = await open();
    await db.write([
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O2", op: op("O2"), status: "pending", receipt: null },
      },
    ]);
    await db.write([
      {
        t: "outbox",
        row: {
          actor_id: "A1",
          op_id: "O1",
          op: op("O1"),
          status: "confirmed",
          receipt: receipt("O1"),
        },
      },
    ]);
    const rows = await db.outbox();
    expect(rows.map((r) => [r.op_id, r.status])).toEqual([
      ["O1", "confirmed"],
      ["O2", "pending"],
    ]);
    expect(rows[0]?.receipt).toEqual(receipt("O1"));
  });

  it("deletes, clears the replica, and drops one person's pending ops only", async () => {
    db = await open();
    await db.write([
      { t: "meta", key: "k", value: "v" },
      { t: "state", state: editable("work_order", "E1") },
      { t: "state", state: editable("work_order", "E2") },
      { t: "held", held: held("H1", "work_order", "E1") },
      { t: "held", held: held("H2", "work_order", "E2") },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      {
        t: "outbox",
        row: {
          actor_id: "A1",
          op_id: "O2",
          op: op("O2"),
          status: "confirmed",
          receipt: receipt("O2"),
        },
      },
      {
        t: "outbox",
        row: {
          actor_id: "B1",
          op_id: "O3",
          op: op("O3", "work_order", "E1", "B1"),
          status: "pending",
          receipt: null,
        },
      },
    ]);
    await db.write([
      { t: "meta", key: "k", value: null },
      { t: "state_del", entity: "work_order", entity_id: "E1" },
      { t: "held_del_entity", entity: "work_order", entity_id: "E1" },
      { t: "outbox_del_pending", actor_id: "A1" },
    ]);
    expect(await db.meta("k")).toBeNull();
    expect((await db.states()).map((s) => s.entity_id)).toEqual(["E2"]);
    expect((await db.held()).map((h) => h.op.op_id)).toEqual(["H2"]);
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O2", "O3"]);
    await db.write([
      { t: "held_del", op_id: "H2" },
      { t: "outbox_del", op_id: "O3" },
    ]);
    expect(await db.held()).toEqual([]);
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O2"]);
    await db.write([{ t: "replica_clear" }]);
    expect(await db.states()).toEqual([]);
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O2"]); // outbox survives
  });

  it("wipe empties every table and leaves only the schema version behind", async () => {
    db = await open();
    const item: AttentionItem = {
      op: op("O3"),
      receipt: receipt("O3", "rejected"),
      reason: "nope",
      status: "open",
    };
    await db.write([
      { t: "meta", key: "node_id", value: NODE },
      { t: "meta", key: "sealed:A1", value: "1" },
      { t: "state", state: editable("work_order", "E1") },
      { t: "held", held: held("H1") },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      { t: "attention", row: { op_id: "O3", actor_id: "A1", item } },
    ]);
    await db.write([{ t: "wipe" }]);
    expect(await db.allMeta()).toEqual(new Map());
    expect(await db.states()).toEqual([]);
    expect(await db.held()).toEqual([]);
    expect(await db.outbox()).toEqual([]);
    expect(await db.attention()).toEqual([]);
    if (db.backend === "node") expect(await db.meta(META_SCHEMA_KEY)).toBe(String(SCHEMA_VERSION));
    // the database still works after the wipe
    await db.write([{ t: "meta", key: "node_id", value: "NEW" }]);
    expect(await db.meta("node_id")).toBe("NEW");
  });

  it("updates an attention item in place", async () => {
    db = await open();
    const item: AttentionItem = {
      op: op("O1"),
      receipt: receipt("O1", "rejected"),
      reason: "r",
      status: "open",
    };
    await db.write([{ t: "attention", row: { op_id: "O1", actor_id: "A1", item } }]);
    await db.write([
      {
        t: "attention",
        row: {
          op_id: "O1",
          actor_id: "A1",
          item: { ...item, status: "retried", retried_as: "O9" },
        },
      },
    ]);
    const rows = await db.attention();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.item.status).toBe("retried");
    expect(rows[0]?.item.retried_as).toBe("O9");
  });
});

describe("Node backend specifics", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("persists to a file across close and reopen, and records the schema version", async () => {
    dir = mkdtempSync(join(tmpdir(), "lkup-db-client-"));
    const path = join(dir, "client.db");
    const db1 = await openNodeClientDb(path);
    expect(db1.persistent).toBe(true);
    expect(db1.backend).toBe("node");
    expect(await db1.meta(META_SCHEMA_KEY)).toBe(String(SCHEMA_VERSION));
    await db1.write([
      { t: "meta", key: "node_id", value: NODE },
      { t: "state", state: editable("asset", "A1") },
    ]);
    await db1.close();
    const db2 = await openNodeClientDb(path);
    expect(await db2.meta("node_id")).toBe(NODE);
    expect((await db2.states()).map((s) => s.entity_id)).toEqual(["A1"]);
    await db2.close();
  });

  it("applies a write atomically: a failing statement rolls the whole batch back", async () => {
    const db = await openNodeClientDb(":memory:");
    const bad = {
      actor_id: "A1",
      op_id: "O2",
      op: op("O2"),
      status: "bogus" as "pending",
      receipt: null,
    };
    await expect(
      db.write([
        { t: "meta", key: "k", value: "v" },
        { t: "outbox", row: bad },
      ]),
    ).rejects.toThrow(/CHECK/);
    expect(await db.meta("k")).toBeNull();
    expect(await db.outbox()).toEqual([]);
    await db.close();
  });

  it("the raw backend batch is a transaction too", async () => {
    const sql = nodeSqlite(":memory:");
    await sql.exec("CREATE TABLE t (k TEXT PRIMARY KEY)");
    await expect(
      sql.batch([
        { sql: "INSERT INTO t (k) VALUES (?)", params: ["a"] },
        { sql: "INSERT INTO no_such_table (k) VALUES (?)", params: ["b"] },
      ]),
    ).rejects.toThrow();
    expect(await sql.all("SELECT k FROM t")).toEqual([]);
    await sql.close();
  });

  it("the memory fallback says it is not persistent and why", async () => {
    const db = new MemoryClientDb("no_opfs");
    expect(db.persistent).toBe(false);
    expect(db.backend).toBe("memory");
    expect(db.fallbackReason).toBe("no_opfs");
  });
});

describe("Outbox encryption at rest (§12)", () => {
  /** A cipher over one key per actor, created on demand — what the apps' key stores do. */
  function keyed(): { cipher: OutboxCipher; keys: Map<string, CryptoKey> } {
    const keys = new Map<string, CryptoKey>();
    const cipher = aesGcmOutboxCipher(async (actorId) => {
      let key = keys.get(actorId);
      if (!key) {
        key = await generateOutboxKey();
        keys.set(actorId, key);
      }
      return key;
    });
    return { cipher, keys };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("round-trips through the cipher and never stores the payload text", async () => {
    const { cipher } = keyed();
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher, persistent: false });
    const item: AttentionItem = {
      op: op("O3"),
      receipt: receipt("O3", "rejected"),
      reason: "secret reason",
      status: "open",
    };
    await db.write([
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      {
        t: "outbox",
        row: {
          actor_id: "A1",
          op_id: "O2",
          op: op("O2"),
          status: "confirmed",
          receipt: receipt("O2"),
        },
      },
      { t: "attention", row: { op_id: "O3", actor_id: "A1", item } },
    ]);
    expect(await db.outbox()).toEqual([
      { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      { actor_id: "A1", op_id: "O2", op: op("O2"), status: "confirmed", receipt: receipt("O2") },
    ]);
    expect(await db.attention()).toEqual([{ op_id: "O3", actor_id: "A1", item }]);
    expect(db.unreadable).toBe(0);
    // the raw columns carry the envelope only
    const raw = await sql.all<{ op: string; receipt: string | null }>(
      "SELECT op, receipt FROM outbox ORDER BY rowid",
    );
    for (const r of raw) {
      expect(r.op.startsWith(ENC_PREFIX)).toBe(true);
      expect(r.op).not.toContain("t-O");
      expect(r.op).not.toContain("work_order");
      if (r.receipt !== null) {
        expect(isEncrypted(r.receipt)).toBe(true);
        expect(r.receipt).not.toContain("EP1");
      }
    }
    const rawItem = await sql.all<{ item: string; actor_id: string }>(
      "SELECT item, actor_id FROM attention",
    );
    expect(rawItem[0]?.item.startsWith(ENC_PREFIX)).toBe(true);
    expect(rawItem[0]?.item).not.toContain("secret reason");
    expect(rawItem[0]?.actor_id).toBe("A1"); // the index columns stay plain
    // a fresh IV per value: the same op stored twice never yields the same ciphertext
    const first = raw[0]?.op;
    await db.write([
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
    ]);
    const again = await sql.all<{ op: string }>("SELECT op FROM outbox WHERE op_id = 'O1'");
    expect(again[0]?.op).not.toBe(first);
    await db.close();
  });

  it("a tampered value or a missing key makes the row unreadable: counted, skipped, kept", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const a = keyed();
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher: a.cipher, persistent: false });
    const item: AttentionItem = {
      op: op("O3", "work_order", "E1", "B1"),
      receipt: receipt("O3", "rejected"),
      reason: "r",
      status: "open",
    };
    await db.write([
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
      {
        t: "outbox",
        row: {
          actor_id: "B1",
          op_id: "O2",
          op: op("O2", "work_order", "E1", "B1"),
          status: "pending",
          receipt: null,
        },
      },
      { t: "attention", row: { op_id: "O3", actor_id: "B1", item } },
    ]);
    // the same file opened with a cipher that knows A1's key but not B1's
    const b = keyed();
    b.keys.set("A1", a.keys.get("A1") as CryptoKey);
    const db2 = await SqlClientDb.open(sql, "node", { cipher: b.cipher, persistent: false });
    expect((await db2.outbox()).map((r) => r.op_id)).toEqual(["O1"]);
    expect(await db2.attention()).toEqual([]);
    expect(db2.unreadable).toBe(2);
    expect(warn).toHaveBeenCalledTimes(2);
    // nothing was deleted: the owner's key still opens the rows
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O1", "O2"]);
    expect(db.unreadable).toBe(0);
    // a flipped ciphertext byte fails authentication
    const raw = await sql.all<{ op: string }>("SELECT op FROM outbox WHERE op_id = 'O1'");
    const stored = raw[0]?.op ?? "";
    const parts = stored.split(":");
    const ct = parts[3] ?? "";
    const flipped = `${ct.slice(0, 2)}${ct[2] === "A" ? "B" : "A"}${ct.slice(3)}`;
    await sql.run("UPDATE outbox SET op = ? WHERE op_id = 'O1'", [
      `${parts.slice(0, 3).join(":")}:${flipped}`,
    ]);
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O2"]);
    expect(db.unreadable).toBe(1);
    // the AAD binds a value to its actor: moving a row to another person fails as well
    await sql.run("UPDATE outbox SET actor_id = 'A1' WHERE op_id = 'O2'");
    expect(await db.outbox()).toEqual([]);
    expect(db.unreadable).toBe(2);
    // an encrypted value without any cipher is unreadable too, and a plain one stays readable
    const plain = await SqlClientDb.open(sql, "node", { persistent: false });
    await sql.run(
      "INSERT INTO outbox (op_id, actor_id, op, status, receipt) VALUES (?, ?, ?, ?, NULL)",
      ["O9", "A1", JSON.stringify(op("O9")), "pending"],
    );
    expect((await plain.outbox()).map((r) => r.op_id)).toEqual(["O9"]);
    expect(plain.unreadable).toBe(2);
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O9"]); // plain rows stay readable with a cipher
    await sql.close();
  });

  it("a confirmed op under a lost key is skipped but not counted: the server has it (30.09)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const a = keyed();
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher: a.cipher, persistent: false });
    await db.write([
      {
        t: "outbox",
        row: {
          actor_id: "A1",
          op_id: "O1",
          op: op("O1"),
          status: "confirmed",
          receipt: receipt("O1"),
        },
      },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O2", op: op("O2"), status: "pending", receipt: null },
      },
    ]);
    // the key of A1 is gone (a new one took its place)
    const lost = await SqlClientDb.open(sql, "node", { cipher: keyed().cipher, persistent: false });
    expect(await lost.outbox()).toEqual([]);
    expect(lost.unreadable).toBe(1); // the pending one only
    expect((await sql.all("SELECT op_id FROM outbox")).length).toBe(2); // nothing deleted
    await sql.close();
  });

  it("hasSealedRows: any sealed outbox, attention or blob row of that person", async () => {
    const { cipher } = keyed();
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher, persistent: false });
    expect(await db.hasSealedRows("A1")).toBe(false);
    await db.write([
      {
        t: "attention",
        row: {
          op_id: "O3",
          actor_id: "A1",
          item: { op: op("O3"), receipt: receipt("O3", "rejected"), reason: "r", status: "open" },
        },
      },
    ]);
    expect(await db.hasSealedRows("A1")).toBe(true);
    expect(await db.hasSealedRows("B1")).toBe(false);
    await db.write([
      {
        t: "blob",
        row: {
          actor_id: "B1",
          sha: "s1",
          mime: "image/jpeg",
          size: 3,
          bytes: new Uint8Array([1, 2, 3]),
          created_at: 1,
          attempts: 0,
          last_error: null,
        },
      },
    ]);
    expect(await db.hasSealedRows("B1")).toBe(true);
    // a plain row (written before the cipher existed) is not sealed: a new key orphans nothing
    await sql.run(
      "INSERT INTO outbox (op_id, actor_id, op, status, receipt) VALUES (?, ?, ?, ?, NULL)",
      ["O9", "C1", JSON.stringify(op("O9")), "pending"],
    );
    expect(await db.hasSealedRows("C1")).toBe(false);
    expect(await new MemoryClientDb("no_opfs").hasSealedRows("A1")).toBe(false);
    await sql.close();
  });

  it("the cipher itself: prefix, distinct IVs, tamper detection, actor binding", async () => {
    const { cipher } = keyed();
    const stored = await cipher.encrypt("A1", '{"title":"pump"}');
    expect(stored).toMatch(/^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(stored).not.toContain("pump");
    expect(await cipher.decrypt("A1", stored)).toBe('{"title":"pump"}');
    expect(await cipher.encrypt("A1", '{"title":"pump"}')).not.toBe(stored);
    await expect(cipher.decrypt("B1", stored)).rejects.toThrow("decryption failed");
    await expect(cipher.decrypt("A1", "plain")).rejects.toThrow("not encrypted");
    await expect(cipher.decrypt("A1", "enc:v1:xx")).rejects.toThrow("malformed");
    await expect(cipher.decrypt("A1", `${stored}:extra`)).rejects.toThrow("malformed");
  });

  it("the memory fallback ignores the cipher", async () => {
    const db = new MemoryClientDb();
    expect(db.unreadable).toBe(0);
    await db.write([
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op: op("O1"), status: "pending", receipt: null },
      },
    ]);
    expect((await db.outbox())[0]?.op).toEqual(op("O1"));
  });
});
