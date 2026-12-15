// Property test of the log follower (contracts §116; CLAUDE.md: the sync core has property tests):
// random histories over an in-memory authority on the real matrix and a SQLite database for the
// cursors — pushes of loud accepted ops, rejected entries, holds (`holdSideEffects`), recoveries
// (`/sync/recover`), passes with cursor-write faults (a crash between a consumer's effect and its
// cursor) and consumers that throw, restarts, snapshots and restores of an older snapshot (with and
// without the journal), and retention moving the log floor past the cursors.
//
// Two consumers follow, one of each kind, and after the history is drained:
//  - an `apply` consumer's rows are exactly the snapshot's rows plus the loud accepted ops of the
//    current history that retention did not take first, each once, in seq order;
//  - a `handle` consumer was handed at least those, and never a rejected or a quiet op;
//  - a cursor never goes back within an epoch, and is in memory what it is on disk after every step;
//  - the last gap is the one the history last caused.
// A restart takes a quiet op that was not followed yet as loud (Decision 16, pinned in
// `log-follower.test.ts`); the generator drains such ops before a restart, so the oracle is the
// section's own: "exactly the accepted ops pushed outside holds".

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createFollowWorld,
  cursorOf,
  DerivedHandle,
  type FollowWorld,
  faultStats,
  SeenApply,
  type Snapshot,
  seenRows,
} from "./log-follower-testkit.ts";

const PROPERTY_TIMEOUT_MS = 180_000;
const NUM_RUNS = 150;

type Act =
  | { k: "push"; n: number; edits: number }
  | { k: "rejected" }
  | { k: "hold"; n: number }
  | { k: "recover"; n: number }
  | { k: "pass" }
  | { k: "fault"; n: number }
  | { k: "boom"; who: "seen" | "handled" }
  | { k: "restart" }
  | { k: "snapshot" }
  | { k: "restore"; journal: boolean }
  | { k: "prune"; frac: number }
  | { k: "drain" };

const arbPush = fc.record({
  k: fc.constant("push" as const),
  n: fc.integer({ min: 1, max: 4 }),
  edits: fc.integer({ min: 0, max: 2 }),
});
const arbHold = fc.record({ k: fc.constant("hold" as const), n: fc.integer({ min: 1, max: 3 }) });
const arbRecover = fc.record({
  k: fc.constant("recover" as const),
  n: fc.integer({ min: 1, max: 2 }),
});
const arbFault = fc.record({ k: fc.constant("fault" as const), n: fc.integer({ min: 1, max: 2 }) });
const arbBoom = fc.record({
  k: fc.constant("boom" as const),
  who: fc.constantFrom("seen" as const, "handled" as const),
});
const arbRestore = fc.record({ k: fc.constant("restore" as const), journal: fc.boolean() });
const arbPrune = fc.record({
  k: fc.constant("prune" as const),
  frac: fc.double({ min: 0, max: 1, noNaN: true }),
});
const only = <K extends Act["k"]>(k: K) => fc.constant({ k } as Extract<Act, { k: K }>);

/**
 * The first part of a history: everything but retention. Snapshots and restores live here, because
 * a log that retention pruned is not snapshotted again (the harness keeps no floor in a snapshot).
 */
const arbMain: fc.Arbitrary<Act> = fc.oneof(
  { weight: 6, arbitrary: arbPush },
  { weight: 2, arbitrary: only("rejected") },
  { weight: 2, arbitrary: arbHold },
  { weight: 2, arbitrary: arbRecover },
  { weight: 6, arbitrary: only("pass") },
  { weight: 3, arbitrary: arbFault },
  { weight: 1, arbitrary: arbBoom },
  { weight: 2, arbitrary: only("restart") },
  { weight: 3, arbitrary: only("snapshot") },
  { weight: 3, arbitrary: arbRestore },
  { weight: 2, arbitrary: only("drain") },
);

