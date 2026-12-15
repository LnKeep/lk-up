// The log follower as the runtime wires it (contracts §116.1): cursors in lkup.db, `onAccepted` first
// in the hook list, `holdSideEffects`, a reopen (restart), `restore()` of an older snapshot with the
// journal, and retention moving the floor past a consumer. The follower itself is tested in
// `log-follower.test.ts` and `log-follower.property.test.ts` over an in-memory authority.

import { ulid } from "@lkup/schema";
import type { AcceptedOp } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { FollowCtx, HandleConsumer } from "./log-follower.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const DAY = 86_400_000;

// The first start of a data dir seeds the organization, the site, the storerooms and the first
// admin through accepted ops after the cursors were made at 0, so a new consumer is handed those
// too (they are loud and newer than its cursor). The tests below follow the work orders only.

/** An apply consumer that keeps one row per work-order op in lkup.db (the table is made on first use). */
class Rows {
  readonly name = "rows";
  apply(ops: readonly AcceptedOp[], ctx: FollowCtx): void {
    ctx.db.exec(
      "CREATE TABLE IF NOT EXISTS follower_rows (n INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL)",
    );
    for (const op of ops.filter((o) => o.entity === "work_order")) {
      ctx.db.run("INSERT INTO follower_rows (op_id) VALUES ($op_id)", { op_id: op.op_id });
    }
  }
}

class Handled implements HandleConsumer {
  readonly name = "handled";
  calls: string[][] = [];
  async handle(ops: readonly AcceptedOp[]): Promise<void> {
    this.calls.push(ops.filter((o) => o.entity === "work_order").map((o) => o.op_id));
  }
  get all(): string[] {
    return this.calls.flat();
  }
}

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function server(): Promise<{ s: TestServer; handled: Handled }> {
  const handled = new Handled();
  const s = await createTestServer({ followerConsumers: [new Rows(), handled] });
  servers.push(s);
  await s.runtime.followers.runNow(); // the seed ops of the first start
  return { s, handled };
}

const rowsOf = (s: TestServer): string[] => {
  try {
    return s.runtime.db
      .all<{ op_id: string }>("SELECT op_id FROM follower_rows ORDER BY n")
      .map((r) => r.op_id);
  } catch {
    return []; // the table is made by the first batch
  }
};

/** A work order written by the server itself (an instance-signed op: accepted, loud). */
async function write(s: TestServer, title: string): Promise<string> {
  const res = await s.runtime.instanceOps([
    {
      entity: "work_order",
      entity_id: ulid(s.clock.now()),
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now(), { title }),
    },
  ]);
  expect(res.rejected).toEqual([]);
  const opId = s.runtime.authority.log.at(-1)?.op.op_id;
  if (!opId) throw new Error("no op written");
  return opId;
}

