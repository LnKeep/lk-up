// Property tests of the stock alerts (contracts §36; CLAUDE.md: the sync core has property tests)
// over an in-memory authority on the real matrix, the rule wired into the authority's `onAccepted`
// hook exactly as the runtime wires it: random movement sequences by a technician and the stand's
// admin (receipts, adjustments, retracts), pushed one or several at a time, with sweeps by one or
// two runners and restarts in between — one notice per crossing per lead, never to the actor, never
// twice, nothing refused, whatever the pushes, the sweeps and the restarts.

import {
  type AcceptedOp,
  Authority,
  mulberry32,
  type Op,
  type PushResult,
  signOp,
  testkit,
} from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NotificationDraft } from "./notify-rules.ts";
import type { InstanceWrite } from "./runtime.ts";
import { crossingsOf, type StockAlertKind, StockAlerts, stockAlertIds } from "./stock-alerts.ts";

const PROPERTY_TIMEOUT_MS = 90_000;
const { SITE_1, T0 } = testkit;

interface World {
  clock: testkit.ManualClock;
  authority: Authority;
  system: testkit.TestNode;
  tech: testkit.TestNode;
  drafts: NotificationDraft[];
  runner: StockAlerts;
  push(writes: readonly InstanceWrite[]): Promise<PushResult>;
  newRunner(): StockAlerts;
  restart(): Promise<void>;
}

async function world(seed: number): Promise<World> {
  const clock = new testkit.ManualClock(T0);
  // The hook forwards to whatever runner is current, like the runtime's `onAccepted` (none while
  // the stand writes its own setup).
  let current: StockAlerts | null = null;
  const hooks = { onAccepted: (op: AcceptedOp) => current?.onAccepted(op) };
  const stand = await testkit.createStand({ seed, clock, systemWrites: true, hooks });
  const { system } = stand;
  const tech = await testkit.createTestNode({
    seed: seed + 77,
    actor: testkit.actor(`tech${seed}`, "technician", [SITE_1]),
    clock,
  });
  await testkit.enrol(stand, tech);
  const notify = async (drafts: readonly NotificationDraft[]): Promise<void> => {
    // What `Notifier.notify` does: a draft whose fixed id is already in state is left out.
    const fresh = drafts.filter(
      (d) => d.id !== undefined && !w.authority.store.get("notification", d.id),
    );
    w.drafts.push(...fresh);
    if (fresh.length === 0) return;
    const now = clock.now();
    await w.push(
      fresh.map((d) => ({
        op_id: d.op_id,
        entity: "notification",
        entity_id: d.id as string,
        kind: "create",
        payload: {
          person_id: d.person_id,
          kind: d.kind,
          entity: d.entity,
          entity_id: d.entity_id,
          params: d.params,
          read_at: null,
          created_at: now,
          updated_at: now,
        },
      })),
    );
  };
  const w: World = {
    clock,
    authority: stand.authority,
    system,
    tech,
    drafts: [],
    get runner(): StockAlerts {
      if (!current) throw new Error("no runner yet");
      return current;
    },
    set runner(r: StockAlerts) {
      current = r;
    },
    async push(writes) {
      const ops: Op[] = [];
      for (const x of writes) {
        ops.push(
          await signOp(
            {
              op_id: x.op_id ?? system.newId(),
              hlc: system.hlc.send(),
              node_id: system.node_id,
              actor_id: system.actor.actor_id,
              entity: x.entity,
              entity_id: x.entity_id,
              kind: x.kind,
              payload: x.payload,
              schema_v: 1,
            },
            system.keys.privateKey,
          ),
        );
      }
      return w.authority.push(ops, { node_id: system.node_id });
    },
    newRunner() {
      return new StockAlerts({
        state: () => w.authority.store,
        notify,
        clock,
        sweepWindowMs: Number.POSITIVE_INFINITY,
      });
    },
    async restart() {
      const old = w.authority;
      const fresh = new Authority(
        testkit.authorityOptions({
          instanceKey: old.instanceKey,
          clock,
          random: mulberry32(seed + 7).next,
          epochs: [{ id: old.epoch, restored_from_epoch: null, restored_seq: null }],
          writeCheck: testkit.systemWriteCheck,
          hooks,
        }),
      );
      // A replay never runs the hook (the runtime's `loadLog`): the runner is silent meanwhile.
      const silent = w.runner;
      w.runner = new StockAlerts({ state: () => fresh.store, notify: async () => {} });
      w.runner.mute(true);
      await fresh.loadLog(old.log.map((e) => e.op));
      for (const node of [system, tech]) {
        fresh.setActor(node.actor);
        await fresh.registerNode({
          node_id: node.node_id,
          actor_id: node.actor.actor_id,
          public_key: node.keys.publicKeyB64,
          revoked: false,
        });
      }
      w.authority = fresh;
      w.runner = silent;
    },
  };
  w.runner = w.newRunner();
  return w;
}

