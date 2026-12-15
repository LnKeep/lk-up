import { describe, expect, it } from "vitest";
import {
  Authority,
  type AuthorityHooks,
  type AuthoritySnapshot,
  type HeldOp,
  type RecoverPayload,
} from "./authority.ts";
import { bytesToBase64, generateKeyPair } from "./crypto.ts";
import type { AcceptedOp, Op } from "./op.ts";
import { mulberry32 } from "./prng.ts";
import {
  authorityOptions,
  createWo,
  createWorld,
  enrol,
  SITE_1,
  type TestNode,
  type World,
} from "./testkit.ts";

/** What a client holds after pulling everything: ops paired with their receipts. */
async function heldByPull(w: World, node: TestNode): Promise<HeldOp[]> {
  const pull = await w.authority.pull(0, { node_id: node.node_id });
  const receipts = new Map(pull.receipts.map((r) => [r.op_id, r]));
  const held: HeldOp[] = [];
  for (const op of pull.ops) {
    const receipt = receipts.get(op.op_id);
    if (receipt) held.push({ op, receipt });
  }
  // rejected own ops come as receipts only; the node still holds the op itself
  for (const r of pull.receipts) {
    if (!held.some((h) => h.op.op_id === r.op_id)) {
      const entry = w.authority.log.find((e) => e.op.op_id === r.op_id);
      if (entry) held.push({ op: entry.op, receipt: r });
    }
  }
  return held;
}

function restoreOpts(w: World, hooks?: AuthorityHooks) {
  return authorityOptions({
    instanceKey: w.authority.instanceKey,
    clock: w.clock,
    random: mulberry32(999).next,
    hooks,
  });
}

/** The snapshot a backup taken at `seq` would contain: state rebuilt from the first `seq` ops. */
function snapshotAt(w: World, seq: number, counter: number): AuthoritySnapshot {
  const full = w.authority.snapshot();
  const log = full.log.filter((e) => e.op.server_seq <= seq);
  const tmp = new Authority(restoreOpts(w));
  for (const e of log) if (e.op.result.status === "accepted") tmp.store.apply(e.op);
  return {
    ...full,
    seq_high: seq,
    log,
    states: tmp.store.snapshot(),
    counters: [["work_order_number", counter]],
  };
}

interface Prepared {
  w: World;
  /** Sequence number of the world's last setup op; the eight ops below follow it. */
  base: number;
  wo1: string;
  wo2: string;
  wo3: string;
  rejectedOp: Op;
  blobOp: Op;
}

/**
 * Eight logged ops after the world's own: base+1..3 before a snapshot boundary at base+3,
 * base+7 rejected, base+8 an attachment that references a blob.
 */
async function prepare(seed = 5): Promise<Prepared> {
  const w = await createWorld(seed);
  const base = w.authority.seq_high;
  const { id: wo1 } = await createWo(w, w.manager); // +1, WO-1
  const start = await w.technician.op("work_order", wo1, "update", { status: "in_progress" });
  await w.authority.push([start], { node_id: w.technician.node_id }); // +2
  w.clock.advance(1000);
  const c1 = await w.manager.op("comment", w.manager.newId(), "append", {
    entity: "work_order",
    entity_id: wo1,
    body: "before snapshot",
  });
  await w.authority.push([c1], { node_id: w.manager.node_id }); // +3

  const { id: wo2 } = await createWo(w, w.manager); // +4, WO-2
  const prio = await w.manager.op("work_order", wo1, "update", { priority: "low" });
  await w.authority.push([prio], { node_id: w.manager.node_id }); // +5
  w.clock.advance(1000);
  const { id: wo3 } = await createWo(w, w.manager, { assignee_id: w.operator.actor.actor_id }); // +6, WO-3
  const rejectedOp = await w.manager.op("work_order", wo1, "update", { status: "closed" });
  await w.authority.push([rejectedOp], { node_id: w.manager.node_id }); // +7, rejected
  w.clock.advance(1000);
  const blobOp = await w.manager.op("attachment_link", w.manager.newId(), "append", {
    blob_sha: "a".repeat(64),
    entity: "work_order",
    entity_id: wo3,
    kind: "photo",
  });
  await w.authority.push([blobOp], { node_id: w.manager.node_id }); // +8
  w.clock.advance(1000);
  return { w, base, wo1, wo2, wo3, rejectedOp, blobOp };
}

