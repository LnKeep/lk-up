// @vitest-environment node
// SyncLoop against an in-process authority on the real matrix: scenarios 1, 3 and 7 of plan 6,
// plus the epoch change path (5) and the state it exposes.

import { MemoryClientDb, PersistentClientNode } from "@lkup/db-client";
import { type Authority, mulberry32, schemaRegistry, signOp, testkit } from "@lkup/sync";
import { describe, expect, it, vi } from "vitest";
import { InProcessTransport } from "./in-process.ts";
import { SyncLoop } from "./loop.ts";

const { actor, createStand, createTestNode, enrol, restoreStand, SITE_1 } = testkit;

interface Peer {
  node: PersistentClientNode;
  loop: SyncLoop;
  transport: InProcessTransport;
  actor: ReturnType<typeof actor>;
  flags: { drop: boolean; offline: boolean; minClientVersion: string | null; logFloor: number };
}

interface Rig {
  stand: testkit.Stand;
  clock: testkit.ManualClock;
  authority: Authority;
  peer(who: ReturnType<typeof actor>, seed: number): Promise<Peer>;
}

async function rig(seed: number): Promise<Rig> {
  const stand = await createStand({ seed });
  const { authority, clock } = stand;
  return {
    stand,
    clock,
    authority,
    async peer(who, s) {
      const node = await PersistentClientNode.open({
        db: new MemoryClientDb(),
        policies: schemaRegistry(),
        clock,
        random: mulberry32(s).next,
      });
      const person: testkit.TestNode = {
        ...(await createTestNode({ seed: s + 500, actor: who, clock })),
        node_id: node.node_id,
        keys: node.keys,
      };
      await enrol(stand, person);
      const flags = { drop: false, offline: false, minClientVersion: null, logFloor: 0 };
      const transport = new InProcessTransport(authority, node.node_id, {
        personId: who.actor_id,
        dropPushResponse: () => flags.drop,
        offline: () => flags.offline,
        minClientVersion: () => flags.minClientVersion,
        logFloor: () => flags.logFloor,
      });
      await transport.pair({
        code: "x",
        node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "browser" },
      });
      await node.signIn(who.actor_id);
      const loop = new SyncLoop({ node, transport, timerMs: 0, now: () => clock.now() });
      await loop.syncNow(); // bootstrap
      return { node, loop, transport, actor: who, flags };
    },
  };
}

const WO = { entity: "work_order", kind: "create" as const };
const wo = (title: string) => ({ title, status: "open", site_id: SITE_1 });

function expectConverged(r: Rig, peers: Peer[]): void {
  for (const p of peers) {
    expect(p.node.pendingOps()).toEqual([]);
    const ctx = r.authority.getActor(p.actor.actor_id);
    if (!ctx) throw new Error("actor");
    expect(p.node.node.replica.snapshot()).toEqual(r.authority.projectionFor(ctx));
  }
}

async function settle(peers: Peer[]): Promise<void> {
  for (let i = 0; i < 2; i++) for (const p of peers) await p.loop.syncNow();
}