type Step =
  | { kind: "consume"; qty: number }
  | { kind: "receive"; qty: number }
  | { kind: "adjust"; delta: number }
  | { kind: "retract" };

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("consume" as const),
      qty: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("receive" as const),
      qty: fc.integer({ min: 1, max: 6 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("adjust" as const),
      delta: fc.integer({ min: -4, max: 4 }).filter((d) => d !== 0),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "retract" as const }) },
);

const arbPlan = fc.array(
  fc.record({
    step: arbStep,
    hold: fc.boolean(),
    gapMs: fc.integer({ min: 1_000, max: 3_600_000 }),
    run: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
    restart: fc.boolean(),
  }),
  { minLength: 3, maxLength: 25 },
);

function refusals(w: World): string[] {
  return w.authority.log
    .filter((e) => e.receipt.result.status === "rejected")
    .map((e) => `${e.op.entity} ${e.op.kind}: ${e.receipt.result.reason}`);
}

/** The movement ops in the log, in commit order. */
function movementOps(w: World): AcceptedOp[] {
  return w.authority.log
    .filter((e) => e.op.entity === "inventory_movement" && e.op.result.status === "accepted")
    .map((e) => e.op);
}

describe("stock alert properties (contracts §36)", () => {
  it(
    "one notice per crossing per lead, never to the actor, never twice, whatever the pushes, sweeps and restarts",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          arbPlan,
          fc.option(fc.integer({ min: 0, max: 6 }), { nil: null }),
          fc.integer({ min: 1, max: 1_000_000 }),
          async (plan, minQty, seed) => {
            const w = await world(seed);
            const { system, tech } = w;
            const storeroomId = system.newId();
            const partId = system.newId();
            const woId = system.newId();
            await testkit.pushAccepted(w.authority, system, [
              await system.op("storeroom", storeroomId, "create", {
                site_id: SITE_1,
                name: "Storeroom",
                code: "MAIN",
              }),
              await system.op("part", partId, "create", {
                site_id: SITE_1,
                name: "Bearing",
                code: "P-0001",
                unit: "pc",
                unit_cost: 3,
                min_qty: minQty,
              }),
              await system.op("work_order", woId, "create", {
                site_id: SITE_1,
                title: "Rotor",
                status: "open",
              }),
            ]);
            const movement = (
              delta: number,
              reason: string,
              extra: Record<string, unknown> = {},
            ) => ({
              site_id: SITE_1,
              part_id: partId,
              storeroom_id: storeroomId,
              delta,
              reason,
              unit_cost_at: 3,
              ...extra,
            });
            // The reference model: the stock after every accepted movement in commit order, the
            // crossings and who should be told (the stand's admin, unless they moved the part).
            const expected = new Map<string, { kind: StockAlertKind; opId: string; at: number }>();
            const heldByTech: Op[] = [];
            const heldBySystem: Op[] = [];
            let running = 0;
            const account = (op: Op, delta: number, actor: string) => {
              const before = running;
              running = Math.round((running + delta) * 1e6) / 1e6;
              for (const kind of crossingsOf(before, running, minQty)) {
                if (actor === system.actor.actor_id) continue;
                const at = Number(op.payload.at);
                const ids = stockAlertIds(partId, storeroomId, op.op_id, kind, at);
                expected.set(ids.notification(system.actor.actor_id), { kind, opId: op.op_id, at });
              }
            };
            const flush = async (node: testkit.TestNode, held: Op[]) => {
              if (held.length === 0) return;
              const ops = held.splice(0);
              await testkit.pushAccepted(w.authority, node, ops);
              await w.runner.idle();
              for (const op of ops) account(op, Number(op.payload.delta), op.actor_id);
            };
            const live: Array<{ id: string; fields: Record<string, unknown> }> = [];
            for (const p of plan) {
              w.clock.advance(p.gapMs);
              const s = p.step;
              if (s.kind === "consume") {
                const op = await tech.op(
                  "inventory_movement",
                  tech.newId(),
                  "append",
                  movement(-s.qty, "consumption", { work_order_id: woId }),
                );
                live.push({ id: op.entity_id, fields: op.payload });
                heldByTech.push(op);
                if (!p.hold) await flush(tech, heldByTech);
              } else if (s.kind === "receive" || s.kind === "adjust") {
                const delta = s.kind === "receive" ? s.qty : s.delta;
                const op = await system.op(
                  "inventory_movement",
                  system.newId(),
                  "append",
                  movement(delta, s.kind === "receive" ? "receipt" : "adjustment", {
                    note: "count",
                  }),
                );
                live.push({ id: op.entity_id, fields: op.payload });
                heldBySystem.push(op);
                if (!p.hold) await flush(system, heldBySystem);
              } else if (live.length > 0) {
                // The admin retracts a committed row (never one still held on a phone).
                await flush(tech, heldByTech);
                await flush(system, heldBySystem);
                const target = live.splice(w.tech.rng.int(live.length), 1)[0];
                if (target) {
                  const op = await system.op("inventory_movement", system.newId(), "retract", {
                    ...target.fields,
                    retracts: target.id,
                  });
                  await testkit.pushAccepted(w.authority, system, [op]);
                  await w.runner.idle();
                  account(op, -Number(target.fields.delta), system.actor.actor_id);
                }
              }
              if (p.restart) {
                await flush(tech, heldByTech);
                await flush(system, heldBySystem);
                await w.restart();
                w.runner = w.newRunner();
              }
              if (p.run === 1) await w.runner.runNow();
              if (p.run === 2) await Promise.all([w.runner.runNow(), w.newRunner().runNow()]);
              await w.runner.idle();
            }
            await flush(tech, heldByTech);
            await flush(system, heldBySystem);
            await w.runner.runNow();
            await w.runner.idle();

            // Every notice expected, none other, each once; the technician is never told.
            const notices = [...w.authority.store.scan("notification")];
            expect(notices.map((n) => n.entity_id).sort()).toEqual([...expected.keys()].sort());
            for (const n of notices) {
              const e = expected.get(n.entity_id);
              expect(n.fields).toMatchObject({
                person_id: system.actor.actor_id,
                kind: e?.kind,
                entity: "part",
                entity_id: partId,
                params: { number: "P-0001", title: "Bearing", movement_op_id: e?.opId },
              });
            }
            const creates = w.authority.log.filter(
              (e) => e.op.entity === "notification" && e.op.kind === "create",
            );
            expect(creates).toHaveLength(expected.size);
            expect(new Set(w.drafts.map((d) => d.id)).size).toBe(w.drafts.length);
            expect(w.drafts.every((d) => d.person_id !== tech.actor.actor_id)).toBe(true);
            expect(refusals(w)).toEqual([]);
            // Every movement op is in the log exactly once, and the stock is Σ delta of the live rows.
            const ids = movementOps(w).map((o) => o.op_id);
            expect(new Set(ids).size).toBe(ids.length);
            const stock = [...w.authority.store.scan("inventory_movement")]
              .filter(
                (r) => r.cls === "row" && r.retracted_by === null && r.fields.retracts == null,
              )
              .reduce((sum, r) => sum + Number(r.fields.delta), 0);
            expect(Math.round(stock * 1e6) / 1e6).toBe(running);
          },
        ),
        { numRuns: 25 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
