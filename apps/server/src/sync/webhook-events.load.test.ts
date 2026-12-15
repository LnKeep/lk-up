// Contracts §116.7 (review M2): what one follower batch costs when a webhook wants `part.below_min`
// and the batch holds stock movements. The event is made from a replay of the movements; replaying
// the whole history of every part for each batch ran inside the apply's open SQLite transaction —
// phones' sync and the web stalled for its whole duration (org-wide parts: 2.7 s at 200 000
// movements, measured before the fix). The batch now replays only the (part, site) pairs of its
// own movements and looks each pair's minimum up once.
//
// The plant: 2 000 org-wide parts with a `part_site_limits` row at each of 3 sites and 200 000
// movements of history (put straight into the authority's store: what is measured is the batch,
// not pushing 200 000 ops). The batch is 200 real movement ops committed through the authority —
// the follower's own `FOLLOWER_BATCH` — on 200 different pairs, 40 of them crossing the minimum.
// The follower pass runs once for real (`runNow`: the cursor, the events, the delivery rows in one
// transaction), then the event computation alone `RUNS` times. p50 and p95 are printed
// (`[load §116.7]` lines); p95 must stay under `BATCH_BUDGET_MS`, a parameter of this test: raise
// it only with a reason written in the As built of §116.

import { ulid } from "@lkup/schema";
import type { AcceptedOp, AppendRow, EditableState } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { FOLLOWER_BATCH } from "./log-follower.ts";
import { sweepCases } from "./stock-alerts.ts";
import { storeroomIdOf } from "./storerooms.ts";
import { eventContext, eventsOf } from "./webhook-events.ts";
import { type WebhookWorld, webhookWorld } from "./webhook-testkit.ts";

/**
 * p95 of the event computation of one batch of 200 movements over 200 000 movements of history.
 * Measured alone on an idle Mac: see the As built of §116 (review M2). The full replay it replaced
 * took 2.7 s on the same plant.
 */
const BATCH_BUDGET_MS = 250;
/** The plant (the review's org-wide case). */
const PARTS = 2_000;
const SITES = 3;
const HISTORY = 200_000;
const CROSSING = 40;
const RUNS = 10;

const worlds: WebhookWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i] ?? 0;
}

