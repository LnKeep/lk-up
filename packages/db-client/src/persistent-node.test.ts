// PersistentClientNode: load() reproduces the node after a restart, for every persisted structure.
// Runs on the real matrix: a stand with org, sites, people and memberships (testkit of @lkup/sync).

import {
  type AppendRow,
  type Authority,
  AuthorityError,
  type ClientNode,
  type LocalWrite,
  mulberry32,
  schemaRegistry,
  testkit,
} from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryClientDb } from "./memory-db.ts";
import { openNodeClientDb } from "./node.ts";
import { META, PersistentClientNode, RETENTION_MS } from "./persistent-node.ts";
import { META_SCHEMA_KEY, SCHEMA_VERSION } from "./schema.ts";
import type { ClientDb, ClientDbWrite } from "./types.ts";

const { actor, createClient, createStand, createTestNode, enrol, SITE_1, SITE_2 } = testkit;

type Actor = ReturnType<typeof actor>;

/** The app's sync round against an in-process authority, awaiting every persisted step. */
async function syncOnce(
  client: PersistentClientNode,
  authority: Authority,
  opts: { dropPushResponse?: boolean; skipPull?: boolean } = {},
): Promise<void> {
  const ctx = { node_id: client.node_id };
  let epochChanged = false;
  const ops = client.pendingOps();
  if (ops.length > 0) {
    try {
      const res = await authority.push(ops, ctx, client.epoch ?? undefined);
      if (!opts.dropPushResponse) client.applyPushResponse(res);
    } catch (e) {
      if (!(e instanceof AuthorityError) || e.code !== "epoch_changed") throw e;
      epochChanged = true;
    }
  }
  if (opts.skipPull && !epochChanged) return;
  if (client.epoch !== null && !epochChanged) {
    try {
      const pull = await authority.pull(client.confirmed_seq, ctx, client.cursor);
      const r = await client.applyPull(pull);
      if (!r.epochChanged) return;
    } catch (e) {
      if (!(e instanceof AuthorityError) || e.code !== "cursor_unknown") throw e;
    }
  }
  let boot = await authority.bootstrap(ctx);
  if ((await client.applyBootstrap(boot)).epochChanged) {
    const payload = client.detectEpochChange(boot.epoch, boot.epochs);
    if (payload) await client.applyRecoverReport(await authority.recover(payload));
    await client.clearReplica();
    boot = await authority.bootstrap(ctx);
    await client.applyBootstrap(boot);
  }
}

interface Rig {
  stand: testkit.Stand;
  authority: Authority;
  clock: testkit.ManualClock;
  db: ClientDb;
  manager: Actor;
  technician: Actor;
  open(): Promise<PersistentClientNode>;
  /** Person + memberships in state, the node registered for `who` (what `POST /api/pair` does). */
  enrol(node: PersistentClientNode, who: Actor): Promise<void>;
  /** Another device signed in as `who`, already bootstrapped. */
  other(who: Actor, seed: number): Promise<ClientNode>;
}

async function rig(seed: number, openDb: () => Promise<ClientDb>): Promise<Rig> {
  const stand = await createStand({ seed });
  const { authority, clock } = stand;
  const db = await openDb();
  const manager = actor(`m${seed}`, "manager", [SITE_1]);
  const technician = actor(`t${seed}`, "technician", [SITE_1]);
  const rng = mulberry32(seed + 1);
  return {
    stand,
    authority,
    clock,
    db,
    manager,
    technician,
    open: () =>
      PersistentClientNode.open({ db, policies: schemaRegistry(), clock, random: rng.next }),
    enrol: async (node, who) => {
      const person: testkit.TestNode = {
        ...(await createTestNode({ seed: seed + 500, actor: who, clock })),
        node_id: node.node_id,
        keys: node.keys,
      };
      await enrol(stand, person);
    },
    other: async (who, s) => {
      const client = await createClient(stand, { seed: s, actor: who });
      await testkit.syncOnce(client, authority);
      return client;
    },
  };
}

const WO = { entity: "work_order", kind: "create" as const };
function woPayload(title: string) {
  return { title, status: "open", site_id: SITE_1 };
}

function snapshotOf(n: PersistentClientNode | ClientNode) {
  return {
    epoch: n.epoch,
    epochs: n.epochs,
    confirmed_seq: n.confirmed_seq,
    cursor: n.cursor,
    activeActor: n.activeActor,
    view: n.view().snapshot(),
    attention: n.attention(),
    pending: n.pendingOps(),
  };
}

const backends: Array<[string, () => Promise<ClientDb>]> = [
  ["node backend", () => openNodeClientDb(":memory:")],
  ["memory fallback", async () => new MemoryClientDb()],
];

