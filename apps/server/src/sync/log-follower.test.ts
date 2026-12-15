// The log follower (contracts §116.1–116.5) over an in-memory authority on the real matrix and a
// migrated SQLite database: which entries are handed over (loud accepted ones only), the cursor
// and the two kinds of consumer, restart, restore of an older snapshot, the log floor, nudges and
// back-off. The property over random histories is in `log-follower.property.test.ts`; the runtime's
// wiring (holds, restore, reopen) in `log-follower.runtime.test.ts`.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FOLLOWER_BACKOFF_MAX_MS,
  FOLLOWER_BATCH,
  FOLLOWER_HANDLE_TIMEOUT_MS,
  FOLLOWER_IDLE_TIMEOUT_MS,
  type FollowerConsumer,
  FollowerError,
  LogFollowers,
} from "./log-follower.ts";
import {
  createFollowWorld,
  cursorOf,
  cursorRows,
  DerivedHandle,
  type FollowWorld,
  type FollowWorldOptions,
  newDb,
  SeenApply,
  seenRows,
} from "./log-follower-testkit.ts";

const worlds: FollowWorld[] = [];
async function world(
  consumers: () => FollowerConsumer[] = () => [new SeenApply()],
  opts: Partial<FollowWorldOptions> = {},
): Promise<FollowWorld> {
  const w = await createFollowWorld({ seed: 11, consumers, ...opts });
  worlds.push(w);
  return w;
}
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (w: FollowWorld) => seenRows(w.db).map((r) => r.op_id);

describe("the cursor of a new consumer (contracts §116.4)", () => {
  it("starts at seq_high: the history is not handed, what comes after is, in seq order", async () => {
    const w = await world();
    const start = w.authority.seq_high;
    expect(start).toBeGreaterThan(5); // the stand's setup ops are history
    expect(cursorOf(w.db, "seen")).toMatchObject({
      epoch: w.authority.epoch,
      seq: start,
      gap_reason: null,
    });
    expect(await w.followers.runNow()).toBe(0);

    const made = await w.pushWo(3);
    expect(await w.followers.runNow()).toBe(3);
    expect(ids(w)).toEqual(made);
    expect(seenRows(w.db).map((r) => r.seq)).toEqual([start + 1, start + 2, start + 3]);
    expect(cursorOf(w.db, "seen")).toMatchObject({ seq: start + 3, last_error: null });
    expect(w.followers.status("seen")).toEqual({
      epoch: w.authority.epoch,
      seq: start + 3,
      seq_high: start + 3,
      lag: 0,
      last_error: null,
      last_error_at: null,
      gap: null,
    });
    // nothing more to do: no second delivery
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual(made);
  });

  it("each consumer has its own row and cursor", async () => {
    const w = await world(() => [new SeenApply("alpha"), new DerivedHandle("beta")]);
    expect(cursorRows(w.db).map((r) => r.name)).toEqual(["alpha", "beta"]);
    await w.pushWo(2);
    await w.followers.runNow();
    expect(cursorRows(w.db).map((r) => r.seq)).toEqual([
      w.authority.seq_high,
      w.authority.seq_high,
    ]);
  });
});