describe("restore without journal + recover (plan 5.2 layer 2, scenario 5)", () => {
  it("replays accepted ops in the original server order with the original numbers, revalidates unsent ops, reports gaps", async () => {
    const p = await prepare();
    const { w, base } = p;
    const managerHeld = await heldByPull(w, w.manager);
    const sideEffects: AcceptedOp[] = [];
    // snapshot taken at base+3; everything after is lost with the disk
    const restored = await Authority.restoreFrom(
      snapshotAt(w, base + 3, 1),
      restoreOpts(w, { onAccepted: (op) => sideEffects.push(op) }),
    );
    const oldEpoch = w.authority.epoch;
    expect(restored.epochs.map((e) => e.restored_from_epoch)).toEqual([null, oldEpoch]);
    expect(restored.epochs[1]?.restored_seq).toBe(base + 3);
    expect(restored.epoch).not.toBe(oldEpoch);
    expect(restored.seq_high).toBe(0);
    expect(restored.store.get("work_order", p.wo2)).toBeUndefined();

    // The manager's device did not hold base+5 (say it missed that pull): a gap.
    const held = managerHeld.filter((h) => h.receipt.server_seq !== base + 5);
    // Plus one op written offline after the crash, never pushed anywhere.
    const unsent = await w.manager.op("work_order", p.wo2, "update", { title: "renamed offline" });
    const payload: RecoverPayload = {
      node_id: w.manager.node_id,
      held: [...held].reverse(), // arbitrary order on the wire
      outbox: [unsent],
    };
    const report = await restored.recover(payload);
    // accepted after base+3 and held: +4, +6, +8 (+5 missing, +7 was rejected)
    expect(report.restored).toBe(3);
    expect(report.already_present).toBe(base + 3); // everything up to the snapshot
    // +7 (closed from in_progress) is still invalid; the unsent rename is accepted
    expect(report.revalidated).toEqual({ accepted: 1, rejected: 1 });
    expect(report.rejected).toEqual([
      { op_id: p.rejectedOp.op_id, reason: "transition in_progress -> closed is not allowed" },
    ]);
    // +7 is a verified rejection (evidence), +5 is the only hole
    expect(report.known_gaps).toEqual({
      count: 1,
      ranges: [{ epoch_id: oldEpoch, from_seq: base + 5, to_seq: base + 5 }],
    });
    expect(report.missing_blobs).toEqual(["a".repeat(64)]);
    expect(sideEffects).toEqual([]); // suppressed while recovering
    // the admin's readout: +4, +6, +7 (evidence) and +8 are back, +8 the highest
    expect(restored.recoveredFrom(oldEpoch)).toEqual({ count: 4, highest: base + 8 });
    expect(restored.recoveredFrom(restored.epoch)).toEqual({ count: 0, highest: null });

    // original order: new seq 1,2,3 carry old +4, +6, +8 in that order, numbers unchanged
    const replayed = restored.log.slice(0, 3).map((e) => e.op);
    expect(replayed.map((o) => o.entity_id)).toEqual([p.wo2, p.wo3, p.blobOp.entity_id]);
    expect(replayed.map((o) => o.server_seq)).toEqual([1, 2, 3]);
    expect(restored.store.get("work_order", p.wo2)?.fields.number).toBe("WO-2");
    expect(restored.store.get("work_order", p.wo3)?.fields.number).toBe("WO-3");
    expect(restored.counters.get("work_order_number")).toBe(3);

    // a second device that does hold +5 closes the gap; an op it relays for another node is
    // validated as that node's op (signature checked against the author's key)
    const techHeld = await heldByPull(w, w.technician);
    const relayed = await w.operator.op("work_order", p.wo2, "update", { title: "not allowed" });
    const second = await restored.recover({
      node_id: w.technician.node_id,
      held: techHeld,
      outbox: [relayed],
    });
    expect(second.restored).toBe(1);
    expect(second.known_gaps).toEqual({ count: 0, ranges: [] });
    expect(restored.recoveredFrom(oldEpoch)).toEqual({ count: 5, highest: base + 8 });
    expect(second.rejected).toEqual([
      {
        op_id: relayed.op_id,
        reason: "operator may only update work orders assigned to them or they help on",
      },
    ]);

    // final state equals the old authority's once the same unsent op is applied there too
    await w.authority.push([unsent], { node_id: w.manager.node_id });
    expect(restored.store.snapshot()).toEqual(w.authority.store.snapshot());

    // the next work order continues the sequence, and side effects resume
    const { id: wo4 } = await createWo({ ...w, authority: restored }, w.manager);
    expect(restored.store.get("work_order", wo4)?.fields.number).toBe("WO-4");
    expect(sideEffects.map((o) => o.entity_id)).toEqual([wo4]);

    // recover is idempotent: the same payload again restores nothing new
    const again = await restored.recover(payload);
    expect(again.restored).toBe(0);
    expect(again.revalidated.accepted).toBe(0);
    expect(again.known_gaps.count).toBe(0); // the technician closed the gap above
  });

  it("scenario 8: a mix of accepted, rejected, tampered, foreign, already-present and unsent ops", async () => {
    const p = await prepare(8);
    const { w, base } = p;
    // restore from a snapshot at base+6: +7 (rejected) and +8 (accepted) are lost
    const restored = await Authority.restoreFrom(snapshotAt(w, base + 6, 3), restoreOpts(w));

    const held = await heldByPull(w, w.manager);
    const accepted8 = held.find((h) => h.receipt.server_seq === base + 8);
    const rejected7 = held.find((h) => h.receipt.server_seq === base + 7);
    const present4 = held.find((h) => h.receipt.server_seq === base + 4);
    if (!accepted8 || !rejected7 || !present4) throw new Error("fixture");
    // tampered: a modified copy under a new op_id, carrying someone else's receipt
    const tampered: HeldOp = {
      op: {
        ...accepted8.op,
        op_id: w.manager.newId(),
        payload: { ...accepted8.op.payload, kind: "document" },
      },
      receipt: accepted8.receipt,
    };
    // foreign: a receipt whose signature does not verify with our instance key
    const foreign: HeldOp = {
      op: present4.op,
      receipt: { ...present4.receipt, sig: bytesToBase64(new Uint8Array(64)) },
    };
    const unsentOk = await w.manager.op("comment", w.manager.newId(), "append", {
      entity: "work_order",
      entity_id: p.wo1,
      body: "written offline",
    });
    const report = await restored.recover({
      node_id: w.manager.node_id,
      held: [present4, rejected7, tampered, accepted8, foreign],
      outbox: [unsentOk],
    });
    expect(report.restored).toBe(1); // +8
    expect(report.already_present).toBe(2); // present4 (inside the snapshot) and its foreign copy
    // revalidated: rejected7 (still invalid), tampered (bad signature), unsentOk (accepted)
    expect(report.revalidated).toEqual({ accepted: 1, rejected: 2 });
    expect(report.rejected.map((r) => r.reason).sort()).toEqual(
      ["bad_signature", "transition in_progress -> closed is not allowed"].sort(),
    );
    // +7 was a verified rejection: evidence, not a gap
    expect(report.known_gaps).toEqual({ count: 0, ranges: [] });
    expect(restored.store.get("attachment_link", p.blobOp.entity_id)?.fields.kind).toBe("photo");
    expect(restored.store.get("comment", unsentOk.entity_id)).toBeDefined();
    expect(restored.store.get("attachment_link", tampered.op.entity_id)?.fields.kind).toBe("photo");
  });

  it("without the instance key every held op degrades to unsent and goes through validation", async () => {
    const p = await prepare(9);
    const { w, base } = p;
    const restored = await Authority.restoreFrom(snapshotAt(w, base + 3, 1), {
      ...restoreOpts(w),
      instanceKey: await generateKeyPair(),
    });
    const held = await heldByPull(w, w.manager);
    const report = await restored.recover({ node_id: w.manager.node_id, held, outbox: [] });
    expect(report.restored).toBe(0);
    expect(report.already_present).toBe(base + 3); // everything up to the snapshot
    expect(report.revalidated).toEqual({ accepted: 4, rejected: 1 });
    expect(report.known_gaps.count).toBe(0); // nothing verifiable: no evidence of any range
    // numbers may be re-issued in arrival order; the counter stays dense
    expect(restored.counters.get("work_order_number")).toBe(3);
  });

  it("walks a chain of two restores: a client from the first epoch recovers into the third", async () => {
    const p = await prepare(10);
    const { w, base } = p;
    const r1 = await Authority.restoreFrom(snapshotAt(w, base + 6, 3), restoreOpts(w));
    // r1 is snapshotted at once, then accepts one op that nobody else ever holds, then dies too
    const r1Snapshot = r1.snapshot();
    const extra = await w.manager.op("asset", w.manager.newId(), "create", {
      name: "press",
      site_id: SITE_1,
    });
    await r1.push([extra], { node_id: w.manager.node_id });
    const r2 = await Authority.restoreFrom(r1Snapshot, restoreOpts(w));
    expect(r2.epochs).toHaveLength(3);
    expect(r2.epochs.map((e) => e.restored_seq)).toEqual([null, base + 6, 0]);
    const held = await heldByPull(w, w.manager);
    const report = await r2.recover({ node_id: w.manager.node_id, held, outbox: [] });
    // first epoch: +7 rejected (evidence), +8 accepted -> 1 restored; r1's op is gone
    expect(report.restored).toBe(1);
    expect(report.known_gaps).toEqual({ count: 0, ranges: [] });
    expect(r2.store.get("attachment_link", p.blobOp.entity_id)).toBeDefined();
    expect(r2.store.get("asset", extra.entity_id)).toBeUndefined();
  });
});

describe("enrol helper", () => {
  it("registers node and actor, with the person and memberships in state, idempotently", async () => {
    const w = await createWorld(2);
    const logged = w.authority.log.length;
    expect(w.authority.getNode(w.operator.node_id)?.actor_id).toBe(w.operator.actor.actor_id);
    await enrol(w, w.operator);
    expect(w.authority.log).toHaveLength(logged); // nothing to add the second time
    expect(w.authority.getActor(w.operator.actor.actor_id)?.role).toBe("operator");
    expect(w.authority.store.get("person", w.operator.actor.actor_id)).toBeDefined();
    const memberships = [...w.authority.store.scan("membership")].filter(
      (m) => m.fields.person_id === w.operator.actor.actor_id,
    );
    expect(memberships.map((m) => m.fields.site_id)).toEqual([SITE_1]);
  });
});
