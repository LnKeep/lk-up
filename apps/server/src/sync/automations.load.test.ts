// Contracts §119.9, §119.24 (the cost the section flags): `reconcileAll()` — the scan that arms what
// already waits, at every start and after a restore — against a large plant. 100 000 work orders,
// 20 000 requests and 5 000 stops are put straight into the authority's store (what is measured is
// the scan, not pushing 125 000 ops), with six wait rules over them, one for each state the scan
// has to judge. The scan runs three times: the first arms every timer (the cost of a first start
// or of a restore into an empty table), the second finds them all there (the cost of every later
// start), the third arms what a restore into a snapshot that held none would.
//
// Two numbers matter and are printed (`[load §119.9]` lines): the wall time of the whole scan, and
// the longest stretch the event loop was held without a break (the scan does 500 records and then
// yields; phones' sync and the web run in the gaps). Both must stay under the budgets below, which
// are parameters of this test: raise them only with a reason written in the As built of §119.

import { afterEach, describe, expect, it } from "vitest";
import { type AutoWorld, autoWorld, MINUTE } from "./automation-world.ts";

/**
 * The whole scan, first start, 125 000 records and six rules. Measured alone on an idle Mac (see the
 * As built of §119); the budget is several times the worst figure measured, so a busy machine does not
 * flake it and a scan that went quadratic fails at once.
 */
const SCAN_BUDGET_MS = 20_000;
/** The longest stretch without a break: 500 records, their timers' inserts in one transaction. */
const STALL_BUDGET_MS = 500;

const WORK_ORDERS = 100_000;
const REQUESTS = 20_000;
const STOPS = 5_000;

const worlds: AutoWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

/** The longest gap between two turns of the event loop while `fn` runs. */
async function longestStall<T>(fn: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = performance.now();
  let worst = 0;
  let running = true;
  const sampler = (async () => {
    while (running) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }
  })();
  const result = await fn();
  running = false;
  await sampler;
  return { result, stallMs: worst };
}

describe("reconcileAll over 100 000 work orders, 20 000 requests and 5 000 stops (contracts §119.9)", {
  timeout: 600_000,
}, () => {
  it(`arms the waiting records within ${SCAN_BUDGET_MS} ms and never holds the loop for ${STALL_BUDGET_MS} ms`, async () => {
    const w = await autoWorld();
    worlds.push(w);
    const store = w.runtime().authority.store;
    const db = w.runtime().db;
    const now = w.s.clock.now();
    const since = now + 1000;
    const stamp = (op: string, ms: number) => ({
      op_id: op,
      hlc: `${String(ms).padStart(13, "0")}-0000-01K00000000000000000000N01`,
    });

    // six wait rules, one per state the scan judges; "from now on" is the moment they were made
    const notify = [
      { type: "notify" as const, to: [{ role: "site_managers" as const }], note: null },
    ];
    for (const [wait, after] of [
      ["work_order.unassigned", 15],
      ["work_order.not_started", 30],
      ["work_order.overdue", 10],
      ["work_order.on_hold", 60],
      ["request.new", 30],
      ["downtime.running", 30],
    ] as const) {
      w.rule({ wait, after_min: after, actions: notify });
    }

    const statuses = [
      "open",
      "open",
      "open",
      "open",
      "open",
      "in_progress",
      "in_progress",
      "on_hold",
      "done",
      "closed",
    ];
    for (let i = 0; i < WORK_ORDERS; i++) {
      const status = statuses[i % 10] as string;
      const id = `WO${String(i).padStart(7, "0")}`;
      store.put({
        cls: "editable",
        entity: "work_order",
        entity_id: id,
        fields: {
          site_id: w.site,
          title: `Job ${i}`,
          status,
          priority: "medium",
          type: "corrective",
          assignee_id: i % 3 === 0 ? w.tech.person_id : null,
          due_at: i % 10 < 3 ? now + ((i % 50) - 25) * MINUTE : null,
          created_at: now,
          updated_at: now,
        },
        _clocks: {
          status: stamp(`S${i}`, since),
          assignee_id: stamp(`A${i}`, since),
          due_at: stamp(`D${i}`, since),
          created_at: stamp(`C${i}`, since),
        },
      });
    }
    for (let i = 0; i < REQUESTS; i++) {
      store.put({
        cls: "editable",
        entity: "request",
        entity_id: `RQ${String(i).padStart(7, "0")}`,
        fields: {
          site_id: w.site,
          title: `Req ${i}`,
          status: i % 5 < 3 ? "new" : "accepted",
          priority: "low",
        },
        _clocks: { status: stamp(`RS${i}`, since), created_at: stamp(`RC${i}`, since) },
      });
    }
    for (let i = 0; i < STOPS; i++) {
      store.put({
        cls: "editable",
        entity: "downtime_event",
        entity_id: `DT${String(i).padStart(7, "0")}`,
        fields: {
          site_id: w.site,
          asset_id: w.ids.child,
          started_at: now,
          ended_at: i % 2 === 0 ? null : now,
          reason: "breakdown",
        },
        _clocks: { ended_at: stamp(`DE${i}`, since), created_at: stamp(`DC${i}`, since) },
      });
    }

    const svc = w.svc();
    const timerCount = (): number =>
      db.get<{ n: number }>("SELECT count(*) AS n FROM automation_timer")?.n ?? -1;

    // 1. first start: every timer is armed
    const first = await longestStall(async () => {
      const t0 = performance.now();
      await svc.reconcileAll();
      return performance.now() - t0;
    });
    const armed = timerCount();
    // 2. a later start: every timer is there, nothing to write
    const second = await longestStall(async () => {
      const t0 = performance.now();
      await svc.reconcileAll();
      return performance.now() - t0;
    });
    const kept = timerCount();
    // 3. a restore into a snapshot that held no timers
    db.run("DELETE FROM automation_timer");
    const third = await longestStall(async () => {
      const t0 = performance.now();
      await svc.reconcileAll();
      return performance.now() - t0;
    });

    console.log(
      `[load §119.9] ${WORK_ORDERS} work orders + ${REQUESTS} requests + ${STOPS} stops, 6 wait rules: ` +
        `first scan ${first.result.toFixed(0)} ms (${armed} timers armed, longest stall ${first.stallMs.toFixed(0)} ms); ` +
        `second ${second.result.toFixed(0)} ms (stall ${second.stallMs.toFixed(0)} ms); ` +
        `after a wipe ${third.result.toFixed(0)} ms (stall ${third.stallMs.toFixed(0)} ms)`,
    );

    // what the scan armed: unassigned (open, no assignee), not started (open), overdue (a due date, still open or started or on hold),
    // on hold, new requests, running stops — every one of them entered its state after the rules did
    expect(armed).toBeGreaterThan(100_000);
    expect(kept).toBe(armed);
    expect(timerCount()).toBe(armed);
    for (const run of [first, second, third]) {
      expect(run.result).toBeLessThan(SCAN_BUDGET_MS);
      expect(run.stallMs).toBeLessThan(STALL_BUDGET_MS);
    }
  });
});
