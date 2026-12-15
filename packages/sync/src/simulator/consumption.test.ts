// Consumption offline, exactly once (plan 4.3 item 3; contracts §36): N technicians' phones take
// from one part while offline, then push in any order over a lossy network — some pushes
// answered, some answers lost (the phone retries the same ops), some pushes duplicated — and pull
// until settled. Whatever happened, every movement op is in the log exactly once, the
// authority's stock is Σ delta of every movement the phones made, and every replica agrees.
// The op id is the identity of a movement; no client-side dedupe is involved.

import { partStock } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Authority } from "../authority.ts";
import type { ClientNode } from "../client.ts";
import type { Op } from "../op.ts";
import { mulberry32 } from "../prng.ts";
import { actor, createClient, createStand, ManualClock, SITE_1, syncOnce, T0 } from "../testkit.ts";

/** The store's live movement rows as the stock module reads them. */
function movementsOf(store: { scan(entity: string): Iterable<unknown> }) {
  const rows: Array<{
    part_id: string;
    storeroom_id: string;
    delta: number;
    retracts: string | null;
    retracted_by: string | null;
  }> = [];
  for (const s of store.scan("inventory_movement") as Iterable<{
    cls: string;
    retracted_by: string | null;
    fields: Record<string, unknown>;
  }>) {
    if (s.cls !== "row") continue;
    rows.push({
      part_id: String(s.fields.part_id),
      storeroom_id: String(s.fields.storeroom_id),
      delta: Number(s.fields.delta),
      retracts: (s.fields.retracts as string | null | undefined) ?? null,
      retracted_by: s.retracted_by,
    });
  }
  return rows;
}

async function settle(clients: ClientNode[], authority: Authority): Promise<void> {
  for (let round = 0; round < 8; round++) {
    for (const c of clients) await syncOnce(c, authority);
    if (
      clients.every((c) => c.pendingOps().length === 0 && c.confirmed_seq === authority.seq_high)
    ) {
      return;
    }
  }
}

describe("consumption offline converges (contracts §36, plan 4.3 item 3)", () => {
  it("N phones consuming offline: every movement op once, the stock is Σ delta, every replica agrees", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
          phones: fc.integer({ min: 2, max: 5 }),
          // per phone: how many units each of its movements takes, one movement per entry
          takes: fc.array(
            fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 4 }),
            {
              minLength: 5,
              maxLength: 5,
            },
          ),
          // per push round: drop the answer (the phone retries), or send the push twice
          rounds: fc.array(fc.constantFrom("ok", "drop", "twice"), { minLength: 2, maxLength: 6 }),
        }),
        async ({ seed, phones, takes, rounds }) => {
          const rng = mulberry32(seed);
          const clock = new ManualClock(T0);
          const stand = await createStand({ seed, clock, systemWrites: true });
          const { authority, system } = stand;
          const storeroomId = system.newId();
          const partId = system.newId();
          const woId = system.newId();
          const setup = await authority.push(
            [
              await system.op("storeroom", storeroomId, "create", {
                site_id: SITE_1,
                name: "Storeroom",
                code: "MAIN",
              }),
              await system.op("part", partId, "create", {
                site_id: SITE_1,
                name: "Bearing 6205",
                code: "P-0001",
                unit: "pc",
                unit_cost: 12.5,
                min_qty: 2,
              }),
              await system.op("work_order", woId, "create", {
                site_id: SITE_1,
                title: "Rotor bearing",
                status: "open",
              }),
              await system.op("inventory_movement", system.newId(), "append", {
                site_id: SITE_1,
                part_id: partId,
                storeroom_id: storeroomId,
                delta: 1,
                reason: "receipt",
                unit_cost_at: 12.5,
              }),
            ],
            { node_id: system.node_id },
          );
          expect(setup.rejected).toEqual([]);

          // The phones, bootstrapped once while online.
          const clients: ClientNode[] = [];
          for (let i = 0; i < phones; i++) {
            const c = await createClient(stand, {
              seed: seed + 100 + i,
              actor: actor(`tech${seed}-${i}`, "technician", [SITE_1]),
            });
            await syncOnce(c, authority);
            clients.push(c);
          }

          // Offline: each takes what it takes, one movement per take; nothing is pushed yet.
          const created: Op[] = [];
          let expected = 1;
          for (const [i, c] of clients.entries()) {
            for (const qty of takes[i % takes.length] ?? [1]) {
              clock.advance(1000);
              const op = await c.localWrite({
                entity: "inventory_movement",
                kind: "append",
                payload: {
                  site_id: SITE_1,
                  part_id: partId,
                  storeroom_id: storeroomId,
                  delta: -qty,
                  reason: "consumption",
                  work_order_id: woId,
                  unit_cost_at: 12.5,
                },
              });
              created.push(op);
              expected -= qty;
            }
          }
          expect(clients.every((c) => c.pendingOps().length > 0)).toBe(true);

          // Back online in a random order: answers lost and pushes repeated along the way.
          for (const round of rounds) {
            const order = [...clients].sort(() => rng.next() - 0.5);
            for (const c of order) {
              clock.advance(1000);
              if (round === "drop") {
                await syncOnce(c, authority, { dropPushResponse: true, skipPull: true });
              } else if (round === "twice") {
                const ops = c.pendingOps();
                if (ops.length > 0) {
                  await authority.push(ops, { node_id: c.node_id }, c.epoch ?? undefined);
                }
                await syncOnce(c, authority, { skipPull: true });
              } else {
                await syncOnce(c, authority, { skipPull: true });
              }
            }
          }
          await settle(clients, authority);

          // Every movement op in the log exactly once, accepted.
          const logged = authority.log.filter((e) => e.op.entity === "inventory_movement");
          const ids = logged.map((e) => e.op.op_id);
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids.sort()).toEqual([setup.accepted[3], ...created.map((o) => o.op_id)].sort());
          expect(logged.every((e) => e.op.result.status === "accepted")).toBe(true);
          // The stock is Σ delta of what the phones took, and every replica says the same.
          expect(partStock(partId, movementsOf(authority.store))).toBe(expected);
          for (const c of clients) {
            expect(c.pendingOps()).toEqual([]);
            expect(c.attention()).toEqual([]);
            expect(partStock(partId, movementsOf(c.view()))).toBe(expected);
          }
        },
      ),
      { numRuns: 20 },
    );
  }, 120_000);
});