/** The last part: retention moves the floor, with restarts and passes around it. */
const arbTail: fc.Arbitrary<Act> = fc.oneof(
  { weight: 4, arbitrary: arbPush },
  { weight: 1, arbitrary: only("rejected") },
  { weight: 1, arbitrary: arbHold },
  { weight: 3, arbitrary: only("pass") },
  { weight: 2, arbitrary: arbFault },
  { weight: 1, arbitrary: arbBoom },
  { weight: 2, arbitrary: only("restart") },
  { weight: 5, arbitrary: arbPrune },
  { weight: 1, arbitrary: only("drain") },
);

/**
 * What the generated histories exercised, summed over the runs: the test asserts that each of the
 * hard cases happened, so a generator that stops reaching them cannot leave it vacuously green.
 */
const coverage = {
  runs: 0,
  loudOps: 0,
  rejectedOps: 0,
  quietOps: 0,
  refusedCursorWrites: 0,
  consumerErrors: 0,
  restartsWithAWindow: 0,
  restores: 0,
  restoresWithATail: 0,
  restoresWithoutJournal: 0,
  prunesPastACursor: 0,
  opsLostToRetention: 0,
};

/** One op of the current history, as the oracle sees it. */
interface Seen {
  id: string;
  seq: number;
  accepted: boolean;
  quiet: boolean;
}

describe("log follower properties (contracts §116.1–116.5)", () => {
  it(
    "an apply consumer sees each loud accepted op exactly once, a handle consumer at least once and never a quiet one; cursors never go back; gaps are recorded",
    async () => {
      const refusedBefore = faultStats.refused;
      await fc.assert(
        fc.asyncProperty(
          fc.array(arbMain, { minLength: 3, maxLength: 20 }),
          fc.array(arbTail, { maxLength: 10 }),
          fc.integer({ min: 1, max: 1_000_000 }),
          fc.integer({ min: 1, max: 4 }),
          fc.integer({ min: 1, max: 4 }),
          async (main, tail, seed, applyBatch, handleBatch) => {
            const apply = new SeenApply("seen", applyBatch);
            const handle = new DerivedHandle("handled", handleBatch);
            const w = await createFollowWorld({ seed, consumers: () => [apply, handle] });
            try {
              await play(w, apply, handle, [...main, ...tail]);
            } finally {
              w.close();
            }
          },
        ),
        { numRuns: NUM_RUNS },
      );
      coverage.refusedCursorWrites = faultStats.refused - refusedBefore;
      // the histories reached every hard case (the counts are over all runs)
      expect(coverage.runs).toBeGreaterThanOrEqual(NUM_RUNS);
      for (const [what, n] of Object.entries(coverage)) {
        expect(n, `no generated history exercised: ${what}`).toBeGreaterThan(0);
      }
    },
    PROPERTY_TIMEOUT_MS,
  );
});