describe("loud accepted ops only (contracts §116.2)", () => {
  it("never hands a rejected entry, a held op or a recovered one; the cursor moves past them", async () => {
    const w = await world();
    const rejected = await w.pushRejected();
    expect(w.authority.receiptOf(rejected)?.result.status).toBe("rejected");

    const held = await w.hold(async () => w.pushWo(2));
    // `/sync/recover` with a phone's outbox: re-validated, accepted, quiet
    const outbox = [await w.signWo(), await w.signWo()];
    await w.recoverOutbox(outbox);
    for (const op of outbox)
      expect(w.authority.receiptOf(op.op_id)?.result.status).toBe("accepted");
    for (const op of held) expect(w.authority.receiptOf(op)?.result.status).toBe("accepted");

    const loud = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual(loud);
    expect(cursorOf(w.db, "seen")?.seq).toBe(w.authority.seq_high);
    expect(w.followers.status("seen").lag).toBe(0);
  });

  it("hands what an earlier process committed and had not followed once (the stop or crash window), after a restart", async () => {
    const w = await world();
    const before = await w.pushWo(2);
    await w.followers.runNow();
    // committed, announced, never followed: the process stops here
    const window = await w.pushWo(3);
    await w.restart();
    expect(w.followers.status("seen").lag).toBe(3);
    expect(await w.followers.runNow()).toBe(3);
    expect(ids(w)).toEqual([...before, ...window]);
    // and not again after a second restart
    await w.restart();
    expect(await w.followers.runNow()).toBe(0);
    const after = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual([...before, ...window, ...after]);
  });

  it("a restart takes a quiet op that was not followed yet as loud (Decision 16: the marks are in memory)", async () => {
    const w = await world();
    const loud = await w.pushWo(1);
    const quiet = await w.hold(async () => w.pushWo(1));
    await w.restart();
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual([...loud, ...quiet]);
  });

  it("a quiet op that a pass has passed over stays quiet across a restart", async () => {
    const w = await world();
    await w.hold(async () => w.pushWo(2));
    await w.followers.runNow();
    await w.restart();
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual([]);
  });

  it("ops committed during a hold are quiet even when a pass runs after it ends", async () => {
    const w = await world();
    const a = await w.pushWo(1);
    const quiet = await w.hold(async () => {
      const q = await w.pushWo(1);
      expect(await w.followers.runNow()).toBe(0); // muted: nothing begins
      return q;
    });
    const b = await w.pushWo(1);
    expect(quiet).toHaveLength(1);
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual([...a, ...b]);
  });

  it("nothing runs while the followers are paused (a restore in progress)", async () => {
    const w = await world();
    const made = await w.pushWo(2);
    w.paused = true;
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual([]);
    w.paused = false;
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual(made);
  });
});