describe("the runtime's log follower (contracts §116.1)", () => {
  it("makes a cursor row per consumer in lkup.db and hands the accepted ops written after, once", async () => {
    const { s, handled } = await server();
    const { runtime } = s;
    expect(runtime.db.all("SELECT name, epoch FROM log_cursor ORDER BY name")).toEqual([
      // the server's own consumer (contracts §119.7)
      { name: "automations", epoch: runtime.epoch },
      { name: "handled", epoch: runtime.epoch },
      { name: "rows", epoch: runtime.epoch },
      // the server's own consumer (contracts §116.10)
      { name: "webhooks", epoch: runtime.epoch },
    ]);
    expect(runtime.followers.status("rows")).toMatchObject({ lag: 0, gap: null, last_error: null });
    const a = await write(s, "one");
    const b = await write(s, "two");
    expect(runtime.followers.status("rows").lag).toBe(2);
    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([a, b]);
    expect(handled.all).toEqual([a, b]);
    expect(runtime.followers.status("rows")).toMatchObject({
      seq: runtime.authority.seq_high,
      lag: 0,
    });
    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([a, b]); // not again
  });

  it("holdSideEffects: what is committed inside is quiet, what comes after is loud", async () => {
    const { s, handled } = await server();
    const before = await write(s, "before");
    const quiet = await s.runtime.holdSideEffects(async () => {
      const q = await write(s, "history");
      expect(await s.runtime.followers.runNow()).toBe(0); // muted: no pass begins
      expect(rowsOf(s)).toEqual([]);
      return q;
    });
    const after = await write(s, "after");
    await s.runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([before, after]);
    expect(handled.all).toEqual([before, after]);
    expect(rowsOf(s)).not.toContain(quiet);
    expect(s.runtime.followers.status("rows").lag).toBe(0); // the quiet op was passed over
  });

  it("an earlier onAccepted hook that throws does not cost the follower the op: it is marked first (review L2)", async () => {
    const { s, handled } = await server();
    const rt = s.runtime as unknown as { partsSearch: { onAccepted: (op: AcceptedOp) => void } };
    const real = rt.partsSearch.onAccepted;
    rt.partsSearch.onAccepted = () => {
      throw new Error("parts index: SQLITE_IOERR");
    };
    const seqBefore = s.runtime.authority.seq_high;
    let thrown: unknown = null;
    try {
      await write(s, "committed, hook after it throws");
    } catch (err) {
      thrown = err;
    }
    rt.partsSearch.onAccepted = real;
    // The hook threw after the commit: the op is in the log, accepted, and was reported as a failure.
    const committed = s.runtime.authority.log.at(-1)?.op;
    expect(String(thrown)).toContain("SQLITE_IOERR");
    expect(s.runtime.authority.seq_high).toBeGreaterThan(seqBefore);
    expect(committed?.entity).toBe("work_order");
    expect(committed?.result.status).toBe("accepted");
    // Its event is not lost: the pass hands it over as a loud op.
    await s.runtime.followers.runNow();
    expect(handled.all).toEqual([committed?.op_id]);
    expect(rowsOf(s)).toEqual([committed?.op_id]);
    expect(s.runtime.followers.status("rows").lag).toBe(0);
  });

  it("a reopen resumes: the ops committed and not followed are handed once, the followed ones never again", async () => {
    const { s, handled } = await server();
    const followed = await write(s, "followed");
    await s.runtime.followers.runNow();
    const window = await write(s, "stop window");
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.followers.status("rows").lag).toBe(1);
    await again.runtime.followers.runNow();
    expect(rowsOf(again)).toEqual([followed, window]);
    expect(handled.all).toEqual([followed, window]);
    const third = await again.reopen();
    servers.push(third);
    await third.runtime.followers.runNow();
    expect(rowsOf(third)).toEqual([followed, window]);
  });

  it("restore of an older snapshot with the journal: the cursor jumps to the new epoch with the gap, the replay is quiet, new ops are handed", async () => {
    const { s, handled } = await server();
    const { runtime } = s;
    const first = await write(s, "in the snapshot");
    await runtime.followers.runNow();
    const unread = await write(s, "committed, not followed when the snapshot was taken");
    const cursorAtSnapshot = runtime.followers.status("rows").seq;
    const snapshot = runtime.snapshot();
    expect(cursorAtSnapshot).toBe(snapshot.seq_high - 1);
    const later = await write(s, "after the snapshot");
    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([first, unread, later]);
    runtime.journal.exportNow();

    const restored = await runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    if (!("epoch" in restored)) return;
    expect(restored.replayed).toBeGreaterThanOrEqual(1);
    expect(runtime.followers.status("rows")).toMatchObject({
      epoch: restored.epoch,
      seq: 0,
      gap: {
        reason: "restore",
        from_epoch: snapshot.epoch,
        from_seq: cursorAtSnapshot + 1,
        to_epoch: snapshot.epoch,
        to_seq: snapshot.seq_high,
      },
    });
    expect(
      runtime.db.get("SELECT epoch, seq, gap_reason FROM log_cursor WHERE name = 'rows'"),
    ).toEqual({ epoch: restored.epoch, seq: 0, gap_reason: "restore" });
    // the replay (`later`) is quiet; `unread` was in the snapshot's tail, a gap; `first` is in the rows
    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([first]);
    expect(runtime.followers.status("rows")).toMatchObject({
      epoch: restored.epoch,
      seq: runtime.authority.seq_high,
      lag: 0,
    });

    const fresh = await write(s, "new epoch");
    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([first, fresh]);
    // the handle consumer had seen all three before; it gets the new one only
    expect(handled.all).toEqual([first, unread, later, fresh]);
  });

  it("/sync/recover after a restore without the journal: the phone's lost tail and unsent outbox come back quiet; a work order written after is loud", async () => {
    const { s, handled } = await server();
    const { runtime } = s;
    const phone = await pairClient(s, FIRST_INVITE);
    await phone.sync();
    await runtime.followers.runNow();
    const snapshot = runtime.snapshot();
    const make = (title: string) =>
      phone.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: woPayload(mainSiteId(s), s.clock.now(), { title }),
      });
    const pushed = await make("pushed after the snapshot");
    await phone.sync();
    await runtime.followers.runNow();
    expect(handled.all).toEqual([pushed.op_id]);
    const unsent = await make("written offline, never sent");

    const restored = await runtime.restore({ file: snapshot.file, journal: false });
    expect("epoch" in restored).toBe(true);
    const out = await phone.sync(); // the epoch changed: the phone recovers
    expect(out.recovered?.restored).toBeGreaterThanOrEqual(1);
    expect(runtime.authority.store.get("work_order", pushed.entity_id)).toBeDefined();
    expect(runtime.authority.store.get("work_order", unsent.entity_id)).toBeDefined();
    await runtime.followers.runNow();
    // both are accepted ops of the new epoch, but recovered ones are quiet: nothing is handed again
    expect(handled.all).toEqual([pushed.op_id]);
    expect(rowsOf(s)).toEqual([]);

    const fresh = await make("written after the recovery");
    await phone.sync();
    await runtime.followers.runNow();
    expect(handled.all).toEqual([pushed.op_id, fresh.op_id]);
    expect(rowsOf(s)).toEqual([fresh.op_id]);
  });

  it("a restore swaps the file under the followers: nothing runs while it is in progress", async () => {
    const { s } = await server();
    const { runtime } = s;
    await write(s, "x");
    await runtime.followers.runNow();
    const snapshot = runtime.snapshot();
    await write(s, "y");
    runtime.journal.exportNow();
    runtime.restoring = true;
    await write(s, "z");
    expect(await runtime.followers.runNow()).toBe(0); // paused: restoring
    runtime.restoring = false;
    const restored = await runtime.restore({ file: snapshot.file, journal: false });
    expect("epoch" in restored).toBe(true);
    expect(runtime.followers.status("rows").gap?.reason).toBe("restore");
  });

  it("a restore does not wait for a consumer that never settles: it logs which one and goes on (review S2)", async () => {
    const wedged: HandleConsumer = {
      name: "wedged",
      // far beyond the test: only the restore's own bound can end the wait
      handleTimeoutMs: 600_000,
      // It takes the seed ops of the first start and wedges on the first work order.
      handle: (ops) =>
        ops.some((o) => o.entity === "work_order")
          ? new Promise<void>(() => {})
          : Promise.resolve(),
    };
    const s = await createTestServer({
      followerConsumers: [new Rows(), wedged],
      followerIdleTimeoutMs: 150,
    });
    servers.push(s);
    await s.runtime.followers.runNow();
    const { runtime } = s;
    await write(s, "in the snapshot");
    const snapshot = runtime.snapshot();
    await write(s, "after the snapshot");
    // The pass is in flight, stuck in the wedged consumer's handle.
    void runtime.followers.runNow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const t0 = Date.now();
    const restored = await runtime.restore({ file: snapshot.file, journal: false });
    expect("epoch" in restored).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(runtime.restoring).toBe(false);
    const line = s.logs.find((l) => l.includes("idle gave up"));
    expect(line).toContain("wedged");
  }, 8000);

  it("retention moves the floor past a consumer that has not followed: the gap is `pruned`, the ops above the floor are handed", async () => {
    const { s, handled } = await server();
    const { runtime } = s;
    const old = await write(s, "very old");
    expect(runtime.followers.status("rows").lag).toBe(1);
    s.clock.advance(181 * DAY);
    const recent = await write(s, "recent");
    runtime.journal.exportNow();
    const report = runtime.retention.runNow();
    expect(report.ops_pruned).toBeGreaterThan(0);
    const floor = runtime.authority.floor_seq;
    expect(floor).toBe(runtime.authority.seq_high - 1);

    await runtime.followers.runNow();
    expect(rowsOf(s)).toEqual([recent]);
    expect(handled.all).toEqual([recent]);
    expect(rowsOf(s)).not.toContain(old);
    expect(runtime.followers.status("rows").gap).toMatchObject({
      reason: "pruned",
      to_seq: floor,
    });
    expect(runtime.followers.status("rows").seq).toBe(floor + 1);
  });
});