describe("SyncLoop", () => {
  it("(1) two nodes edit the same work order offline and converge", async () => {
    const r = await rig(100);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const t = await r.peer(actor("t", "technician", [SITE_1]), 2);
    const created = await m.node.localWrite({ ...WO, payload: wo("pump") });
    await settle([m, t]);
    expect(t.node.get("work_order", created.entity_id)?.fields.number).toMatch(/^WO-/);
    // both offline: they edit different fields of the same record
    await m.node.localWrite({
      entity: "work_order",
      entity_id: created.entity_id,
      kind: "update",
      payload: { title: "manager title", priority: "high" },
    });
    r.clock.advance(60_000);
    await t.node.localWrite({
      entity: "work_order",
      entity_id: created.entity_id,
      kind: "update",
      payload: { title: "technician title", status: "in_progress" },
    });
    m.loop.touch();
    expect(m.loop.state.pending).toBe(1);
    await settle([t, m]);
    expectConverged(r, [m, t]);
    expect(r.authority.store.get("work_order", created.entity_id)?.fields).toMatchObject({
      title: "technician title",
      priority: "high",
      status: "in_progress",
    });
    expect(m.loop.state).toMatchObject({ pending: 0, lastError: null, syncing: false });
    expect(m.loop.state.lastSyncAt).toBe(r.clock.now());
    expect(m.loop.state.epoch).toBe(r.authority.epoch);
  });

  it("(3) a rejected transition lands in Needs attention; retry and discard go through the loop", async () => {
    const r = await rig(300);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const t = await r.peer(actor("t", "technician", [SITE_1]), 2);
    const created = await m.node.localWrite({ ...WO, payload: wo("pump") });
    await settle([m, t]);
    const id = created.entity_id;
    await m.node.localWrite({
      entity: "work_order",
      entity_id: id,
      kind: "update",
      payload: { status: "in_progress" },
    });
    r.clock.advance(1000);
    await t.node.localWrite({
      entity: "work_order",
      entity_id: id,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await m.loop.syncNow();
    await t.loop.syncNow();
    const [item] = t.node.attention();
    expect(item?.reason).toBe("transition in_progress -> in_progress is not allowed");
    expect(t.node.get("work_order", id)?.fields.status).toBe("in_progress");
    expect(t.loop.state.pending).toBe(0);
    // the fix: on_hold with its reason in the same patch
    const retried = await t.node.retry(item?.op.op_id ?? "", () => ({
      status: "on_hold",
      hold_reason: "waiting_parts",
    }));
    t.loop.touch();
    expect(t.loop.state.pending).toBe(1);
    await settle([t, m]);
    expect(retried.payload).toMatchObject({ status: "on_hold", hold_reason: "waiting_parts" });
    expect(r.authority.store.get("work_order", id)?.fields.status).toBe("on_hold");
    expectConverged(r, [m, t]);
    // discard path: an operator may not edit a work order that is not assigned to them
    const o = await r.peer(actor("o", "operator", [SITE_1]), 3);
    await o.node.localWrite({
      entity: "work_order",
      entity_id: id,
      kind: "update",
      payload: { title: "no" },
    });
    await o.loop.syncNow();
    expect(o.node.attention().map((i) => i.reason)).toEqual([
      "operator may only update work orders assigned to them or they help on",
    ]);
    await o.node.discard(o.node.attention()[0]?.op.op_id ?? "");
    expect(o.node.attention()).toEqual([]);
  });

  it("(7) the push response is lost: the round fails, the op stays, the retry confirms it once", async () => {
    const r = await rig(700);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const logBefore = r.authority.log.length;
    await m.node.localWrite({ ...WO, payload: wo("pump") });
    m.flags.drop = true;
    await expect(m.loop.syncNow()).rejects.toThrow("Failed to fetch");
    expect(m.loop.state.lastError).toBe("Failed to fetch");
    expect(r.authority.log).toHaveLength(logBefore + 1);
    expect(m.node.pendingOps()).toHaveLength(1);
    m.flags.drop = false;
    const out = await m.loop.syncNow();
    expect(out.pushed).toBe(1);
    expect(r.authority.log).toHaveLength(logBefore + 1);
    expect(m.node.pendingOps()).toEqual([]);
    expect(m.loop.state.lastError).toBeNull();
    const numbers = m.node
      .view()
      .states()
      .filter((s) => s.entity === "work_order")
      .map((s) => s.fields.number);
    expect(numbers).toHaveLength(1);
    expect(numbers[0]).toMatch(/^WO-/);
  });

  it("(5) the server was restored to an older snapshot: the loop recovers and bootstraps again", async () => {
    const r = await rig(500);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const snapshot = r.authority.snapshot();
    const created = await m.node.localWrite({ ...WO, payload: wo("after snapshot") });
    await settle([m]);
    const restored = await restoreStand(r.stand, snapshot, { seed: 9 });
    expect(restored.authority.store.get("work_order", created.entity_id)).toBeUndefined();
    // the same node now talks to the restored server
    const transport = new InProcessTransport(restored.authority, m.node.node_id, {
      personId: m.actor.actor_id,
    });
    const loop = new SyncLoop({ node: m.node, transport, timerMs: 0, now: () => r.clock.now() });
    await m.node.localWrite({
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: created.entity_id, body: "during the outage" },
    });
    const out = await loop.syncNow();
    expect(out.recovered?.restored).toBe(1);
    expect(out.recovered?.revalidated.accepted).toBe(1);
    expect(loop.state.lastRecovery).toBe(out.recovered);
    expect(m.node.epoch).toBe(restored.authority.epoch);
    expect(m.node.pendingOps()).toEqual([]);
    expect(restored.authority.store.get("work_order", created.entity_id)?.fields.title).toBe(
      "after snapshot",
    );
    expect(
      restored.authority.store.states().some((s) => s.fields.body === "during the outage"),
    ).toBe(true);
  });

  it("start/stop: polling while no live channel is up, off when stopped", async () => {
    const r = await rig(950);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const seen: string[] = [];
    m.loop.subscribe(() => seen.push(m.loop.state.live));
    expect(m.loop.state.live).toBe("off");
    m.loop.start();
    expect(m.loop.state.live).toBe("polling");
    await m.loop.syncNow();
    m.loop.stop();
    expect(m.loop.state.live).toBe("off");
    expect(seen).toContain("polling");
    // a live factory that cannot open anything (no token, no socket) also ends in polling
    const loop = new SyncLoop({
      node: m.node,
      transport: m.transport,
      timerMs: 0,
      live: () => null,
    });
    loop.start();
    expect(loop.state.live).toBe("polling");
    loop.stop();
  });

  it("reports 401 through onUnauthorized and coalesces concurrent rounds", async () => {
    const r = await rig(900);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    let unauthorized = 0;
    r.authority.revokeNode(m.node.node_id);
    const loop = new SyncLoop({
      node: m.node,
      transport: m.transport,
      timerMs: 0,
      onUnauthorized: () => {
        unauthorized++;
      },
    });
    const a = loop.syncNow();
    const b = loop.syncNow();
    const c = loop.syncNow();
    expect(b).toBe(c); // queued rounds are shared
    await expect(a).rejects.toThrow("node_revoked");
    await expect(b).rejects.toThrow("node_revoked");
    expect(loop.state.lastError).toBe("node_revoked");
    // 403 is not 401: the token may still be fine; the UI shows the error
    expect(unauthorized).toBe(0);
  });

  it("426 client_too_old stops the loop and reports the server's minimum (tails §7)", async () => {
    const r = await rig(426);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const minimums: string[] = [];
    const loop = new SyncLoop({
      node: m.node,
      transport: m.transport,
      timerMs: 0,
      onClientTooOld: (min) => minimums.push(min),
    });
    loop.start();
    expect(loop.state.live).toBe("polling");
    await m.node.localWrite({ ...WO, payload: wo("stays queued") });
    m.flags.minClientVersion = "99.0.0";
    await expect(loop.syncNow()).rejects.toThrow("client_too_old");
    expect(loop.state.lastError).toBe("client_too_old");
    expect(minimums).toEqual(["99.0.0"]);
    expect(loop.state.live).toBe("off"); // stopped itself
    expect(m.node.pendingOps()).toHaveLength(1); // nothing lost
    // a server whose minimum this app meets is not an update
    m.flags.minClientVersion = "0.0.1";
    const out = await loop.syncNow();
    expect(out.pushed).toBe(1);
    expect(loop.state.lastError).toBeNull();
  });

  it("409 log_pruned on pull bootstraps like cursor_unknown (tails §11)", async () => {
    const r = await rig(1100);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const t = await r.peer(actor("t", "technician", [SITE_1]), 2);
    await m.node.localWrite({ ...WO, payload: wo("before the floor") });
    await settle([m, t]);
    // the server pruned its log past the technician's position
    await m.node.localWrite({ ...WO, payload: wo("after the floor") });
    await settle([m]);
    t.flags.logFloor = r.authority.log.length + 1;
    const out = await t.loop.syncNow();
    expect(out.pulled).toBe(false);
    expect(out.bootstrapped).toBe(true);
    expect(t.loop.state.lastError).toBeNull();
    expectConverged(r, [m, t]);
    const titles = t.node
      .view()
      .states()
      .filter((s) => s.entity === "work_order")
      .map((s) => s.fields.title)
      .sort();
    expect(titles).toEqual(["after the floor", "before the floor"]);
  });

  // Contracts §34 — the import that waited for good: every round passed, none of the 281 ops
  // was ever confirmed. The session belonged to another node (a fresh database under an old
  // token) and the server refused each op as `node_mismatch` without a receipt, which the loop
  // never read.
  it("(§34) a session made for another node: the round fails with node_mismatch, the ops stay, onNodeRejected is told", async () => {
    const r = await rig(3400);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    // The same person on a fresh database: a new node identity, the old session (m's transport).
    const fresh = await PersistentClientNode.open({
      db: new MemoryClientDb(),
      policies: schemaRegistry(),
      clock: r.clock,
      random: mulberry32(2).next,
    });
    await fresh.signIn(m.actor.actor_id);
    const rejected: string[] = [];
    const loop = new SyncLoop({
      node: fresh,
      transport: m.transport,
      timerMs: 0,
      now: () => r.clock.now(),
      onNodeRejected: (reason) => rejected.push(reason),
    });
    await loop.syncNow(); // the bootstrap works: the session itself is fine
    expect(loop.state.lastError).toBeNull();
    await fresh.localWrite({ ...WO, payload: wo("imported 1") });
    await fresh.localWrite({ ...WO, payload: wo("imported 2") });
    const logBefore = r.authority.log.length;

    await expect(loop.syncNow()).rejects.toThrow("node_mismatch");
    expect(loop.state.lastError).toBe("node_mismatch");
    expect(loop.state.lastPush).toMatchObject({
      sent: 2,
      accepted: 0,
      rejected: 2,
      receipts: 0,
      unlogged: { node_mismatch: 2 },
    });
    expect(rejected).toEqual(["node_mismatch"]);
    // nothing was logged, nothing left the outbox, nothing needs attention: the node does
    expect(r.authority.log).toHaveLength(logBefore);
    expect(fresh.pendingOps()).toHaveLength(2);
    expect(fresh.attention()).toEqual([]);

    // Paired again (the session now names this node), the same ops go out and are confirmed.
    await m.transport.pair({
      code: "x",
      node: { node_id: fresh.node_id, public_key: fresh.keys.publicKeyB64, kind: "browser" },
    });
    const out = await loop.syncNow();
    expect(out.pushed).toBe(2);
    expect(loop.state.lastError).toBeNull();
    expect(loop.state.lastPush).toMatchObject({ sent: 2, accepted: 2, receipts: 2, unlogged: {} });
    expect(fresh.pendingOps()).toEqual([]);
    expect(r.authority.log).toHaveLength(logBefore + 2);
  });

  it("(§34) an op refused before the log (op_id_reused) leaves the outbox into Needs attention without a receipt", async () => {
    const r = await rig(3401);
    const m = await r.peer(actor("m", "manager", [SITE_1]), 1);
    const first = await m.node.localWrite({ ...WO, payload: wo("pump") });
    await m.loop.syncNow();
    expect(m.node.pendingOps()).toEqual([]);
    // The same op id with other content, signed by the node: the server refuses it for good.
    const { sig: _sig, ...unsigned } = first;
    const reused = await signOp(
      { ...unsigned, payload: { ...first.payload, title: "not the pump" } },
      m.node.keys.privateKey,
    );
    m.node.node.outboxes.get(m.actor.actor_id)?.pending.set(reused.op_id, reused);
    const fine = await m.node.localWrite({ ...WO, payload: wo("valve") });

    const out = await m.loop.syncNow();
    expect(out.pushed).toBe(2);
    expect(m.loop.state.lastError).toBeNull();
    expect(m.loop.state.lastPush).toMatchObject({
      sent: 2,
      accepted: 1,
      rejected: 1,
      receipts: 1,
      unlogged: { op_id_reused: 1 },
    });
    expect(m.node.pendingOps()).toEqual([]);
    const items = m.node.attention();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: "op_id_reused", receipt: null, status: "open" });
    expect(items[0]?.op.op_id).toBe(reused.op_id);
    expect(m.node.node.replica.get("work_order", fine.entity_id)?.fields.title).toBe("valve");
    // it is not in the outbox rows either, and Discard closes it
    expect((await m.node.db.outbox()).map((row) => row.op_id)).not.toContain(reused.op_id);
    await m.node.discard(reused.op_id);
    expect(m.node.attention()).toEqual([]);
  });

  // §126.3 as built: the bootstrap's 60 s budget is for the server building the snapshot, not for
  // reaching it. A round that would open with it (no epoch, nothing to send) asks with an empty push
  // first, which must be answered within the 10 s request timeout (sync-now-worst-case.test.ts).
  it("(§126.3) a first sync with nothing to send reaches the server with an empty push, then bootstraps", async () => {
    const r = await rig(3402);
    const push = vi.spyOn(InProcessTransport.prototype, "push");
    const bootstrap = vi.spyOn(InProcessTransport.prototype, "bootstrap");
    try {
      const m = await r.peer(actor("m", "manager", [SITE_1]), 1); // its first sync
      expect(push.mock.calls).toEqual([[null, []]]);
      expect(bootstrap).toHaveBeenCalledTimes(1);
      expect(push.mock.invocationCallOrder[0]).toBeLessThan(
        bootstrap.mock.invocationCallOrder[0] ?? 0,
      );
      expect(m.node.epoch).toBe(r.authority.epoch);
      expect(m.loop.state).toMatchObject({ lastError: null, lastPush: null });

      // with an epoch, a round with nothing to send is one pull: no push, no bootstrap
      await m.loop.syncNow();
      expect(push).toHaveBeenCalledTimes(1);
      expect(bootstrap).toHaveBeenCalledTimes(1);
    } finally {
      push.mockRestore();
      bootstrap.mockRestore();
    }
  });
});