describe("the cursor, at least once (contracts §116.3)", () => {
  it("an apply whose cursor write throws leaves no rows; the next pass writes each op once", async () => {
    const w = await world();
    const start = w.authority.seq_high;
    const made = await w.pushWo(3);
    w.db.failCursor = 1;
    expect(await w.followers.runNow()).toBe(0);
    expect(w.db.refused).toBe(1);
    expect(ids(w)).toEqual([]); // the rows were rolled back with the cursor
    expect(cursorOf(w.db, "seen")?.seq).toBe(start);
    expect(w.followers.status("seen")).toMatchObject({
      seq: start,
      last_error: expect.stringContaining("disk I/O"),
    });
    expect(cursorOf(w.db, "seen")?.last_error).toContain("disk I/O");

    expect(await w.followers.runNow()).toBe(3);
    expect(ids(w)).toEqual(made);
    expect(seenRows(w.db).map((r) => r.n)).toEqual([1, 2, 3]);
    expect(cursorOf(w.db, "seen")).toMatchObject({
      seq: start + 3,
      last_error: null,
      last_error_at: null,
    });
    expect(w.followers.status("seen").last_error).toBeNull();
  });

  it("an apply that throws moves nothing; rows and cursor roll back together", async () => {
    const apply = new SeenApply();
    const w = await world(() => [apply]);
    const made = await w.pushWo(2);
    apply.failNext = 1;
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual([]);
    expect(w.followers.status("seen").last_error).toBe("consumer failed (injected)");
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual(made);
  });

  it("a handle whose cursor write fails after it resolved gets the same op ids again; its derived effect stays one", async () => {
    const handle = new DerivedHandle();
    const w = await world(() => [handle]);
    const start = w.authority.seq_high;
    const made = await w.pushWo(2);
    w.db.failCursor = 1;
    expect(await w.followers.runNow()).toBe(0);
    expect(handle.calls).toEqual([made]);
    expect(cursorOf(w.db, "handled")?.seq).toBe(start);

    expect(await w.followers.runNow()).toBe(2);
    expect(handle.calls).toEqual([made, made]); // the same ids again
    expect([...handle.effects]).toEqual(made); // idempotent by op id: still one effect each
    expect([...handle.times.values()]).toEqual([2, 2]);
    expect(cursorOf(w.db, "handled")?.seq).toBe(start + 2);
    expect(await w.followers.runNow()).toBe(0);
    expect(handle.calls).toHaveLength(2);
  });

  it("a handle that throws moves nothing and is handed the batch again", async () => {
    const handle = new DerivedHandle();
    const w = await world(() => [handle]);
    const made = await w.pushWo(2);
    handle.failNext = 1;
    await w.followers.runNow();
    expect(w.followers.status("handled").last_error).toBe("consumer failed (injected)");
    expect(await w.followers.runNow()).toBe(2);
    expect(handle.calls).toEqual([made, made]);
    expect(w.followers.status("handled").last_error).toBeNull();
  });

  it("a handle's cursor write is dropped when a restore swapped the file meanwhile", async () => {
    const handle = new DerivedHandle();
    const w = await world(() => [handle]);
    await w.pushWo(2);
    let release: () => void = () => {};
    handle.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pass = w.followers.runNow();
    await sleep(10); // the batch is in flight, awaiting its effect
    const oldDb = w.db;
    w.db = await newDb(); // a restore swapped the database
    w.followers.rebase();
    const rowAfterSwap = cursorOf(w.db, "handled");
    release();
    await pass;
    expect(cursorOf(w.db, "handled")).toEqual(rowAfterSwap); // nothing of the old batch was written
    expect(cursorOf(oldDb, "handled")?.seq).toBeLessThan(w.authority.seq_high);
    oldDb.close();
  });

  it("a stuck consumer does not hold the others, and a success clears its error", async () => {
    const stuck = new SeenApply("stuck");
    const fine = new DerivedHandle("fine");
    const w = await world(() => [stuck, fine]);
    const made = await w.pushWo(2);
    stuck.failNext = 1;
    await w.followers.runNow();
    expect(w.followers.status("stuck").last_error).not.toBeNull();
    expect(w.followers.status("fine")).toMatchObject({ lag: 0, last_error: null });
    expect([...fine.effects]).toEqual(made);
    await w.followers.runNow();
    expect(w.followers.status("stuck")).toMatchObject({ lag: 0, last_error: null });
    expect(cursorOf(w.db, "stuck")?.last_error).toBeNull();
    expect(seenRows(w.db).map((r) => r.op_id)).toEqual(made);
  });

  it("one pass reads seq_high once: ops a consumer's own handle commits wait for the next pass", async () => {
    let w: FollowWorld | undefined;
    const own: string[] = [];
    const handle = new DerivedHandle();
    const handleBase = handle.handle.bind(handle);
    handle.handle = async (ops) => {
      await handleBase(ops);
      if (own.length === 0 && w) own.push(...(await w.pushWo(1)));
    };
    w = await world(() => [handle]);
    const first = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(own).toHaveLength(1);
    expect(w.followers.status("handled").lag).toBe(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(handle.calls).toEqual([first, own]);
  });
});

describe("batches, passes, nudges (contracts §116.5)", () => {
  it("450 entries are three batches of at most 200, with rejected and quiet ones counted in them", async () => {
    const apply = new SeenApply();
    const w = await world(() => [apply]);
    await w.pushWo(450);
    expect(await w.followers.runNow()).toBe(450);
    expect(apply.calls.map((c) => c.length)).toEqual([FOLLOWER_BATCH, FOLLOWER_BATCH, 50]);
    expect(seenRows(w.db)).toHaveLength(450);

    const small = new SeenApply("small", 2);
    const w2 = await world(() => [small]);
    await w2.pushRejected();
    await w2.hold(async () => w2.pushWo(1));
    await w2.pushWo(3);
    expect(await w2.followers.runNow()).toBe(3);
    // five entries in batches of two: [rejected, quiet] hands nothing, [loud, loud], [loud]
    expect(small.calls.map((c) => c.length)).toEqual([2, 1]);
    expect(cursorOf(w2.db, "small")?.seq).toBe(w2.authority.seq_high);
  });

  it("25 nudges are one pass", async () => {
    const w = await world(() => [new SeenApply()], { intervalMs: 60_000 });
    w.followers.start();
    await sleep(20); // the nudge of start()
    const before = w.followers.passes;
    for (let i = 0; i < 25; i++) w.followers.nudge();
    await sleep(40);
    expect(w.followers.passes).toBe(before + 1);
    // an accepted op marks and nudges; it is handed without a call to runNow
    const made = await w.pushWo(1);
    await sleep(60);
    expect(ids(w)).toEqual(made);
    w.followers.stop();
    const stopped = w.followers.passes;
    w.followers.nudge();
    await sleep(30);
    expect(w.followers.passes).toBe(stopped); // stopped: no nudge, no timer
  });

  it("after stop() no pass begins, not even runNow(); start() lets them begin again", async () => {
    const w = await world();
    const made = await w.pushWo(2);
    w.followers.stop();
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual([]);
    w.followers.start();
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual(made);
  });

  it("intervalMs 0 means no timer and no nudge: only runNow follows", async () => {
    const w = await world();
    w.followers.start();
    const made = await w.pushWo(2);
    w.followers.nudge();
    await sleep(40);
    expect(w.followers.passes).toBe(0);
    expect(ids(w)).toEqual([]);
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w)).toEqual(made);
  });

  it("start() follows what was committed before it, and the timer goes on", async () => {
    const w = await world(() => [new SeenApply()], { intervalMs: 30 });
    const before = await w.pushWo(1); // committed with no nudge: the followers were not started
    expect(w.followers.passes).toBe(0);
    w.followers.start();
    await sleep(120);
    expect(ids(w)).toEqual(before);
    const after = await w.pushWo(1);
    await sleep(120);
    expect(ids(w)).toEqual([...before, ...after]);
  });

  it("runNow joins a pass that is waiting and runs after the one in flight; idle waits for both", async () => {
    const handle = new DerivedHandle();
    const w = await world(() => [handle]);
    await w.pushWo(1);
    let release: () => void = () => {};
    handle.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = w.followers.runNow();
    await sleep(10);
    const second = w.followers.runNow();
    expect(w.followers.runNow()).toBe(second); // one waiting pass at most
    let idle = false;
    const idling = w.followers.idle().then(() => {
      idle = true;
    });
    await sleep(20);
    expect(idle).toBe(false);
    release();
    expect(await first).toBe(1);
    expect(await second).toBe(0);
    await idling;
    expect(idle).toBe(true);
  });

  it("back-off: a failing consumer waits min(intervalMs × 2^k, 60 s), then a success clears it", async () => {
    const apply = new SeenApply();
    const w = await world(() => [apply], { intervalMs: 1000 }); // not started: runNow drives it
    await w.pushWo(1);
    apply.failNext = 2;

    await w.followers.runNow(); // error 1 → waits 2 s
    expect(apply.calls).toHaveLength(1);
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(1); // still waiting
    w.clock.advance(1999);
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(1);
    w.clock.advance(1);
    await w.followers.runNow(); // error 2 → waits 4 s
    expect(apply.calls).toHaveLength(2);
    w.clock.advance(3999);
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(2);
    w.clock.advance(1);
    expect(await w.followers.runNow()).toBe(1); // success
    expect(apply.calls).toHaveLength(3);
    expect(w.followers.status("seen")).toMatchObject({ lag: 0, last_error: null });

    // the count starts again: the next failure waits 2 s, not 8
    await w.pushWo(1);
    apply.failNext = 1;
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(4);
    w.clock.advance(2000);
    expect(await w.followers.runNow()).toBe(1);

    // and it is capped at 60 s
    await w.pushWo(1);
    apply.failNext = 1000;
    for (let k = 0; k < 12; k++) {
      await w.followers.runNow();
      w.clock.advance(FOLLOWER_BACKOFF_MAX_MS);
    }
    const tries = apply.calls.length;
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(tries + 1); // a 60 s wait is enough at k = 13
    w.clock.advance(FOLLOWER_BACKOFF_MAX_MS - 1);
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(tries + 1);
    w.clock.advance(1);
    await w.followers.runNow();
    expect(apply.calls).toHaveLength(tries + 2);
  });

  it("an error longer than 500 characters is cut", async () => {
    const apply = new SeenApply();
    apply.apply = () => {
      throw new Error("x".repeat(900));
    };
    const w = await world(() => [apply]);
    await w.pushWo(1);
    await w.followers.runNow();
    expect(w.followers.status("seen").last_error).toHaveLength(500);
    expect(cursorOf(w.db, "seen")?.last_error).toHaveLength(500);
  });
});

