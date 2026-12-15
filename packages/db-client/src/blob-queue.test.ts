// The blob queue of the client database (contracts §23): `pending_blob` on both backends, the
// sealing with the person's queue key (§12), the upgrade of an existing install, and the
// persistent node's side — the op and its bytes in one transaction, per-person isolation, sign-out
// "keep" / "discard" and forget device.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Op, schemaRegistry, sha256Hex, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aesGcmOutboxCipher, bytesToB64, ENC_PREFIX, generateOutboxKey } from "./cipher.ts";
import { MemoryClientDb } from "./memory-db.ts";
import { nodeSqlite, openNodeClientDb } from "./node.ts";
import { PersistentClientNode } from "./persistent-node.ts";
import { META_SCHEMA_KEY, MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";
import { SqlClientDb } from "./sql-db.ts";
import type { ClientDb, ClientDbWrite, OutboxCipher, PendingBlobRow } from "./types.ts";

const { actor, createStand, createTestNode, enrol, SITE_1 } = testkit;

function bytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed * 7) & 0xff;
  return out;
}

/** Byte equality without vitest's element-by-element deep compare (slow for photo sizes). */
function expectBytes(actual: Uint8Array | null, expected: Uint8Array): void {
  expect(actual).not.toBeNull();
  expect(Buffer.from(actual as Uint8Array).equals(Buffer.from(expected))).toBe(true);
}

function blob(actorId: string, sha: string, data: Uint8Array, created = 1): PendingBlobRow {
  return {
    actor_id: actorId,
    sha,
    mime: "image/jpeg",
    size: data.byteLength,
    bytes: data,
    created_at: created,
    attempts: 0,
    last_error: null,
  };
}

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

const backends: Array<[string, () => Promise<ClientDb>]> = [
  ["node (better-sqlite3 :memory:)", () => openNodeClientDb(":memory:")],
  ["memory fallback", async () => new MemoryClientDb("test")],
];

describe.each(backends)("pending_blob on %s", (_name, open) => {
  let db: ClientDb;
  afterEach(async () => {
    await db?.close();
  });

  it("round-trips the bytes; the list carries everything but the bytes, oldest first", async () => {
    db = await open();
    const a = bytes(70_000, 1);
    const b = bytes(3, 2);
    await db.write([
      { t: "blob", row: blob("A1", "sha-a", a, 10) },
      { t: "blob", row: blob("B1", "sha-b", b, 20) },
    ]);
    expect(await db.pendingBlobs()).toEqual([
      {
        actor_id: "A1",
        sha: "sha-a",
        mime: "image/jpeg",
        size: 70_000,
        created_at: 10,
        attempts: 0,
        last_error: null,
      },
      {
        actor_id: "B1",
        sha: "sha-b",
        mime: "image/jpeg",
        size: 3,
        created_at: 20,
        attempts: 0,
        last_error: null,
      },
    ]);
    expectBytes(await db.pendingBlobBytes("A1", "sha-a"), a);
    expectBytes(await db.pendingBlobBytes("B1", "sha-b"), b);
    // the rows are per person: A1 has no row for B1's hash
    expect(await db.pendingBlobBytes("A1", "sha-b")).toBeNull();
    expect(await db.pendingBlobBytes("A1", "missing")).toBeNull();
  });

  it("a second attach of the same bytes keeps the first row; attempts count; rows go", async () => {
    db = await open();
    await db.write([{ t: "blob", row: blob("A1", "s1", bytes(5), 1) }]);
    await db.write([
      { t: "blob", row: { ...blob("A1", "s1", bytes(5), 99), attempts: 7 } },
      { t: "blob", row: blob("A1", "s2", bytes(6), 2) },
      { t: "blob", row: blob("B1", "s1", bytes(5), 3) },
    ]);
    expect((await db.pendingBlobs()).map((b) => [b.actor_id, b.sha, b.created_at])).toEqual([
      ["A1", "s1", 1],
      ["A1", "s2", 2],
      ["B1", "s1", 3],
    ]);
    await db.write([
      { t: "blob_attempt", actor_id: "A1", sha: "s1", attempts: 1, last_error: "http_503" },
    ]);
    expect((await db.pendingBlobs())[0]).toMatchObject({ attempts: 1, last_error: "http_503" });
    await db.write([{ t: "blob_del", actor_id: "A1", sha: "s1" }]);
    expect((await db.pendingBlobs()).map((b) => `${b.actor_id}/${b.sha}`)).toEqual([
      "A1/s2",
      "B1/s1",
    ]);
    await db.write([{ t: "blob_del_actor", actor_id: "A1" }]);
    expect((await db.pendingBlobs()).map((b) => `${b.actor_id}/${b.sha}`)).toEqual(["B1/s1"]);
  });

  it("wipe removes every queued blob", async () => {
    db = await open();
    await db.write([
      { t: "blob", row: blob("A1", "s1", bytes(5)) },
      { t: "blob", row: blob("B1", "s2", bytes(5)) },
    ]);
    await db.write([{ t: "wipe" }]);
    expect(await db.pendingBlobs()).toEqual([]);
    expect(await db.pendingBlobBytes("A1", "s1")).toBeNull();
  });
});