describe.each(backends)("PersistentClientNode on the %s", (_name, openDb) => {
  it("generates the node identity once and reuses it after a restart", async () => {
    const r = await rig(1, openDb);
    const a = await r.open();
    expect(await r.db.meta(META.node_id)).toBe(a.node_id);
    expect(await r.db.meta(META.private_key)).toMatch(/^[A-Za-z0-9+/=]+$/);
    const b = await r.open();
    expect(b.node_id).toBe(a.node_id);
    expect(b.keys.publicKeyB64).toBe(a.keys.publicKeyB64);
    // the reloaded private key signs ops the authority accepts
    await r.enrol(b, r.manager);
    b.node.signIn(r.manager.actor_id);
    const op = await b.localWrite({ ...WO, payload: woPayload("pump") });
    const res = await r.authority.push([op], { node_id: b.node_id });
    expect(res.accepted).toEqual([op.op_id]);
    // the payload was completed by the node, never with an id
    expect(op.payload).toMatchObject({ created_at: r.clock.now(), updated_at: r.clock.now() });
    expect("id" in op.payload).toBe(false);
  });

  it("localWriteMany queues the ops in order in one database write; a reload keeps all of them", async () => {
    const r = await rig(3, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    const calls: number[] = [];
    const write = r.db.write.bind(r.db);
    r.db.write = async (writes) => {
      calls.push(writes.length);
      return write(writes);
    };
    expect(await node.localWriteMany([])).toEqual([]);
    expect(calls).toEqual([]);
    const ops = await node.localWriteMany([
      { ...WO, payload: woPayload("pump") },
      { ...WO, payload: woPayload("fan") },
      { ...WO, payload: woPayload("belt") },
    ]);
    expect(calls).toEqual([4]); // three outbox rows and the clock, together
    r.db.write = write;
    expect(node.pendingOps().map((o) => o.op_id)).toEqual(ops.map((o) => o.op_id));
    const again = await r.open();
    await again.signIn(r.manager.actor_id);
    expect(again.pendingOps().map((o) => o.op_id)).toEqual(ops.map((o) => o.op_id));
    const res = await r.authority.push(ops, { node_id: node.node_id });
    expect(res.accepted).toEqual(ops.map((o) => o.op_id));
  });

  it("localWriteMany: a sync round between its signatures or during its database write never sends part of the batch", async () => {
    const r = await rig(5, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    const before = await node.localWrite({ ...WO, payload: woPayload("before") });
    const seen: string[][] = [];
    const look = () => seen.push(node.pushableOps().map((o) => o.op_id));
    const inner = node.node;
    const sign = inner.localWrite.bind(inner);
    inner.localWrite = async (input, opts) => {
      const op = await sign(input, opts);
      look(); // a round starting right after this signature
      return op;
    };
    const write = r.db.write.bind(r.db);
    r.db.write = async (writes) => {
      look(); // a round starting while the batch is being written
      return write(writes);
    };
    const ops = await node.localWriteMany([
      { ...WO, payload: woPayload("pump") },
      { ...WO, payload: woPayload("fan") },
      { ...WO, payload: woPayload("belt") },
    ]);
    inner.localWrite = sign;
    r.db.write = write;
    expect(seen).toEqual([[before.op_id], [before.op_id], [before.op_id], [before.op_id]]);
    expect(node.pushableOps().map((o) => o.op_id)).toEqual([
      before.op_id,
      ...ops.map((o) => o.op_id),
    ]);
    expect(node.pendingOps().map((o) => o.op_id)).toEqual([
      before.op_id,
      ...ops.map((o) => o.op_id),
    ]);
  });

  it("localWriteMany: a batch whose database write fails is released, as a single write would be", async () => {
    const r = await rig(6, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    const write = r.db.write.bind(r.db);
    r.db.write = async () => {
      throw new Error("disk full");
    };
    await expect(node.localWriteMany([{ ...WO, payload: woPayload("pump") }])).rejects.toThrow(
      "disk full",
    );
    r.db.write = write;
    expect(node.pushableOps()).toHaveLength(1);
  });

  it("load() reproduces view(), attention(), the outbox and the sync position", async () => {
    const r = await rig(2, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority); // bootstrap: org, sites, people, memberships
    const other = await r.other(r.technician, 99);
    const wo = await node.localWrite({ ...WO, payload: woPayload("pump") });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    await testkit.syncOnce(other, r.authority);
    await other.localWrite({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { priority: "high" },
    });
    await other.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo.entity_id, body: "hi" },
    });
    await testkit.syncOnce(other, r.authority);
    r.clock.advance(1000);
    // an invalid transition lands in Needs attention
    await node.localWrite({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "done" },
    });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    // and an unsent op stays pending
    await node.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo.entity_id, body: "offline" },
    });
    expect(node.attention().map((i) => i.reason)).toEqual([
      "transition open -> done is not allowed",
    ]);
    expect(node.pendingOps()).toHaveLength(1);
    expect(node.node.replicaHeld.size).toBeGreaterThanOrEqual(2); // the other device's ops
    expect(node.view().get("work_order", wo.entity_id)?.fields.priority).toBe("high");

    const again = await r.open();
    expect(snapshotOf(again)).toEqual(snapshotOf(node));
    expect([...again.node.replicaHeld.entries()]).toEqual([...node.node.replicaHeld.entries()]);
    expect(again.node.needsAttention).toEqual(node.node.needsAttention);
    for (const [actorId, box] of node.node.outboxes) {
      const loaded = again.node.outboxes.get(actorId);
      expect(loaded?.sealed).toBe(box.sealed);
      expect([...(loaded?.pending.entries() ?? [])]).toEqual([...box.pending.entries()]);
      expect([...(loaded?.confirmed.entries() ?? [])]).toEqual([...box.confirmed.entries()]);
    }
    expect(again.node.hlc.peek() >= node.node.hlc.peek()).toBe(true);
    // the reloaded node carries on: its pending op is pushed and confirmed
    await syncOnce(again, r.authority);
    await syncOnce(again, r.authority);
    expect(again.pendingOps()).toEqual([]);
    expect(r.authority.store.states().some((s) => s.fields.body === "offline")).toBe(true);
  });

  it("two people with sealed outboxes: each queue waits for its owner", async () => {
    const r = await rig(3, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority);
    await node.localWrite({ ...WO, payload: woPayload("m1") });
    await node.signOut("keep");
    expect(node.activeActor).toBeNull();
    expect(node.view().states()).toEqual([]); // replica wiped
    expect(node.pendingOps()).toEqual([]); // nothing is pushed for a sealed box
    // the technician takes the device
    r.authority.bindNode(node.node_id, r.technician.actor_id);
    await node.signIn(r.technician.actor_id);
    await node.localWrite({ ...WO, payload: woPayload("t1") });
    await node.signOut("keep");

    const again = await r.open();
    expect(again.activeActor).toBeNull();
    expect(again.sealedOutboxes().sort((a, b) => a.actor_id.localeCompare(b.actor_id))).toEqual(
      [
        { actor_id: r.manager.actor_id, pending: 1 },
        { actor_id: r.technician.actor_id, pending: 1 },
      ].sort((a, b) => a.actor_id.localeCompare(b.actor_id)),
    );
    // the manager returns: only their queue opens, and it goes out
    r.authority.bindNode(node.node_id, r.manager.actor_id);
    await again.signIn(r.manager.actor_id);
    expect(again.pendingOps().map((o) => o.payload.title)).toEqual(["m1"]);
    expect(again.sealedOutboxes()).toEqual([{ actor_id: r.technician.actor_id, pending: 1 }]);
    await syncOnce(again, r.authority);
    await syncOnce(again, r.authority);
    expect(again.pendingOps()).toEqual([]);
    const titles = r.authority.store
      .states()
      .filter((s) => s.entity === "work_order")
      .map((s) => s.fields.title);
    expect(titles).toEqual(["m1"]);
    expect(await r.db.meta(`${META.sealed}${r.technician.actor_id}`)).toBe("1");
    expect(await r.db.meta(`${META.sealed}${r.manager.actor_id}`)).toBeNull();
  });

  it("discard drops the queue, and never silently: the rows go with it", async () => {
    const r = await rig(4, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await node.localWrite({ ...WO, payload: woPayload("m1") });
    expect((await r.db.outbox()).map((x) => x.status)).toEqual(["pending"]);
    await node.signOut("discard");
    expect(await r.db.outbox()).toEqual([]);
    const again = await r.open();
    expect(again.sealedOutboxes()).toEqual([]);
  });

  it("a restart between push and pull keeps the pending op; the retry confirms it once", async () => {
    const r = await rig(5, openDb);
    const node = await r.open();
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority);
    const logBefore = r.authority.log.length;
    await node.localWrite({ ...WO, payload: woPayload("pump") });
    await syncOnce(node, r.authority, { dropPushResponse: true, skipPull: true });
    expect(r.authority.log).toHaveLength(logBefore + 1);
    // the app restarts here
    const again = await r.open();
    expect(again.pendingOps()).toHaveLength(1);
    await syncOnce(again, r.authority);
    expect(r.authority.log).toHaveLength(logBefore + 1); // the duplicate op_id was not logged twice
    expect(again.pendingOps()).toEqual([]);
    const rows = await r.db.outbox();
    expect(rows.map((x) => x.status)).toEqual(["confirmed"]);
    expect(rows[0]?.receipt?.server_seq).toBe(logBefore + 1);
    const wo = again
      .view()
      .states()
      .find((s) => s.entity === "work_order");
    expect(wo?.fields.number).toMatch(/^WO-/);
    // and once more after a restart, the confirmed op is recovery material
    const third = await r.open();
    expect([...(third.node.outboxes.get(r.manager.actor_id)?.confirmed.keys() ?? [])]).toEqual(
      rows.map((x) => x.op_id),
    );
  });

  it("dropAttentionOf removes one person's Needs attention items, open or decided, from memory and the database; the other person's stay (contracts §127.5, review L1)", async () => {
    const r = await rig(21, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await r.enrol(node, r.manager);
    const other = await r.other(r.manager, 78);
    const wo = await other.localWrite({ ...WO, payload: woPayload("pump") });
    await testkit.syncOnce(other, r.authority);
    // the manager is refused first (an invalid transition), then signs out and keeps the item
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority);
    r.clock.advance(1000);
    const refuse = async (status: string) => {
      await node.localWrite({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { status },
      });
      await syncOnce(node, r.authority);
      await syncOnce(node, r.authority);
    };
    await refuse("closed");
    expect(node.attention()).toHaveLength(1);
    await node.signOut("keep");
    // the technician is refused twice; one item is decided (discarded), one stays open
    r.authority.bindNode(node.node_id, r.technician.actor_id);
    await node.signIn(r.technician.actor_id);
    await syncOnce(node, r.authority);
    r.clock.advance(1000);
    await refuse("done");
    await refuse("closed");
    const mine = node.attention().filter((i) => i.op.actor_id === r.technician.actor_id);
    expect(mine).toHaveLength(2);
    await node.discard(mine[0]?.op.op_id ?? "");
    expect(await r.db.attention()).toHaveLength(3);

    expect(await node.dropAttentionOf(r.technician.actor_id)).toBe(1); // one was still open
    expect(node.node.needsAttention.map((i) => i.op.actor_id)).toEqual([r.manager.actor_id]);
    expect((await r.db.attention()).map((a) => a.actor_id)).toEqual([r.manager.actor_id]);
    // nothing to drop the second time
    expect(await node.dropAttentionOf(r.technician.actor_id)).toBe(0);
    // a restart finds only the manager's item
    const again = await r.open();
    expect(again.node.needsAttention.map((i) => i.op.actor_id)).toEqual([r.manager.actor_id]);
  });

  it("retry and discard of Needs attention items survive a restart", async () => {
    const r = await rig(6, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await node.signIn(r.technician.actor_id);
    await syncOnce(node, r.authority);
    const other = await r.other(r.manager, 77);
    const wo = await other.localWrite({ ...WO, payload: woPayload("pump") });
    await testkit.syncOnce(other, r.authority);
    await syncOnce(node, r.authority);
    r.clock.advance(1000);
    // two invalid transitions: one will be retried, the other discarded
    for (const status of ["done", "closed"]) {
      await node.localWrite({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { status },
      });
      await syncOnce(node, r.authority);
      await syncOnce(node, r.authority);
    }
    const [first, second] = node.attention();
    expect(first?.reason).toBe("transition open -> done is not allowed");
    expect(second?.reason).toBe("transition open -> closed is not allowed");
    const retried = await node.retry(first?.op.op_id ?? "", (p) => ({
      ...p,
      status: "in_progress",
    }));
    await node.discard(second?.op.op_id ?? "");
    expect(node.attention()).toEqual([]);

    const again = await r.open();
    expect(again.attention()).toEqual([]);
    expect(again.node.needsAttention.map((i) => [i.status, i.retried_as ?? null])).toEqual([
      ["retried", retried.op_id],
      ["discarded", null],
    ]);
    expect(again.pendingOps().map((o) => o.op_id)).toEqual([retried.op_id]);
    await syncOnce(again, r.authority);
    await syncOnce(again, r.authority);
    expect(again.pendingOps()).toEqual([]);
    expect(r.authority.store.get("work_order", wo.entity_id)?.fields.status).toBe("in_progress");
  });

  it("contracts §60.2: a refused status change and its transition are one item, decided together across restarts", async () => {
    const r = await rig(7, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await node.signIn(r.technician.actor_id);
    await syncOnce(node, r.authority);
    const other = await r.other(r.manager, 78);
    const wo = await other.localWrite({ ...WO, payload: woPayload("pump") });
    await testkit.syncOnce(other, r.authority);
    await syncOnce(node, r.authority);
    // The manager starts and finishes it; this device, still on `open`, starts it, then marks
    // it done — two batches of a status change and its transition.
    for (const status of ["in_progress", "done"]) {
      r.clock.advance(1000);
      await other.localWrite({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { status },
      });
    }
    await testkit.syncOnce(other, r.authority);
    const batches = [];
    for (const [from, to] of [
      ["open", "in_progress"],
      ["in_progress", "done"],
    ]) {
      r.clock.advance(1000);
      batches.push(
        await node.localWriteMany([
          {
            entity: "work_order",
            entity_id: wo.entity_id,
            kind: "update",
            payload: { status: to },
          },
          {
            entity: "wo_status_transition",
            kind: "append",
            payload: {
              work_order_id: wo.entity_id,
              from_status: from,
              to_status: to,
              reason: null,
            },
          },
        ]),
      );
    }
    await syncOnce(node, r.authority);
    const [start, done] = batches.map(([status, transition]) => ({
      status: status?.op_id ?? "",
      transition: transition?.op_id ?? "",
    }));
    expect(node.attention().map((i) => i.op.op_id)).toEqual([start?.status, done?.status]);

    const reopened = await r.open();
    expect(reopened.attention().map((i) => i.op.op_id)).toEqual([start?.status, done?.status]);
    expect(reopened.attentionRiders(start?.status ?? "").map((i) => i.reason)).toEqual([
      "transition_not_applied",
    ]);
    // Discarding the status change discards its transition; retrying the other writes both.
    await reopened.discard(start?.status ?? "");
    r.clock.advance(1000);
    const retried = await reopened.retry(done?.status ?? "", () => ({ status: "open" }));
    const after = await r.open();
    expect(after.attention()).toEqual([]);
    expect(
      after.node.needsAttention.map((i) => [i.op.op_id, i.status, i.paired_with ?? null]),
    ).toEqual([
      [start?.status, "discarded", null],
      [start?.transition, "discarded", start?.status],
      [done?.status, "retried", null],
      [done?.transition, "retried", done?.status],
    ]);
    const pending = after.pendingOps();
    expect(pending.map((o) => o.entity)).toEqual(["work_order", "wo_status_transition"]);
    expect(pending[0]?.op_id).toBe(retried.op_id);
    expect(pending[1]?.payload).toMatchObject({ from_status: "done", to_status: "open" });
    await syncOnce(after, r.authority);
    expect(r.authority.store.get("work_order", wo.entity_id)?.fields.status).toBe("open");
    expect(
      [...r.authority.store.scan("wo_status_transition")].map((t) => [
        t.fields.from_status,
        t.fields.to_status,
      ]),
    ).toEqual([["done", "open"]]);
  });

  it("signing in as someone else wipes the replica on disk", async () => {
    const r = await rig(7, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority);
    expect((await r.db.states()).length).toBeGreaterThan(0);
    expect(await r.db.meta(META.epoch)).toBe(r.authority.epoch);
    r.authority.bindNode(node.node_id, r.technician.actor_id);
    await node.signIn(r.technician.actor_id);
    expect(await r.db.states()).toEqual([]);
    expect(await r.db.meta(META.epoch)).toBeNull();
    expect(await r.db.meta(META.active_actor)).toBe(r.technician.actor_id);
    const again = await r.open();
    expect(again.activeActor).toBe(r.technician.actor_id);
    expect(again.epoch).toBeNull();
  });

  it("meta() mirrors the table: setMeta writes through and survives a restart", async () => {
    const r = await rig(8, openDb);
    const node = await r.open();
    expect(node.meta(META.last_contact_at)).toBeNull();
    await node.setMeta(META.last_contact_at, "1750000000000");
    await node.setMeta(META.offline_limit_s, "259200");
    expect(node.meta(META.last_contact_at)).toBe("1750000000000");
    expect(await r.db.meta(META.offline_limit_s)).toBe("259200");
    const again = await r.open();
    expect(again.meta(META.last_contact_at)).toBe("1750000000000");
    expect(again.meta(META.offline_limit_s)).toBe("259200");
    await again.setMeta(META.offline_limit_s, null);
    expect(again.meta(META.offline_limit_s)).toBeNull();
    expect(await r.db.meta(META.offline_limit_s)).toBeNull();
    // the mirror follows the node's own writes too
    await r.enrol(again, r.manager);
    await again.signIn(r.manager.actor_id);
    expect(again.meta(META.active_actor)).toBe(r.manager.actor_id);
  });

  it("unsyncedCount counts the active queue and the sealed ones", async () => {
    const r = await rig(9, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await node.localWrite({ ...WO, payload: woPayload("m1") });
    await node.localWrite({ ...WO, payload: woPayload("m2") });
    expect(node.unsyncedCount()).toBe(2);
    await node.signOut("keep");
    expect(node.unsyncedCount()).toBe(2); // sealed, still waiting
    r.authority.bindNode(node.node_id, r.technician.actor_id);
    await node.signIn(r.technician.actor_id);
    await node.localWrite({ ...WO, payload: woPayload("t1") });
    expect(node.pendingOps()).toHaveLength(1);
    expect(node.unsyncedCount()).toBe(3);
  });

  it("wipe() leaves only the schema version; the next open is a new node", async () => {
    const r = await rig(10, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await r.enrol(node, r.manager);
    await node.signIn(r.manager.actor_id);
    await syncOnce(node, r.authority);
    await node.localWrite({ ...WO, payload: woPayload("kept") });
    await node.signOut("keep"); // a sealed queue
    r.authority.bindNode(node.node_id, r.technician.actor_id);
    await node.signIn(r.technician.actor_id);
    await syncOnce(node, r.authority);
    const other = await r.other(r.manager, 55);
    const wo = await other.localWrite({ ...WO, payload: woPayload("theirs") });
    await testkit.syncOnce(other, r.authority);
    await syncOnce(node, r.authority);
    r.clock.advance(1000);
    await node.localWrite({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "done" }, // rejected → Needs attention
    });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    await node.localWrite({ ...WO, payload: woPayload("pending") });
    await node.setMeta(META.last_contact_at, String(r.clock.now()));
    expect(node.attention()).toHaveLength(1);
    expect(node.unsyncedCount()).toBe(2);
    expect((await r.db.states()).length).toBeGreaterThan(0);
    expect((await r.db.held()).length).toBeGreaterThan(0);

    const oldId = node.node_id;
    await node.wipe();
    expect(await r.db.allMeta()).toEqual(new Map());
    if (r.db.backend === "node") {
      expect(await r.db.meta(META_SCHEMA_KEY)).toBe(String(SCHEMA_VERSION));
    }
    expect(await r.db.states()).toEqual([]);
    expect(await r.db.held()).toEqual([]);
    expect(await r.db.outbox()).toEqual([]);
    expect(await r.db.attention()).toEqual([]);
    expect(node.activeActor).toBeNull();
    expect(node.meta(META.last_contact_at)).toBeNull();
    expect(node.unsyncedCount()).toBe(0);
    expect(node.attention()).toEqual([]);
    expect(node.view().states()).toEqual([]);
    expect(node.epoch).toBeNull();

    const fresh = await r.open();
    expect(fresh.node_id).not.toBe(oldId);
    expect(fresh.keys.publicKeyB64).not.toBe(node.keys.publicKeyB64);
    expect(fresh.activeActor).toBeNull();
    expect(fresh.sealedOutboxes()).toEqual([]);
    expect(fresh.node.outboxes.size).toBe(0);
    expect(fresh.attention()).toEqual([]);
    expect(await r.db.meta(META.node_id)).toBe(fresh.node_id);
  });

  it("prune() drops confirmed ops and held receipts older than 180 days, never the rest", async () => {
    const r = await rig(11, openDb);
    const node = await r.open();
    await r.enrol(node, r.technician);
    await node.signIn(r.technician.actor_id);
    await syncOnce(node, r.authority);
    const other = await r.other(r.manager, 66);
    const old = await other.localWrite({ ...WO, payload: woPayload("old") });
    await testkit.syncOnce(other, r.authority);
    const mine = await node.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: old.entity_id, body: "old comment" },
    });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    r.clock.advance(1000);
    await node.localWrite({
      entity: "work_order",
      entity_id: old.entity_id,
      kind: "update",
      payload: { status: "done" }, // rejected → Needs attention, never pruned
    });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    const heldBefore = node.node.replicaHeld.size;
    expect(heldBefore).toBeGreaterThan(0);
    expect([...(node.node.outboxes.get(r.technician.actor_id)?.confirmed.keys() ?? [])]).toEqual([
      mine.op_id,
    ]);
    expect(node.attention()).toHaveLength(1);

    // 179 days later nothing goes; the clock is what decides, not the wall clock of the test
    expect(await node.prune(r.clock.now() + RETENTION_MS - 24 * 3600 * 1000)).toBe(0);
    expect(node.node.replicaHeld.size).toBe(heldBefore);

    // recent material next to the old: a new confirmed op and a new held receipt
    r.clock.advance(RETENTION_MS + 60_000);
    const recent = await other.localWrite({ ...WO, payload: woPayload("recent") });
    await testkit.syncOnce(other, r.authority);
    const mineRecent = await node.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: recent.entity_id, body: "recent comment" },
    });
    await syncOnce(node, r.authority);
    await syncOnce(node, r.authority);
    await node.localWrite({ ...WO, payload: woPayload("pending, never pruned") });

    const pruned = await node.prune(r.clock.now());
    expect(pruned).toBeGreaterThan(0);
    const heldIds = [...node.node.replicaHeld.keys()];
    expect(heldIds).toContain(recent.op_id);
    expect(heldIds).not.toContain(old.op_id);
    expect([...(node.node.outboxes.get(r.technician.actor_id)?.confirmed.keys() ?? [])]).toEqual([
      mineRecent.op_id,
    ]);
    expect(node.pendingOps()).toHaveLength(1);
    expect(node.attention()).toHaveLength(1);
    expect((await r.db.held()).map((h) => h.op.op_id)).toEqual(heldIds);
    expect((await r.db.outbox()).map((x) => [x.op_id, x.status])).toEqual([
      [mineRecent.op_id, "confirmed"],
      [node.pendingOps()[0]?.op_id, "pending"],
    ]);
    expect(await r.db.attention()).toHaveLength(1);
    // the replica itself is untouched: the old work order is still visible
    expect(node.view().get("work_order", old.entity_id)?.fields.title).toBe("old");

    // open() prunes too: an old confirmed op written meanwhile disappears at the next start
    const again = await r.open();
    expect(snapshotOf(again).view).toEqual(snapshotOf(node).view);
    expect([...again.node.replicaHeld.keys()]).toEqual(heldIds);
  });

  describe("a pulled retract or delete reaches the database (STATUS Gotchas 22.10)", () => {
    /** The persistent node signed in as the rig's manager and bootstrapped, plus another device. */
    async function pair(seed: number, otherActor?: Actor) {
      const r = await rig(seed, openDb);
      const node = await r.open();
      await r.enrol(node, r.manager);
      await node.signIn(r.manager.actor_id);
      await syncOnce(node, r.authority);
      const other = await r.other(otherActor ?? actor(`o${seed}`, "manager", [SITE_1]), seed + 70);
      const wo = await other.localWrite({ ...WO, payload: woPayload("pump") });
      await testkit.syncOnce(other, r.authority);
      return { r, node, other, wo: wo.entity_id };
    }
    const comment = (woId: string, body: string) => ({
      entity: "comment",
      kind: "append" as const,
      payload: { entity: "work_order", entity_id: woId, body },
    });
    const retract = (rowId: string) => ({
      entity: "comment",
      kind: "retract" as const,
      payload: { retracts: rowId },
    });
    const retractedBy = (n: PersistentClientNode, id: string, entity = "comment") => {
      const row = n.node.replica.get(entity, id);
      return row?.cls === "row" ? row.retracted_by : "missing";
    };
    /** `retracted_by` of a row as the database holds it ("missing": no such row on disk). */
    const onDisk = async (db: ClientDb, id: string, entity = "comment") => {
      const row = (await db.states()).find((s) => s.entity === entity && s.entity_id === id);
      return row?.cls === "row" ? row.retracted_by : "missing";
    };
    /**
     * What a build before the §3.1 fix left on disk: the retract rows in place, every row they
     * cancel live again. Returns how many rows it reset.
     */
    const preFix = async (db: ClientDb, node: PersistentClientNode): Promise<number> => {
      const cancelled = node.node.replica
        .states()
        .filter((s): s is AppendRow => s.cls === "row" && s.retracted_by !== null);
      await db.write(
        cancelled.map((s) => ({ t: "state" as const, state: { ...s, retracted_by: null } })),
      );
      return cancelled.length;
    };
    /** Every `ClientDb.write` made from here on. */
    const recordWrites = (db: ClientDb): ClientDbWrite[][] => {
      const log: ClientDbWrite[][] = [];
      const write = db.write.bind(db);
      db.write = async (writes) => {
        log.push([...writes]);
        await write(writes);
      };
      return log;
    };
    const stateWrites = (log: ClientDbWrite[][]) =>
      log.map((writes) => writes.filter((w) => w.t === "state")).filter((w) => w.length > 0);

    it("a retract pulled after its target: a node reopened on the database reads the row as retracted", async () => {
      const { r, node, other, wo } = await pair(21);
      const note = await other.localWrite(comment(wo, "noisy"));
      await testkit.syncOnce(other, r.authority);
      await syncOnce(node, r.authority); // the comment, live
      expect(retractedBy(node, note.entity_id)).toBeNull();
      r.clock.advance(1000);
      const fix = await other.localWrite(retract(note.entity_id));
      await testkit.syncOnce(other, r.authority);
      await syncOnce(node, r.authority); // its retract, in a later pull
      expect(retractedBy(node, note.entity_id)).toBe(fix.entity_id);
      const again = await r.open();
      expect(retractedBy(again, note.entity_id)).toBe(fix.entity_id);
      expect(snapshotOf(again)).toEqual(snapshotOf(node));
    });

    it("a retract pulled in the same batch as its target", async () => {
      const { r, node, other, wo } = await pair(22);
      const note = await other.localWrite(comment(wo, "noisy"));
      const fix = await other.localWrite(retract(note.entity_id));
      await testkit.syncOnce(other, r.authority);
      await syncOnce(node, r.authority);
      const again = await r.open();
      expect(retractedBy(again, note.entity_id)).toBe(fix.entity_id);
      expect(snapshotOf(again)).toEqual(snapshotOf(node));
    });

    it("a retract this device wrote, confirmed by its own pull", async () => {
      const { r, node, wo } = await pair(23);
      await syncOnce(node, r.authority);
      const note = await node.localWrite(comment(wo, "mine"));
      await syncOnce(node, r.authority);
      r.clock.advance(1000);
      const fix = await node.localWrite(retract(note.entity_id));
      await syncOnce(node, r.authority);
      expect(node.pendingOps()).toEqual([]);
      expect(retractedBy(node, note.entity_id)).toBe(fix.entity_id);
      const again = await r.open();
      expect(retractedBy(again, note.entity_id)).toBe(fix.entity_id);
      expect(snapshotOf(again)).toEqual(snapshotOf(node));
    });

    it("a bootstrap and a resend carry the retracted row whole", async () => {
      // bootstrap: the device first syncs after the retract
      const r = await rig(24, openDb);
      const boss = actor("o24", "manager", [SITE_1, SITE_2]);
      const other = await r.other(boss, 94);
      const wo = await other.localWrite({ ...WO, payload: woPayload("pump") });
      const away = await other.localWrite({
        ...WO,
        payload: { ...woPayload("far"), site_id: SITE_2 },
      });
      const note = await other.localWrite(comment(wo.entity_id, "noisy"));
      const farNote = await other.localWrite(comment(away.entity_id, "far"));
      await testkit.syncOnce(other, r.authority);
      const fix = await other.localWrite(retract(note.entity_id));
      const farFix = await other.localWrite(retract(farNote.entity_id));
      await testkit.syncOnce(other, r.authority);
      const node = await r.open();
      await r.enrol(node, r.technician); // site 1 only
      await node.signIn(r.technician.actor_id);
      await syncOnce(node, r.authority);
      expect(retractedBy(node, note.entity_id)).toBe(fix.entity_id);
      expect(retractedBy(node, farNote.entity_id)).toBe("missing");
      // resend: site 2 becomes visible, its history older than the cursor arrives whole
      await testkit.pushAccepted(r.authority, r.stand.system, [
        await r.stand.system.op("membership", r.stand.system.newId(), "create", {
          person_id: r.technician.actor_id,
          site_id: SITE_2,
          role: "technician",
        }),
      ]);
      const pull = await r.authority.pull(
        node.confirmed_seq,
        { node_id: node.node_id },
        node.cursor,
      );
      expect(pull.resend.map((s) => s.entity_id)).toContain(farNote.entity_id);
      await node.applyPull(pull);
      expect(retractedBy(node, farNote.entity_id)).toBe(farFix.entity_id);
      const again = await r.open();
      expect(retractedBy(again, note.entity_id)).toBe(fix.entity_id);
      expect(retractedBy(again, farNote.entity_id)).toBe(farFix.entity_id);
      expect(snapshotOf(again)).toEqual(snapshotOf(node));
    });

    it("a delete of an editable record, for comparison", async () => {
      const { r, node, other, wo } = await pair(25);
      await syncOnce(node, r.authority);
      r.clock.advance(1000);
      await other.localWrite({ entity: "work_order", entity_id: wo, kind: "delete", payload: {} });
      await testkit.syncOnce(other, r.authority);
      await syncOnce(node, r.authority);
      expect(node.node.replica.get("work_order", wo)?.fields.deleted_at).toBe(r.clock.now());
      const again = await r.open();
      expect(again.node.replica.get("work_order", wo)?.fields.deleted_at).toBe(r.clock.now());
      expect(snapshotOf(again)).toEqual(snapshotOf(node));
    });

    describe("a database written before the fix is repaired at open (contracts §3.1)", () => {
      const cost = (woId: string, label: string) => ({
        entity: "additional_cost",
        kind: "append" as const,
        payload: { site_id: SITE_1, work_order_id: woId, amount: 40, label },
      });

      it("open() marks the cancelled rows live on disk and writes them back, in one write", async () => {
        const { r, node, other, wo } = await pair(26);
        const noisy = await other.localWrite(comment(wo, "noisy"));
        const belt = await other.localWrite(cost(wo, "belt"));
        const kept = await other.localWrite(comment(wo, "stays"));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority); // the rows, live
        r.clock.advance(1000);
        const fixNote = await other.localWrite(retract(noisy.entity_id));
        const fixCost = await other.localWrite({
          entity: "additional_cost",
          kind: "retract",
          payload: { retracts: belt.entity_id },
        });
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority); // the retracts, in a later pull
        expect(retractedBy(node, noisy.entity_id)).toBe(fixNote.entity_id);
        expect(await preFix(r.db, node)).toBe(2);
        // the old build's shape: both retract rows on disk, both targets live
        expect(await onDisk(r.db, fixNote.entity_id)).toBeNull();
        expect(await onDisk(r.db, noisy.entity_id)).toBeNull();
        expect(await onDisk(r.db, belt.entity_id, "additional_cost")).toBeNull();
        const log = recordWrites(r.db);
        const again = await r.open();
        expect(retractedBy(again, noisy.entity_id)).toBe(fixNote.entity_id);
        expect(retractedBy(again, belt.entity_id, "additional_cost")).toBe(fixCost.entity_id);
        expect(retractedBy(again, kept.entity_id)).toBeNull();
        expect(await onDisk(r.db, noisy.entity_id)).toBe(fixNote.entity_id);
        expect(await onDisk(r.db, belt.entity_id, "additional_cost")).toBe(fixCost.entity_id);
        expect(await onDisk(r.db, kept.entity_id)).toBeNull();
        const written = stateWrites(log);
        expect(written).toHaveLength(1); // both repairs in one ClientDb.write
        expect(written[0]).toHaveLength(2);
        expect(snapshotOf(again)).toEqual(snapshotOf(node));
        // a plain reopen of the repaired database reads the same
        expect(snapshotOf(await r.open())).toEqual(snapshotOf(node));
      });

      it("a second open repairs nothing and writes no row", async () => {
        const { r, node, other, wo } = await pair(27);
        const noisy = await other.localWrite(comment(wo, "noisy"));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        r.clock.advance(1000);
        const fix = await other.localWrite(retract(noisy.entity_id));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        expect(await preFix(r.db, node)).toBe(1);
        const log = recordWrites(r.db);
        const first = await r.open();
        expect(stateWrites(log)).toHaveLength(1);
        expect(retractedBy(first, noisy.entity_id)).toBe(fix.entity_id);
        const second = await r.open();
        const third = await r.open();
        expect(stateWrites(log)).toHaveLength(1); // still only the first open's
        expect(retractedBy(second, noisy.entity_id)).toBe(fix.entity_id);
        expect(retractedBy(third, noisy.entity_id)).toBe(fix.entity_id);
        expect(await onDisk(r.db, noisy.entity_id)).toBe(fix.entity_id);
        expect(snapshotOf(third)).toEqual(snapshotOf(node));
      });

      it("a database that never had the damage is not written at open", async () => {
        const { r, node, other, wo } = await pair(29);
        const noisy = await other.localWrite(comment(wo, "noisy"));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        r.clock.advance(1000);
        const fix = await other.localWrite(retract(noisy.entity_id));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        const log = recordWrites(r.db);
        const again = await r.open();
        expect(stateWrites(log)).toEqual([]);
        expect(retractedBy(again, noisy.entity_id)).toBe(fix.entity_id);
      });

      it("a retract whose target was never pulled does nothing and does not throw", async () => {
        const { r, node, other, wo } = await pair(28);
        const noisy = await other.localWrite(comment(wo, "noisy"));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        r.clock.advance(1000);
        const fix = await other.localWrite(retract(noisy.entity_id));
        await testkit.syncOnce(other, r.authority);
        await syncOnce(node, r.authority);
        // the retract row is on disk, its target is not (never delivered to this device)
        await r.db.write([{ t: "state_del", entity: "comment", entity_id: noisy.entity_id }]);
        const log = recordWrites(r.db);
        const again = await r.open();
        expect(stateWrites(log)).toEqual([]);
        expect(retractedBy(again, noisy.entity_id)).toBe("missing");
        expect(retractedBy(again, fix.entity_id)).toBeNull(); // the retract row itself, untouched
        expect(await onDisk(r.db, noisy.entity_id)).toBe("missing");
        expect(await r.open()).toBeDefined();
      });
    });

    it("property: after any sequence of pulls, a node reopened on the database sees what the node in memory sees", async () => {
      const ROWS = ["comment", "additional_cost", "labor_entry"] as const;
      const writer = fc.constantFrom<0 | 1>(0, 1); // 0 = this device, 1 = another manager's
      const step = fc.oneof(
        {
          weight: 4,
          arbitrary: fc.record({
            t: fc.constant("append" as const),
            who: writer,
            row: fc.nat(2),
            wo: fc.nat(2),
          }),
        },
        {
          weight: 3,
          arbitrary: fc.record({
            t: fc.constant("retract" as const),
            who: writer,
            row: fc.nat(2),
            pick: fc.nat(7),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            t: fc.constantFrom("update" as const, "delete" as const),
            who: writer,
            wo: fc.nat(2),
          }),
        },
        { weight: 3, arbitrary: fc.record({ t: fc.constant("sync" as const), who: writer }) },
        {
          weight: 1,
          // `old`: the database is first put in the shape a build before the fix left it in
          arbitrary: fc.record({ t: fc.constant("reopen" as const), old: fc.boolean() }),
        },
      );
      const payloadOf = (row: string, woId: string, by: string, now: number, i: number) =>
        row === "comment"
          ? { entity: "work_order", entity_id: woId, body: `note ${i}` }
          : row === "additional_cost"
            ? { site_id: SITE_1, work_order_id: woId, amount: 10 + i, label: `cost ${i}` }
            : {
                site_id: SITE_1,
                work_order_id: woId,
                person_id: by,
                minutes: 15 + i,
                rate_at: 30,
                worked_on: now,
              };
      /** What a reader calls live: rows not retracted (corrections aside), records not deleted. */
      const live = (n: PersistentClientNode) =>
        n
          .view()
          .states()
          .filter((s) =>
            s.cls === "row"
              ? s.retracted_by === null && s.fields.retracts == null
              : s.entity === "work_order" && s.fields.deleted_at == null,
          )
          .map((s) => `${s.entity}/${s.entity_id}`);
      let retracted = 0;
      let repaired = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.nat(1000),
          fc.array(step, { minLength: 4, maxLength: 40, size: "medium" }),
          fc.boolean(),
          async (seed, steps, oldAtEnd) => {
            const r = await rig(2000 + seed, openDb);
            let node = await r.open();
            await r.enrol(node, r.manager);
            await node.signIn(r.manager.actor_id);
            await syncOnce(node, r.authority);
            // its own random stream: the stand's system node draws from 3000 + seed
            const other = await r.other(actor(`p${seed}`, "manager", [SITE_1]), 7000 + seed);
            const wos: string[] = [];
            for (const title of ["pump", "fan", "belt"]) {
              wos.push((await other.localWrite({ ...WO, payload: woPayload(title) })).entity_id);
            }
            await testkit.syncOnce(other, r.authority);
            await syncOnce(node, r.authority);
            const check = async (old: boolean) => {
              // contracts §3.1, repair at open: a database written before the fix converges too
              if (old) repaired += await preFix(r.db, node);
              const again = await r.open();
              expect(live(again)).toEqual(live(node));
              expect(snapshotOf(again)).toEqual(snapshotOf(node));
              return again;
            };
            for (const [i, s] of steps.entries()) {
              r.clock.advance(1000);
              if (s.t === "reopen") {
                node = await check(s.old);
                continue;
              }
              const by = s.who === 0 ? r.manager.actor_id : (other.activeActor ?? "");
              const write = (input: LocalWrite) =>
                s.who === 0 ? node.localWrite(input) : other.localWrite(input);
              const view = s.who === 0 ? node.view() : other.view();
              switch (s.t) {
                case "sync":
                  if (s.who === 0) await syncOnce(node, r.authority);
                  else await testkit.syncOnce(other, r.authority);
                  break;
                case "append": {
                  const row = ROWS[s.row] ?? "comment";
                  const woId = wos[s.wo] ?? "";
                  await write({
                    entity: row,
                    kind: "append",
                    payload: payloadOf(row, woId, by, r.clock.now(), i),
                  });
                  break;
                }
                case "retract": {
                  const row = ROWS[s.row] ?? "comment";
                  const targets = [...view.scan(row)].filter(
                    (x) => x.cls === "row" && x.retracted_by === null && x.fields.retracts == null,
                  );
                  const target = targets[s.pick % Math.max(1, targets.length)];
                  if (target) {
                    await write({
                      entity: row,
                      kind: "retract",
                      payload: { retracts: target.entity_id },
                    });
                  }
                  break;
                }
                case "update":
                case "delete":
                  await write({
                    entity: "work_order",
                    entity_id: wos[s.wo] ?? "",
                    kind: s.t,
                    payload: s.t === "update" ? { title: `edit ${i}` } : {},
                  });
                  break;
              }
            }
            // the other device's last writes reach this one, then a last restart
            await testkit.syncOnce(other, r.authority);
            await syncOnce(node, r.authority);
            await check(oldAtEnd);
            retracted += node.node.replica
              .states()
              .filter((x) => x.cls === "row" && x.retracted_by !== null).length;
          },
        ),
        { numRuns: 60 },
      );
      // the sequences did retract rows, and through pulls
      expect(retracted).toBeGreaterThan(60);
      // and a good part of the reopens were on a database with the pre-fix damage
      expect(repaired).toBeGreaterThan(30);
    }, 120_000);
  });
});