describe("a handle consumer that never settles (contracts §116.1, review S2)", () => {
  const never = (): Promise<void> => new Promise<void>(() => {});

  it("the batch fails after handleTimeoutMs: nothing moves, the back-off applies, the late answer writes nothing", async () => {
    const handle = new DerivedHandle("handled", undefined, 40);
    const w = await world(() => [handle], { intervalMs: 1000 });
    const start = w.authority.seq_high;
    const made = await w.pushWo(2);
    let late: () => void = () => {};
    handle.gate = new Promise<void>((resolve) => {
      late = resolve;
    });
    const t0 = Date.now();
    expect(await w.followers.runNow()).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30);
    expect(handle.calls).toEqual([made]);
    expect(cursorOf(w.db, "handled")?.seq).toBe(start);
    expect(w.followers.status("handled").last_error).toMatch(/handle_timeout/);
    expect(w.logs.some((l) => l.includes("handled") && l.includes("handle_timeout"))).toBe(true);
    // the consumer's back-off (intervalMs × 2) applies
    handle.gate = null;
    expect(await w.followers.runNow()).toBe(0);
    expect(handle.calls).toHaveLength(1);
    // the abandoned call answers at last: its batch is not written
    late();
    await sleep(10);
    expect(cursorOf(w.db, "handled")?.seq).toBe(start);
    w.clock.advance(2000);
    expect(await w.followers.runNow()).toBe(2);
    expect(handle.calls).toHaveLength(2);
    expect(cursorOf(w.db, "handled")?.seq).toBe(start + 2);
    expect(w.followers.status("handled").last_error).toBeNull();
  }, 5000);

  it("an abandoned call that rejects later is not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let reject: (err: Error) => void = () => {};
      const slow: FollowerConsumer = {
        name: "slow",
        handleTimeoutMs: 20,
        handle: () =>
          new Promise<void>((_, rej) => {
            reject = rej;
          }),
      };
      const w = await world(() => [slow]);
      await w.pushWo(1);
      await w.followers.runNow();
      reject(new Error("late failure"));
      await sleep(30);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 5000);

  it("the default is 60 s, and a consumer says its own with handleTimeoutMs", async () => {
    expect(FOLLOWER_HANDLE_TIMEOUT_MS).toBe(60_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = await world(() => [{ name: "wedged", handle: never }]);
      await w.pushWo(1);
      let outcome: number | null = null;
      const pass = w.followers.runNow().then((n) => {
        outcome = n;
      });
      await vi.advanceTimersByTimeAsync(FOLLOWER_HANDLE_TIMEOUT_MS - 1);
      expect(outcome).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await pass;
      expect(outcome).toBe(0);
      expect(w.followers.status("wedged").last_error).toMatch(/handle_timeout/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handleTimeoutMs is checked at registration", async () => {
    const w = await world();
    const fresh = () =>
      new LogFollowers({ authority: () => w.authority, db: () => w.db, intervalMs: 0 });
    const code = (ms: number): string => {
      try {
        fresh().register({ name: "x", handleTimeoutMs: ms, handle: never });
        return "ok";
      } catch (err) {
        return (err as FollowerError).code;
      }
    };
    expect(code(1)).toBe("ok");
    expect(code(600_000)).toBe("ok");
    expect(code(0)).toBe("follower_timeout");
    expect(code(-5)).toBe("follower_timeout");
    expect(code(Number.NaN)).toBe("follower_timeout");
    expect(code(Number.POSITIVE_INFINITY)).toBe("follower_timeout");
  });

  it("idle(timeoutMs) gives up on a pass that does not settle, says which consumer, and goes on", async () => {
    expect(FOLLOWER_IDLE_TIMEOUT_MS).toBe(30_000);
    const w = await world(() => [new SeenApply("quick"), { name: "wedged", handle: never }], {
      intervalMs: 1000,
    });
    await w.pushWo(1);
    const pass = w.followers.runNow();
    await sleep(10);
    const t0 = Date.now();
    await w.followers.idle(60);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(50);
    expect(took).toBeLessThan(1000);
    const line = w.logs.find((l) => l.includes("idle"));
    expect(line).toContain("wedged");
    expect(line).not.toContain("quick");
    // Without a bound it still waits: the wedged pass is not over.
    let settled = false;
    void w.followers.idle().then(() => {
      settled = true;
    });
    await sleep(50);
    expect(settled).toBe(false);
    void pass;
  }, 5000);

  it("idle(timeoutMs) returns at once when nothing is running, and idle() is unchanged", async () => {
    const w = await world();
    const t0 = Date.now();
    await w.followers.idle(5000);
    await w.followers.idle();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(w.logs.some((l) => l.includes("idle"))).toBe(false);
  });
});

describe("cursors that do not fit the log (contracts §116.4)", () => {
  it("a consumer stuck past retention jumps to the floor and records the gap `pruned`", async () => {
    const w = await world();
    const start = w.authority.seq_high;
    await w.pushWo(5);
    const floor = start + 4;
    await w.prune(floor); // retention never waits for followers
    const last = w.authority.log.map((e) => e.op.op_id);
    expect(last).toHaveLength(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual(last); // only the one entry above the floor
    const status = w.followers.status("seen");
    expect(status.gap).toMatchObject({
      reason: "pruned",
      from_epoch: w.authority.epoch,
      from_seq: start + 1,
      to_epoch: w.authority.epoch,
      to_seq: floor,
    });
    expect(cursorOf(w.db, "seen")).toMatchObject({
      gap_reason: "pruned",
      gap_from_seq: start + 1,
      gap_to_seq: floor,
      seq: floor + 1,
    });
  });

  it("the floor passes the cursor between two batches of one pass", async () => {
    let w: FollowWorld | undefined;
    const small = new SeenApply("seen", 2);
    const apply = small.apply.bind(small);
    small.apply = (ops, ctx) => {
      apply(ops, ctx);
      // retention runs after the first batch
      if (small.calls.length === 1 && w) {
        w.authority.pruneLog(w.authority.seq_high - 1);
      }
    };
    w = await world(() => [small]);
    const start = w.authority.seq_high;
    const made = await w.pushWo(6);
    await w.followers.runNow();
    // batch 1 = the first two ops; then the floor moved to seq_high - 1, over batches 2 and 3
    expect(ids(w)).toEqual([made[0], made[1], made[5]]);
    expect(w.followers.status("seen").gap).toMatchObject({
      reason: "pruned",
      from_seq: start + 3,
      to_seq: start + 5,
    });
  });

  it("a restart behind the floor records `pruned` at once", async () => {
    const w = await world();
    const start = w.authority.seq_high;
    await w.pushWo(4);
    await w.prune(start + 3);
    await w.restart();
    expect(w.followers.status("seen")).toMatchObject({
      seq: start + 3,
      gap: { reason: "pruned", from_seq: start + 1, to_seq: start + 3 },
    });
    expect(await w.followers.runNow()).toBe(1);
  });

  it("a row ahead of the log jumps back to seq_high and records `cursor_ahead`", async () => {
    const w = await world();
    const high = w.authority.seq_high;
    w.db.run("UPDATE log_cursor SET seq = $seq", { seq: high + 7 });
    await w.restart();
    expect(w.followers.status("seen")).toMatchObject({
      seq: high,
      gap: { reason: "cursor_ahead", from_seq: high + 1, to_seq: high + 7 },
    });
    // nothing skipped: what comes next is handed
    const made = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual(made);
  });

  it("a row from an epoch the chain does not know jumps to seq_high and records `epoch_unknown`", async () => {
    const w = await world();
    w.db.run("UPDATE log_cursor SET epoch = 'ELSEWHERE', seq = 9");
    await w.restart();
    expect(w.followers.status("seen")).toMatchObject({
      epoch: w.authority.epoch,
      seq: w.authority.seq_high,
      gap: {
        reason: "epoch_unknown",
        from_epoch: "ELSEWHERE",
        from_seq: 10,
        to_epoch: w.authority.epoch,
        to_seq: w.authority.seq_high,
      },
    });
  });

  it("a gap is the last one only: a later gap replaces it", async () => {
    const w = await world();
    const high = w.authority.seq_high;
    w.db.run("UPDATE log_cursor SET seq = $seq", { seq: high + 2 });
    await w.restart();
    expect(w.followers.status("seen").gap?.reason).toBe("cursor_ahead");
    await w.pushWo(3);
    await w.prune(w.authority.seq_high - 1);
    await w.followers.runNow();
    expect(w.followers.status("seen").gap?.reason).toBe("pruned");
    await w.restart();
    expect(w.followers.status("seen").gap?.reason).toBe("pruned"); // read back from the row
  });
});

describe("restore of an older snapshot (contracts §116.4)", () => {
  it("a snapshot whose cursor reached its tail: gap `restore` with an empty range, replayed ops not handed, new ops handed", async () => {
    const w = await world();
    const early = await w.pushWo(2);
    await w.followers.runNow();
    const snap = w.snapshot();
    const cursorAtSnapshot = cursorOf(w.db, "seen")?.seq;
    expect(cursorAtSnapshot).toBe(snap.seq);
    const lost = await w.pushWo(2);
    await w.followers.runNow(); // followed after the snapshot: its rows are not in the snapshot
    expect(ids(w)).toEqual([...early, ...lost]);

    const epoch = await w.restore(snap, true);
    expect(w.authority.epoch).toBe(epoch);
    expect(w.authority.seq_high).toBe(2); // the journal replay brought the two ops back
    expect(w.followers.status("seen")).toMatchObject({
      epoch,
      seq: 0,
      gap: {
        reason: "restore",
        from_epoch: snap.epoch,
        from_seq: snap.seq + 1,
        to_epoch: snap.epoch,
        to_seq: snap.seq, // from = to + 1: nothing was missed, a restore did happen
      },
    });
    expect(await w.followers.runNow()).toBe(0); // the replay is quiet
    expect(ids(w)).toEqual(early); // the snapshot's rows, no op delivered twice
    expect(cursorOf(w.db, "seen")).toMatchObject({ epoch, seq: 2 });

    const next = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual([...early, ...next]);
    expect(cursorOf(w.db, "seen")?.seq).toBe(3);
  });

  it("a snapshot taken while the cursor lagged: gap `restore` over its unfollowed tail, which is never handed", async () => {
    const w = await world();
    const early = await w.pushWo(1);
    await w.followers.runNow();
    const start = cursorOf(w.db, "seen")?.seq ?? 0;
    await w.pushWo(2); // committed, in the snapshot's log, not followed when it was taken
    const snap = w.snapshot();
    expect(snap.seq).toBe(start + 2);
    await w.pushWo(1);

    await w.restore(snap, true);
    expect(w.followers.status("seen").gap).toMatchObject({
      reason: "restore",
      from_epoch: snap.epoch,
      from_seq: start + 1,
      to_epoch: snap.epoch,
      to_seq: start + 2,
    });
    expect(await w.followers.runNow()).toBe(0);
    expect(ids(w)).toEqual(early);
    const next = await w.pushWo(1);
    expect(await w.followers.runNow()).toBe(1);
    expect(ids(w)).toEqual([...early, ...next]);
  });

  it("a restore without the journal: the cursor sits in the new epoch at 0 and every new op is loud", async () => {
    const w = await world();
    await w.pushWo(1);
    await w.followers.runNow();
    const snap = w.snapshot();
    await w.pushWo(3);
    const epoch = await w.restore(snap, false);
    expect(w.authority.seq_high).toBe(0);
    expect(w.followers.status("seen")).toMatchObject({ epoch, seq: 0, lag: 0 });
    // the phone brings back its outbox through /sync/recover: quiet
    await w.recoverOutbox([await w.signWo()]);
    expect(await w.followers.runNow()).toBe(0);
    const next = await w.pushWo(2);
    expect(await w.followers.runNow()).toBe(2);
    expect(ids(w).slice(-2)).toEqual(next);
  });

  it("a snapshot from before the migration has no row: the consumer starts at the new epoch's seq_high without a gap", async () => {
    const w = await world();
    await w.pushWo(1);
    const snap = w.snapshot();
    snap.rows.log_cursor = []; // a snapshot taken by a server that had no followers
    await w.restore(snap, true);
    expect(w.followers.status("seen")).toMatchObject({ seq: 0, gap: null });
  });

  it("a restore of the same snapshot again is a `restore` gap; a cursor row of an unknown epoch is `epoch_unknown`", async () => {
    const w = await world();
    await w.pushWo(1);
    await w.followers.runNow();
    const first = w.snapshot();
    await w.restore(first, true);
    await w.pushWo(1);
    await w.followers.runNow();
    // a snapshot of the first epoch restored again, after the chain grew: its cursor row still names
    // the first epoch, which is the new epoch's `restored_from_epoch`
    await w.restore(first, true);
    expect(w.followers.status("seen").gap?.reason).toBe("restore");
    // a row naming an epoch that is not the one restored from
    const second = w.snapshot();
    second.rows.log_cursor = second.rows.log_cursor.map((r) => ({ ...r, epoch: "OTHER" }));
    await w.restore(second, true);
    expect(w.followers.status("seen").gap?.reason).toBe("epoch_unknown");
  });
});

describe("registration (contracts §116.1)", () => {
  it("a consumer registered after the first rebase() is refused with follower_late", async () => {
    const w = await world();
    expect(() => w.followers.register(new SeenApply("late"))).toThrow(FollowerError);
    expect(() => w.followers.register(new SeenApply("late"))).toThrow(/follower_late/);
    // a restart makes a new instance, whose consumers are registered again before its rebase()
    await w.restart();
    expect(w.followers.status("seen")).toBeDefined();
  });

  it("names, batch sizes and the kind of consumer are checked", async () => {
    const w = await world();
    const fresh = () =>
      new LogFollowers({ authority: () => w.authority, db: () => w.db, intervalMs: 0 });
    const code = (c: FollowerConsumer): string => {
      try {
        fresh().register(c);
        return "ok";
      } catch (err) {
        return (err as FollowerError).code;
      }
    };
    expect(code(new SeenApply("webhooks"))).toBe("ok");
    expect(code(new SeenApply("a".repeat(40)))).toBe("ok");
    expect(code(new SeenApply("a".repeat(41)))).toBe("follower_name");
    expect(code(new SeenApply("Webhooks"))).toBe("follower_name");
    expect(code(new SeenApply("1st"))).toBe("follower_name");
    expect(code(new SeenApply(""))).toBe("follower_name");
    expect(code(new SeenApply("my-rule_2"))).toBe("ok");
    expect(code(new SeenApply("x", 0))).toBe("follower_batch");
    expect(code(new SeenApply("x", 1001))).toBe("follower_batch");
    expect(code(new SeenApply("x", 1000))).toBe("ok");
    expect(code(new SeenApply("x", 1))).toBe("ok");
    expect(code(new SeenApply("x", 1.5))).toBe("follower_batch");
    expect(code({ name: "both", apply() {}, async handle() {} } as never)).toBe("follower_kind");
    expect(code({ name: "neither" } as never)).toBe("follower_kind");
    const f = fresh();
    f.register(new SeenApply("twice"));
    expect(() => f.register(new SeenApply("twice"))).toThrow(/follower_duplicate/);
    expect(() => f.status("nobody")).toThrow(/follower_unknown/);
  });

  it("a second consumer registered the way the automations will sees exactly the loud accepted ops", async () => {
    const handle = new DerivedHandle("automations");
    const w = await world(() => [new SeenApply("webhooks"), handle]);
    const rejected = await w.pushRejected();
    const loud = await w.pushWo(2);
    await w.hold(async () => w.pushWo(1));
    await w.followers.runNow();
    expect(ids(w)).toEqual(loud);
    expect([...handle.effects]).toEqual(loud);
    expect(handle.effects.has(rejected)).toBe(false);
  });
});