describe("a follower batch of movements on 2 000 org-wide parts and 200 000 movements (contracts §116.7)", {
  timeout: 300_000,
}, () => {
  it(`p95 of the batch's events stays under ${BATCH_BUDGET_MS} ms, and they are the full sweep's`, async () => {
    const w = await webhookWorld();
    worlds.push(w);
    w.svc.stop();

    // The sites: the server's own and two more, each with its storeroom (real ops: the database
    // keeps the movement rows of the batch to their site).
    const store = w.s.runtime.authority.store;
    const now = w.s.clock.now();
    const org = [...store.scan("org")][0]?.entity_id;
    const sites = [w.site];
    for (let i = 1; i < SITES; i++) {
      const id = ulid(now);
      const made = await w.s.runtime.instanceOps([
        {
          entity: "site",
          entity_id: id,
          kind: "create",
          payload: {
            org_id: org,
            name: `Site ${i}`,
            timezone: "UTC",
            locale: "en",
            currency: "USD",
            created_at: now,
            updated_at: now,
          },
        },
      ]);
      expect(made.rejected).toEqual([]);
      sites.push(id);
    }
    await w.s.runtime.storerooms.runNow();
    await w.s.runtime.storerooms.settled();
    await w.s.runtime.followers.runNow();
    const hook = w.hook({ name: "ERP", kinds: ["part.below_min"] });
    const storeroomOf = (site: string): string => storeroomIdOf(site);

    // The parts, their limits at each site, and the history: a receipt of 10 at every pair, then
    // −1 / +1 steps that keep the stock at 9–10, above the minimum of 5 (no crossing in history).
    const partIds: string[] = [];
    for (let p = 0; p < PARTS; p++) {
      const id = ulid(now);
      partIds.push(id);
      store.put({
        cls: "editable",
        entity: "part",
        entity_id: id,
        fields: {
          site_id: null,
          code: `P-${p}`,
          name: `Part ${p}`,
          unit: "pcs",
          min_qty: 5,
          max_qty: null,
          deleted_at: null,
        },
        _clocks: {},
      } satisfies EditableState);
      for (let s = 0; s < SITES; s++) {
        store.put({
          cls: "editable",
          entity: "part_site_limits",
          entity_id: `LIM${p}-${s}`,
          fields: { part_id: id, site_id: sites[s], min_qty: 5, max_qty: 20, deleted_at: null },
          _clocks: {},
        } satisfies EditableState);
      }
    }
    const seen = new Map<string, number>();
    for (let m = 0; m < HISTORY; m++) {
      const part = partIds[m % PARTS] as string;
      const site = sites[Math.floor(m / PARTS) % SITES] as string;
      const key = `${part}|${site}`;
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      store.put({
        cls: "row",
        entity: "inventory_movement",
        entity_id: `HIST${m}`,
        op_id: `HOP${m}`,
        hlc: "",
        actor_id: w.admin.person_id,
        fields: {
          site_id: site,
          part_id: part,
          storeroom_id: storeroomOf(site),
          delta: n === 0 ? 10 : n % 2 === 1 ? -1 : 1,
          reason: n === 0 ? "receipt" : "adjustment",
          work_order_id: null,
          at: now - (HISTORY - m) * 1000,
        },
        retracted_by: null,
      } satisfies AppendRow);
    }
    expect(store.rows.size).toBeGreaterThanOrEqual(HISTORY);

    // The batch: real ops through the authority, on 200 different pairs. After the history every
    // pair sits at 9 or 10: −6 crosses below the minimum, −1 does not.
    const writes = [];
    for (let k = 0; k < FOLLOWER_BATCH; k++) {
      const part = partIds[(k * 7) % PARTS] as string;
      const site = sites[k % SITES] as string;
      writes.push({
        entity: "inventory_movement",
        entity_id: ulid(now),
        kind: "append" as const,
        payload: {
          site_id: site,
          part_id: part,
          storeroom_id: storeroomOf(site),
          delta: k < CROSSING ? -6 : -1,
          reason: "consumption",
          work_order_id: null,
          at: now,
          by: w.admin.person_id,
        },
      });
    }
    const pushed = await w.s.runtime.instanceOps(writes);
    expect(pushed.rejected).toEqual([]);
    const log = w.s.runtime.authority.log;
    const batch = log.slice(-FOLLOWER_BATCH).map((e) => e.op) as AcceptedOp[];
    expect(batch).toHaveLength(FOLLOWER_BATCH);
    expect(w.s.runtime.followers.status("webhooks").lag).toBeGreaterThanOrEqual(FOLLOWER_BATCH);

    // What the full sweep says about those ops (not timed): the oracle.
    const full = new Set(
      sweepCases(store)
        .filter((c) => c.kinds.includes("stock_low"))
        .map((c) => c.row.op_id),
    );
    const oracle = batch.filter((op) => full.has(op.op_id)).map((op) => op.op_id);
    expect(oracle).toHaveLength(CROSSING);

    // One real follower batch: the cursor, the events and the delivery rows in one transaction.
    const t0 = performance.now();
    await w.s.runtime.followers.runNow();
    const pass = performance.now() - t0;
    const rows = w.rows(hook.id);
    expect(rows).toHaveLength(CROSSING);
    expect(w.s.runtime.followers.status("webhooks").lag).toBe(0);
    console.log(
      `[load §116.7] one follower pass over a batch of ${FOLLOWER_BATCH}: ${pass.toFixed(0)} ms`,
    );

    // The event computation alone, RUNS times.
    const wanted = new Set(["part.below_min" as const]);
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t = performance.now();
      const ctx = eventContext({ store, log, epoch: w.s.runtime.epoch }, null, batch);
      const events = batch.flatMap((op) => eventsOf(op, ctx, wanted));
      times.push(performance.now() - t);
      if (i === 0) {
        expect(events.map((e) => e.seq).sort((a, b) => a - b)).toEqual(
          batch.filter((op) => full.has(op.op_id)).map((op) => op.server_seq),
        );
      }
    }
    times.sort((a, b) => a - b);
    const p50 = percentile(times, 0.5);
    const p95 = percentile(times, 0.95);
    console.log(
      `[load §116.7] events of a batch of ${FOLLOWER_BATCH} movements over ${HISTORY} movements of history: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (budget ${BATCH_BUDGET_MS} ms)`,
    );
    expect(p95).toBeLessThan(BATCH_BUDGET_MS);
  });
});
