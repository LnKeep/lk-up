// Retention floor (plan 5.2, docs/PHASE1_CONTRACTS.md §11): an authority rebuilt from
// `loadFloor(snapshot at k)` plus `loadLog(tail after k)` must be indistinguishable from one that
// replayed the whole log — same state, counters, pull and bootstrap answers (modulo cursors and
// the receipts that were pruned with the log). The random op sequences come from the simulator
// over the real matrix of @lkup/schema.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Authority, AuthorityError, type LogFloor, type PullResult } from "./authority.ts";
import type { AcceptedOp } from "./op.ts";
import { mulberry32 } from "./prng.ts";
import { run, THREE_NODES } from "./simulator/index.ts";
import { authorityOptions, createWo, createWorld, ManualClock, SITE_1 } from "./testkit.ts";

/** A fresh authority with the same key, epoch chain, nodes and actors as `source`, no log. */
async function fresh(source: Authority, seed: number): Promise<Authority> {
  const snap = source.snapshot();
  const a = new Authority(
    authorityOptions({
      instanceKey: source.instanceKey,
      clock: new ManualClock(),
      random: mulberry32(seed).next,
      epochs: snap.epochs,
    }),
  );
  for (const n of snap.nodes) await a.registerNode(n);
  for (const actor of snap.actors) a.setActor(actor);
  return a;
}

async function replay(source: Authority, ops: readonly AcceptedOp[], seed: number) {
  const a = await fresh(source, seed);
  await a.loadLog(ops);
  return a;
}

/** The floor row the server would write from `a` at `seq`: every record and the counters. */
function floorOf(a: Authority, seq: number): LogFloor {
  return { seq, states: a.store.snapshot(), counters: Object.fromEntries(a.counters) };
}

function withoutCursors(p: PullResult) {
  const { cursor: _c, base_cursor: _b, ...rest } = p;
  return rest;
}

/** Everything a client can observe agrees between `full` and `other`, whose floor is `k`. */
async function expectEquivalent(
  full: Authority,
  other: Authority,
  k: number,
  nodeIds: readonly string[],
): Promise<void> {
  expect(other.seq_high).toBe(full.seq_high);
  expect(other.floor_seq).toBe(k);
  expect(other.epoch).toBe(full.epoch);
  expect(other.store.snapshot()).toEqual(full.store.snapshot());
  expect([...other.counters].sort()).toEqual([...full.counters].sort());
  expect(other.log.map((e) => e.op.server_seq)).toEqual(
    full.log.map((e) => e.op.server_seq).filter((s) => s > k),
  );
  for (const node_id of nodeIds) {
    const ctx = { node_id };
    const bf = await full.bootstrap(ctx);
    const bo = await other.bootstrap(ctx);
    expect(bo.states).toEqual(bf.states);
    expect(bo.seq_high).toBe(bf.seq_high);
    // A node's own receipts below the floor went with the pruned entries.
    expect(bo.receipts).toEqual(bf.receipts.filter((r) => r.server_seq > k));
    const sinces = new Set([k, Math.floor((k + full.seq_high) / 2), full.seq_high]);
    for (const since of sinces) {
      const pf = await full.pull(since, ctx, bf.cursor);
      const po = await other.pull(since, ctx, bo.cursor);
      expect(withoutCursors(po)).toEqual(withoutCursors(pf));
    }
    // A node that never bootstrapped (cursor 0): `resend` depends on where each record's
    // history starts, which the floor must not distort.
    expect(withoutCursors(await other.pull(k, ctx, 0))).toEqual(
      withoutCursors(await full.pull(k, ctx, 0)),
    );
    if (k > 0) {
      await expect(other.pull(k - 1, ctx, bo.cursor)).rejects.toMatchObject({
        code: "log_pruned",
      });
      await expect(full.pull(k - 1, ctx, bf.cursor)).resolves.toBeDefined();
    }
  }
}