async function play(
  w: FollowWorld,
  apply: SeenApply,
  handle: DerivedHandle,
  plan: readonly Act[],
): Promise<void> {
  const names = ["seen", "handled"] as const;
  /** The ops committed in the current history (this authority's epoch lineage since the last restore). */
  let ops: Seen[] = [];
  /** Rows of the `seen` table when this database's history began (the snapshot's, or none). */
  let tableBase: string[] = [];
  /** Loud ops that retention took before a consumer reached them. */
  const lost: Record<(typeof names)[number], Set<string>> = {
    seen: new Set(),
    handled: new Set(),
  };
  /** Every op id that was loud when it was committed, in any history. */
  const everLoud = new Set<string>();
  /** The reason of the last gap each consumer must show; null = none yet. */
  const lastGap: Record<(typeof names)[number], string | null> = { seen: null, handled: null };
  /** Highest cursor seen per consumer and epoch. */
  const highest = new Map<string, number>();
  let snapshot: Snapshot | null = null;
  let restoredGap: null | { from: Record<string, number>; epoch: string; seq: number } = null;

  /** Records what an action committed. */
  const record = async (quiet: boolean, act: () => Promise<unknown>): Promise<void> => {
    const before = w.authority.seq_high;
    await act();
    for (const entry of w.authority.log) {
      const op = entry.op;
      if (op.server_seq <= before) continue;
      const accepted = op.result.status === "accepted";
      ops.push({ id: op.op_id, seq: op.server_seq, accepted, quiet });
      if (accepted && !quiet) everLoud.add(op.op_id);
      if (!accepted) coverage.rejectedOps += 1;
      else if (quiet) coverage.quietOps += 1;
      else coverage.loudOps += 1;
    }
  };

  coverage.runs += 1;
  const cursors = () => names.map((n) => cursorOf(w.db, n));
  const lag = () => names.map((n) => w.followers.status(n).lag);

  const checkCursors = (): void => {
    for (const name of names) {
      const row = cursorOf(w.db, name);
      const status = w.followers.status(name);
      expect(row, `cursor row of ${name}`).toBeDefined();
      // what the process knows is what the disk holds
      expect({ epoch: status.epoch, seq: status.seq }).toEqual({
        epoch: row?.epoch,
        seq: row?.seq,
      });
      expect(row?.epoch).toBe(w.authority.epoch);
      expect(row?.seq ?? -1).toBeLessThanOrEqual(w.authority.seq_high);
      const key = `${name}/${row?.epoch}`;
      const was = highest.get(key) ?? -1;
      expect(
        row?.seq ?? -1,
        `${name} cursor went back in epoch ${row?.epoch}`,
      ).toBeGreaterThanOrEqual(was);
      highest.set(key, row?.seq ?? -1);
    }
  };

  const drain = async (): Promise<void> => {
    w.db.failCursor = 0;
    apply.failNext = 0;
    handle.failNext = 0;
    for (let i = 0; i < 6 && lag().some((l) => l > 0); i++) await w.followers.runNow();
    expect(lag()).toEqual([0, 0]);
  };

  checkCursors();
  for (const step of plan) {
    switch (step.k) {
      case "push":
        await record(false, async () => {
          await w.pushWo(step.n);
          for (let i = 0; i < step.edits && w.lastWo; i++) await w.pushUpdate(w.lastWo);
        });
        break;
      case "rejected":
        await record(false, () => w.pushRejected());
        break;
      case "hold":
        await record(true, () => w.hold(() => w.pushWo(step.n)));
        break;
      case "recover":
        await record(true, async () => {
          const outbox = [];
          for (let i = 0; i < step.n; i++) outbox.push(await w.signWo());
          await w.recoverOutbox(outbox);
        });
        break;
      case "pass":
        await w.followers.runNow();
        break;
      case "fault":
        w.db.failCursor = step.n;
        break;
      case "boom":
        (step.who === "seen" ? apply : handle).failNext = 1;
        coverage.consumerErrors += 1;
        break;
      case "restart": {
        // A quiet op that no pass has passed over yet would be taken as loud (Decision 16): follow
        // it first, so the oracle stays "accepted ops pushed outside holds".
        const floor = Math.min(...cursors().map((c) => c?.seq ?? 0));
        if (ops.some((o) => o.accepted && o.quiet && o.seq > floor)) await drain();
        w.db.failCursor = 0;
        if (lag().some((l) => l > 0)) coverage.restartsWithAWindow += 1;
        await w.restart();
        break;
      }
      case "snapshot":
        if (!w.floor) snapshot = w.snapshot();
        break;
      case "restore": {
        if (!snapshot || snapshot.epoch !== w.authority.epoch || w.floor) break;
        const snap = snapshot;
        w.db.failCursor = 0;
        const from: Record<string, number> = {};
        for (const row of snap.rows.log_cursor) from[String(row.name)] = Number(row.seq);
        coverage.restores += 1;
        if (!step.journal) coverage.restoresWithoutJournal += 1;
        if (names.some((n) => (from[n] ?? 0) < snap.seq)) coverage.restoresWithATail += 1;
        await w.restore(snap, step.journal);
        // the new history: the snapshot's rows, and whatever the journal brought back (quiet)
        tableBase = snap.rows.seen.map((r) => String(r.op_id));
        ops = w.authority.log.map((e) => ({
          id: e.op.op_id,
          seq: e.op.server_seq,
          accepted: e.op.result.status === "accepted",
          quiet: true,
        }));
        lost.seen.clear();
        lost.handled.clear();
        lastGap.seen = "restore";
        lastGap.handled = "restore";
        restoredGap = { from, epoch: snap.epoch, seq: snap.seq };
        snapshot = null;
        break;
      }
      case "prune": {
        const floor = w.authority.floor_seq;
        const high = w.authority.seq_high;
        if (high <= floor) break;
        const cut = floor + 1 + Math.floor(step.frac * (high - floor - 1));
        for (const name of names) {
          const at = cursorOf(w.db, name)?.seq ?? 0;
          if (at < cut) lastGap[name] = "pruned";
          if (at < cut) coverage.prunesPastACursor += 1;
          for (const o of ops) {
            if (o.accepted && !o.quiet && o.seq > at && o.seq <= cut && !lost[name].has(o.id)) {
              lost[name].add(o.id);
              coverage.opsLostToRetention += 1;
            }
          }
        }
        await w.prune(cut);
        snapshot = null;
        break;
      }
      case "drain":
        await drain();
        break;
    }
    checkCursors();
  }

  // ----- the end: everything followed, then the oracle -----
  await drain();
  checkCursors();

  const loud = ops.filter((o) => o.accepted && !o.quiet).sort((a, b) => a.seq - b.seq);
  const expectedRows = [...tableBase, ...loud.filter((o) => !lost.seen.has(o.id)).map((o) => o.id)];
  const rows = seenRows(w.db);
  // exactly once, in seq order: the snapshot's rows, then the loud accepted ops of this history
  expect(rows.map((r) => r.op_id)).toEqual(expectedRows);
  expect(rows.slice(tableBase.length).map((r) => r.seq)).toEqual(
    [...rows.slice(tableBase.length).map((r) => r.seq)].sort((a, b) => a - b),
  );
  // nothing quiet and nothing rejected ever reached either consumer
  for (const id of rows.map((r) => r.op_id))
    expect(everLoud.has(id), `row ${id} was never loud`).toBe(true);
  for (const id of handle.effects)
    expect(everLoud.has(id), `handled ${id} was never loud`).toBe(true);
  // at least once for the handle consumer
  for (const o of loud) {
    if (!lost.handled.has(o.id))
      expect(handle.effects.has(o.id), `op ${o.id} never handled`).toBe(true);
  }
  // each call hands its ops in seq order, within one epoch
  for (const consumer of [apply, handle]) {
    for (const call of consumer.seqs) {
      expect(call.map((x) => x[0])).toEqual(call.map(() => call[0]?.[0]));
      const s = call.map((x) => x[1]);
      expect(s).toEqual([...s].sort((a, b) => a - b));
      expect(new Set(s).size).toBe(s.length);
    }
  }

  // the gaps
  for (const name of names) {
    const status = w.followers.status(name);
    expect(status.gap?.reason ?? null, `last gap of ${name}`).toBe(lastGap[name]);
    expect(status.last_error).toBeNull();
    if (lastGap[name] === "restore" && restoredGap) {
      expect(status.gap).toMatchObject({
        from_epoch: restoredGap.epoch,
        to_epoch: restoredGap.epoch,
        to_seq: restoredGap.seq,
        from_seq: Math.min((restoredGap.from[name] ?? 0) + 1, restoredGap.seq + 1),
      });
    }
  }
}