describe("pending_blob on SQLite", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    vi.restoreAllMocks();
  });

  it("upgrades a version-1 install: the table appears, the queue already there stays", async () => {
    dir = mkdtempSync(join(tmpdir(), "lkup-blob-queue-"));
    const path = join(dir, "client.db");
    // what a phase-1 app left on the device: schema 1, one pending op
    const old = nodeSqlite(path);
    await old.exec(MIGRATIONS[0] as string);
    await old.run("INSERT INTO meta (key, value) VALUES (?, ?)", [META_SCHEMA_KEY, "1"]);
    await old.run(
      "INSERT INTO outbox (op_id, actor_id, op, status, receipt) VALUES (?, ?, ?, 'pending', NULL)",
      ["O1", "A1", JSON.stringify({ op_id: "O1" })],
    );
    await old.close();

    const db = await openNodeClientDb(path);
    expect(SCHEMA_VERSION).toBe(2);
    expect(await db.meta(META_SCHEMA_KEY)).toBe("2");
    expect((await db.outbox()).map((r) => r.op_id)).toEqual(["O1"]);
    expect(await db.pendingBlobs()).toEqual([]);
    await db.write([{ t: "blob", row: blob("A1", "s1", bytes(9)) }]);
    await db.close();
    const again = await openNodeClientDb(path);
    expectBytes(await again.pendingBlobBytes("A1", "s1"), bytes(9));
    await again.close();
  });

  it("the bytes and the op are written in one transaction: a failing row rolls both back", async () => {
    const db = await openNodeClientDb(":memory:");
    const op = { op_id: "O1" } as unknown as Op;
    const writes: ClientDbWrite[] = [
      { t: "blob", row: blob("A1", "s1", bytes(9)) },
      {
        t: "outbox",
        row: { actor_id: "A1", op_id: "O1", op, status: "bogus" as "pending", receipt: null },
      },
    ];
    await expect(db.write(writes)).rejects.toThrow(/CHECK/);
    expect(await db.pendingBlobs()).toEqual([]);
    expect(await db.outbox()).toEqual([]);
    await db.close();
  });

  it("without a cipher the bytes are stored as base64", async () => {
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { persistent: false });
    await db.write([{ t: "blob", row: blob("A1", "s1", bytes(40)) }]);
    const raw = await sql.all<{ bytes: string }>("SELECT bytes FROM pending_blob");
    expect(raw[0]?.bytes).toBe(bytesToB64(bytes(40)));
    expectBytes(await db.pendingBlobBytes("A1", "s1"), bytes(40));
    await sql.close();
  });

  it("seals the bytes with the person's queue key; another key cannot open them", async () => {
    const a = keyed();
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher: a.cipher, persistent: false });
    const photo = bytes(100_000, 3);
    await db.write([
      { t: "blob", row: blob("A1", "s1", photo) },
      { t: "blob", row: blob("B1", "s2", bytes(10, 4)) },
    ]);
    const raw = await sql.all<{ actor_id: string; sha: string; bytes: string; size: number }>(
      "SELECT actor_id, sha, bytes, size FROM pending_blob ORDER BY rowid",
    );
    expect(raw.map((r) => [r.actor_id, r.sha, r.size])).toEqual([
      ["A1", "s1", 100_000],
      ["B1", "s2", 10],
    ]); // the index columns stay plain
    for (const r of raw) expect(r.bytes.startsWith(ENC_PREFIX)).toBe(true);
    // the stored value is the envelope, not the bytes in any readable form
    expect(raw[0]?.bytes).not.toContain(bytesToB64(photo).slice(8, 64));
    // a fresh IV per value: the same bytes under the same key never give the same ciphertext
    await db.write([{ t: "blob", row: blob("A1", "s3", photo) }]);
    const s3 = await sql.all<{ bytes: string }>("SELECT bytes FROM pending_blob WHERE sha = 's3'");
    expect(s3[0]?.bytes).not.toBe(raw[0]?.bytes);
    expectBytes(await db.pendingBlobBytes("A1", "s1"), photo);

    // the same file on a device that has A1's key but not B1's: A1's bytes open, B1's throw and stay
    const b = keyed();
    b.keys.set("A1", a.keys.get("A1") as CryptoKey);
    const other = await SqlClientDb.open(sql, "node", { cipher: b.cipher, persistent: false });
    expectBytes(await other.pendingBlobBytes("A1", "s1"), photo);
    await expect(other.pendingBlobBytes("B1", "s2")).rejects.toThrow("decryption failed");
    expect((await other.pendingBlobs()).map((r) => r.sha)).toEqual(["s1", "s2", "s3"]);
    // the AAD binds the bytes to the person: a row moved to another actor does not open
    await sql.run("UPDATE pending_blob SET actor_id = 'A1' WHERE sha = 's2'");
    await expect(db.pendingBlobBytes("A1", "s2")).rejects.toThrow("decryption failed");
    // no cipher at all: an encrypted value cannot be read
    const plain = await SqlClientDb.open(sql, "node", { persistent: false });
    await expect(plain.pendingBlobBytes("A1", "s1")).rejects.toThrow(/without a cipher/);
    await sql.close();
  });

  it("a cipher without the byte methods seals the base64 text instead", async () => {
    const { cipher } = keyed();
    const textOnly: OutboxCipher = { encrypt: cipher.encrypt, decrypt: cipher.decrypt };
    const sql = nodeSqlite(":memory:");
    const db = await SqlClientDb.open(sql, "node", { cipher: textOnly, persistent: false });
    await db.write([{ t: "blob", row: blob("A1", "s1", bytes(33)) }]);
    const raw = await sql.all<{ bytes: string }>("SELECT bytes FROM pending_blob");
    expect(raw[0]?.bytes.startsWith(ENC_PREFIX)).toBe(true);
    expectBytes(await db.pendingBlobBytes("A1", "s1"), bytes(33));
    await sql.close();
  });
});