describe("log floor (retention, plan 5.2)", () => {
  it("loadFloor(snapshot at k) + loadLog(tail after k) equals a full replay, for every k", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
          ticks: fc.integer({ min: 3, max: 14 }),
          cut: fc.nat(),
        }),
        async ({ seed, ticks, cut }) => {
          const sim = await run({
            seed,
            nodes: THREE_NODES,
            ticks,
            network: { delay: { min: 0, max: 1 }, drop: 0, duplicate: 0 },
            writeProbability: 0.7,
            pushProbability: 0.8,
            pullProbability: 0.8,
          });
          const source = sim.authority;
          const ops = source.log.map((e) => e.op);
          const k = cut % (ops.length + 1);
          const nodeIds = sim.nodes.map((n) => n.client.node_id);
          const full = await replay(source, ops, 1);

          // (a) the floor as the state at k exactly, then the tail
          const atK = await replay(source, ops.slice(0, k), 2);
          const floored = await fresh(source, 3);
          floored.loadFloor(floorOf(atK, k));
          await floored.loadLog(ops.slice(k));
          await expectEquivalent(full, floored, k, nodeIds);

          // (b) the floor as the server writes it: the state at the moment of pruning, which
          // already contains the tail's effects; replaying the tail over it is a no-op
          const flooredNow = await fresh(source, 4);
          flooredNow.loadFloor(floorOf(full, k));
          await flooredNow.loadLog(ops.slice(k));
          await expectEquivalent(full, flooredNow, k, nodeIds);

          // (c) the live prune, without a restart
          const pruned = await replay(source, ops, 5);
          const dropped = pruned.pruneLog(k);
          expect(dropped).toBe(k);
          await expectEquivalent(full, pruned, k, nodeIds);
        },
      ),
      { numRuns: 12 },
    );
  }, 120_000);

  it("guards its order, keeps numbering, and a pruned op is no longer idempotent", async () => {
    const w = await createWorld(7);
    const first = await createWo(w, w.manager);
    await createWo(w, w.manager);
    const update = await w.manager.op("work_order", first.id, "update", { title: "belt" });
    const pushed = await w.authority.push([update], { node_id: w.manager.node_id });
    expect(pushed.accepted).toEqual([update.op_id]);
    const seqHigh = w.authority.seq_high;
    const before = w.authority.store.snapshot();

    // loadFloor after loadLog is a programming error; a tail with a gap is refused.
    const late = await replay(
      w.authority,
      w.authority.log.map((e) => e.op),
      11,
    );
    expect(() => late.loadFloor(floorOf(w.authority, seqHigh))).toThrow(/before loadLog/);
    const gap = await fresh(w.authority, 12);
    gap.loadFloor(floorOf(w.authority, seqHigh - 2));
    await expect(gap.loadLog(w.authority.log.slice(-1).map((e) => e.op))).rejects.toThrow(/gap/);
    expect(() => gap.pruneLog(seqHigh)).toThrow(/outside/);

    // A restart from the floor alone (everything pruned) continues the numbering.
    const restarted = await fresh(w.authority, 13);
    restarted.loadFloor(floorOf(w.authority, seqHigh));
    await restarted.loadLog([]);
    expect(restarted.seq_high).toBe(seqHigh);
    expect(restarted.store.snapshot()).toEqual(before);
    const third = await w.manager.op("work_order", w.manager.newId(), "create", {
      title: "pump",
      status: "open",
      site_id: SITE_1,
    });
    const res = await restarted.push([third], { node_id: w.manager.node_id });
    expect(res.receipts[0]?.result.assigned?.number).toBe("WO-3");
    expect(res.seq_high).toBe(seqHigh + 1);

    // The live prune drops the receipts; the same update pushed again is a new entry.
    expect(w.authority.pruneLog(seqHigh)).toBe(seqHigh);
    expect(w.authority.log).toEqual([]);
    expect(w.authority.receiptOf(update.op_id)).toBeUndefined();
    const again = await w.authority.push([update], { node_id: w.manager.node_id });
    expect(again.accepted).toEqual([update.op_id]);
    expect(again.receipts[0]?.server_seq).toBe(seqHigh + 1);
    expect(w.authority.store.snapshot()).toEqual(before);
    await expect(
      w.authority.pull(seqHigh - 1, { node_id: w.manager.node_id }, 0),
    ).rejects.toBeInstanceOf(AuthorityError);
  });
});