describe.each(backends)("PersistentClientNode blob queue on %s", (_name, openDb) => {
  async function rig(seed: number) {
    const stand = await createStand({ seed });
    const db = await openDb();
    const manager = actor(`m${seed}`, "manager", [SITE_1]);
    const technician = actor(`t${seed}`, "technician", [SITE_1]);
    const open = () =>
      PersistentClientNode.open({ db, policies: schemaRegistry(), clock: stand.clock });
    const node = await open();
    for (const who of [manager, technician]) {
      await enrol(stand, {
        ...(await createTestNode({ seed: seed + 500, actor: who, clock: stand.clock })),
        node_id: node.node_id,
        keys: node.keys,
      });
    }
    return { stand, db, node, open, manager, technician };
  }

  async function attach(node: PersistentClientNode, data: Uint8Array) {
    const sha = await sha256Hex(data);
    const op = await node.localWrite(
      {
        entity: "attachment_link",
        kind: "append",
        payload: { blob_sha: sha, entity: "work_order", entity_id: "WO1", kind: "photo" },
      },
      { blob: { sha, mime: "image/jpeg", bytes: data } },
    );
    return { sha, op };
  }

  it("the op and its bytes go to the database in one write", async () => {
    const r = await rig(31);
    await r.node.signIn(r.manager.actor_id);
    const spy = vi.spyOn(r.db, "write");
    const { sha, op } = await attach(r.node, bytes(1000));
    expect(spy).toHaveBeenCalledTimes(1);
    const kinds = (spy.mock.calls[0]?.[0] ?? []).map((w) => w.t);
    expect(kinds).toContain("outbox");
    expect(kinds).toContain("blob");
    expect((await r.db.outbox()).map((o) => o.op_id)).toEqual([op.op_id]);
    expect(r.node.pendingBlobs()).toEqual([
      {
        actor_id: r.manager.actor_id,
        sha,
        mime: "image/jpeg",
        size: 1000,
        created_at: r.stand.clock.now(),
        attempts: 0,
        last_error: null,
      },
    ]);
    expect(r.node.pendingBlob(sha)?.size).toBe(1000);
    expect(r.node.pendingBlobCount()).toBe(1);
    expectBytes(await r.node.pendingBlobBytes(r.manager.actor_id, sha), bytes(1000));
    // the same photo attached twice: two link ops, one queued copy of the bytes
    await attach(r.node, bytes(1000));
    expect(r.node.pendingBlobCount()).toBe(1);
    expect(r.node.pendingOps()).toHaveLength(2);
    spy.mockRestore();
  });

  it("a batch and its bytes go to the database in one write (contracts §53: the photo and its answer)", async () => {
    const r = await rig(33);
    await r.node.signIn(r.manager.actor_id);
    const spy = vi.spyOn(r.db, "write");
    const data = bytes(1200, 3);
    const sha = await sha256Hex(data);
    const link = {
      entity: "attachment_link",
      kind: "append" as const,
      payload: { blob_sha: sha, entity: "work_order", entity_id: "WO1", kind: "photo" },
    };
    const answer = {
      entity: "checklist_result",
      kind: "append" as const,
      payload: { work_order_id: "WO1", item_id: "sig", blob_sha: sha, text: "Tom" },
    };
    const ops = await r.node.localWriteMany([link, answer], {
      blobs: [
        { sha, mime: "image/png", bytes: data },
        { sha, mime: "image/png", bytes: data },
      ],
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const kinds = (spy.mock.calls[0]?.[0] ?? []).map((w) => w.t);
    expect(kinds.filter((k) => k === "outbox")).toHaveLength(2);
    expect(kinds.filter((k) => k === "blob")).toHaveLength(1); // the same bytes once
    expect(r.node.pendingOps().map((o) => o.op_id)).toEqual(ops.map((o) => o.op_id));
    expect(r.node.pendingBlob(sha)).toMatchObject({ size: 1200, mime: "image/png" });
    expectBytes(await r.node.pendingBlobBytes(r.manager.actor_id, sha), data);
    // bytes already queued are not queued again; a batch without blobs writes none
    await r.node.localWriteMany([link], { blobs: [{ sha, mime: "image/png", bytes: data }] });
    const again = (spy.mock.calls[1]?.[0] ?? []).map((w) => w.t);
    expect(again).not.toContain("blob");
    expect(r.node.pendingBlobCount()).toBe(1);
    spy.mockRestore();
  });

  it("failed attempts are counted, an upload removes the row, a restart reloads the rest", async () => {
    const r = await rig(32);
    await r.node.signIn(r.manager.actor_id);
    const one = await attach(r.node, bytes(10, 1));
    const two = await attach(r.node, bytes(10, 2));
    await r.node.blobFailed(r.manager.actor_id, one.sha, "http_503");
    await r.node.blobFailed(r.manager.actor_id, one.sha, "offline");
    expect(r.node.pendingBlob(one.sha)).toMatchObject({ attempts: 2, last_error: "offline" });
    await r.node.blobUploaded(r.manager.actor_id, two.sha);
    expect(r.node.pendingBlobs().map((b) => b.sha)).toEqual([one.sha]);
    const again = await r.open();
    expect(again.pendingBlobs()).toEqual(r.node.pendingBlobs());
    // failing a row that is gone is a no-op
    await again.blobFailed(r.manager.actor_id, two.sha, "x");
    expect(again.pendingBlobCount()).toBe(1);
  });

  it("per person: Keep for later seals them, the next person sees none, the owner gets them back", async () => {
    const r = await rig(33);
    await r.node.signIn(r.manager.actor_id);
    const mine = await attach(r.node, bytes(20, 5));
    await r.node.signOut("keep");
    expect(r.node.pendingBlobs()).toEqual([]);
    expect(r.node.pendingBlob(mine.sha)).toBeNull();

    r.stand.authority.bindNode(r.node.node_id, r.technician.actor_id);
    await r.node.signIn(r.technician.actor_id);
    expect(r.node.pendingBlobs()).toEqual([]);
    expect(r.node.pendingBlobCount()).toBe(0);
    const theirs = await attach(r.node, bytes(20, 6));
    expect(r.node.pendingBlobs().map((b) => b.sha)).toEqual([theirs.sha]);
    // the technician discards: their bytes go, the manager's sealed ones stay
    await r.node.signOut("discard");
    expect((await r.db.pendingBlobs()).map((b) => [b.actor_id, b.sha])).toEqual([
      [r.manager.actor_id, mine.sha],
    ]);

    const again = await r.open();
    r.stand.authority.bindNode(r.node.node_id, r.manager.actor_id);
    await again.signIn(r.manager.actor_id);
    expect(again.pendingBlobs().map((b) => b.sha)).toEqual([mine.sha]);
    expectBytes(await again.pendingBlobBytes(r.manager.actor_id, mine.sha), bytes(20, 5));
  });

  it("forget device wipes every queued blob, sealed ones too", async () => {
    const r = await rig(34);
    await r.node.signIn(r.manager.actor_id);
    await attach(r.node, bytes(20, 7));
    await r.node.signOut("keep");
    r.stand.authority.bindNode(r.node.node_id, r.technician.actor_id);
    await r.node.signIn(r.technician.actor_id);
    await attach(r.node, bytes(20, 8));
    expect(await r.db.pendingBlobs()).toHaveLength(2);
    await r.node.wipe();
    expect(await r.db.pendingBlobs()).toEqual([]);
    expect(r.node.pendingBlobs()).toEqual([]);
    const fresh = await r.open();
    expect(fresh.pendingBlobs()).toEqual([]);
  });
});
