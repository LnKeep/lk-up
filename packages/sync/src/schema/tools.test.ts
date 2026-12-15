// Tools check-in / check-out through the authority (contracts §106): the refusals of malformed
// facts (`tool_duplicate`, `tool_site`, `tool_checkin_mismatch`, `tool_holder_out_of_site`), and
// the rule that matters most (§106.4) — offline races never lose a fact. Two people who check the
// same tool out offline both sync; the tool reads «out twice» on every replica, the later checkout
// is the «second» (by op clock) and its holder and author get a card; nothing reaches Needs
// attention. A property drives two or three people (technicians and operators) through random
// offline checkouts, check-ins and syncs.

import {
  type Actor,
  canWrite,
  compareToolFacts,
  secondCheckouts,
  type ToolState,
  toolConflictsFor,
  toolFactRows,
  toolStates,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ClientNode } from "../client.ts";
import type { Op } from "../op.ts";
import type { ActorCtx } from "../policy.ts";
import {
  actor,
  createClient,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  syncOnce,
  type TestNode,
} from "../testkit.ts";
import { readContext, toActor } from "./rows.ts";

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

/** A stand with a manager (both sites), a technician and an operator (site 1), and two assets. */
async function world(seed: number) {
  const stand = await createStand({ seed });
  const mk = async (name: string, role: ActorCtx["role"], sites: string[], n: number) => {
    const node = await createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, sites),
      clock: stand.clock,
    });
    await enrol(stand, node);
    return node;
  };
  const manager = await mk("toolmanager", "manager", [SITE_1, SITE_2], 10);
  const technician = await mk("tooltech", "technician", [SITE_1], 20);
  const operator = await mk("toolop", "operator", [SITE_1], 30);
  const outsider = await mk("tooloutsider", "technician", [SITE_2], 40);
  const asset = async (site: string, name: string) => {
    const id = stand.system.newId();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("asset", id, "create", { site_id: site, name }),
    ]);
    return id;
  };
  const wrench = await asset(SITE_1, "Torque wrench");
  const meter = await asset(SITE_1, "Insulation tester");
  const press = await asset(SITE_2, "Press");
  return { stand, manager, technician, operator, outsider, wrench, meter, press };
}

describe("tool invariants (contracts §106.1, §106.4)", () => {
  it("one live tool row per asset on its site; a deleted one frees the asset", async () => {
    const w = await world(10601);
    const make = async (asset: string, site = SITE_1) => {
      const id = w.manager.newId();
      const r = await push(
        w.stand,
        w.manager,
        await w.manager.op("tool", id, "create", { site_id: site, asset_id: asset, loan_hours: 8 }),
      );
      return { id, ...r };
    };
    const first = await make(w.wrench);
    expect(first.accepted).toBe(true);
    expect((await make(w.wrench)).reason).toBe("tool_duplicate");
    expect((await make(w.press, SITE_1)).reason).toBe("tool_site");
    expect((await make(w.press, SITE_2)).accepted).toBe(true);
    const del = await push(w.stand, w.manager, await w.manager.op("tool", first.id, "delete", {}));
    expect(del.accepted).toBe(true);
    expect((await make(w.wrench)).accepted).toBe(true);
    // a technician never makes a tool
    const t = await push(
      w.stand,
      w.technician,
      await w.technician.op("tool", w.technician.newId(), "create", {
        site_id: SITE_1,
        asset_id: w.meter,
      }),
    );
    expect(t.accepted).toBe(false);
  });

  it("a checkout on its asset's site for a person of the site; a check-in of a checkout of the same asset", async () => {
    const w = await world(10602);
    const out = async (by: TestNode, extra: Record<string, unknown>) => {
      const id = by.newId();
      const r = await push(
        w.stand,
        by,
        await by.op("tool_checkout", id, "append", {
          site_id: SITE_1,
          asset_id: w.wrench,
          person_id: w.technician.actor.actor_id,
          ...extra,
        }),
      );
      return { id, ...r };
    };
    const ok = await out(w.technician, {});
    expect(ok.accepted).toBe(true);
    expect((await out(w.technician, { asset_id: w.press })).reason).toBe("tool_site");
    expect((await out(w.technician, { person_id: w.outsider.actor.actor_id })).reason).toBe(
      "tool_holder_out_of_site",
    );
    expect((await out(w.technician, { person_id: w.technician.newId() })).reason).toBe(
      "fk_missing: person_id",
    );
    // an operator only for themselves
    expect((await out(w.operator, {})).accepted).toBe(false);
    expect((await out(w.operator, { person_id: w.operator.actor.actor_id })).accepted).toBe(true);
    // the same tool again: accepted — out twice is a state, not a refusal
    expect((await out(w.manager, {})).accepted).toBe(true);
    const back = async (by: TestNode, extra: Record<string, unknown>) =>
      push(
        w.stand,
        by,
        await by.op("tool_checkin", by.newId(), "append", {
          site_id: SITE_1,
          asset_id: w.wrench,
          checkout_id: ok.id,
          ...extra,
        }),
      );
    expect((await back(w.technician, { asset_id: w.meter })).reason).toBe("tool_checkin_mismatch");
    expect((await back(w.operator, {})).accepted).toBe(false);
    expect((await back(w.technician, {})).accepted).toBe(true);
    // a second check-in of the same checkout is kept and changes nothing
    expect((await back(w.manager, {})).accepted).toBe(true);
  });

  it("two people check the same tool out offline: both facts, out twice, a card for the second, nothing in Needs attention; «I have it» resolves it", async () => {
    const stand = await createStand({ seed: 10603 });
    const assetId = stand.system.newId();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("asset", assetId, "create", { site_id: SITE_1, name: "Crimper" }),
    ]);
    const annCtx = actor("ann10603", "technician", [SITE_1]);
    const bobCtx = actor("bob10603", "operator", [SITE_1]);
    const ann = await createClient(stand, { seed: 1, actor: annCtx });
    const bob = await createClient(stand, { seed: 2, actor: bobCtx });
    await syncOnce(ann, stand.authority);
    await syncOnce(bob, stand.authority);
    const checkout = (person: string) => ({
      entity: "tool_checkout",
      kind: "append" as const,
      payload: { site_id: SITE_1, asset_id: assetId, person_id: person },
    });
    await ann.localWrite(checkout(annCtx.actor_id));
    stand.clock.advance(60_000);
    await bob.localWrite(checkout(bobCtx.actor_id));
    for (let i = 0; i < 2; i++) for (const c of [bob, ann]) await syncOnce(c, stand.authority);
    for (const c of [ann, bob]) {
      expect(c.attention()).toEqual([]);
      const state = stateOf(c, assetId);
      expect(state.kind).toBe("twice");
      expect(state.open.map((o) => o.person_id)).toEqual([annCtx.actor_id, bobCtx.actor_id]);
      expect(toolConflictsFor([state], bobCtx.actor_id)).toHaveLength(1);
      expect(toolConflictsFor([state], annCtx.actor_id)).toHaveLength(0);
    }
    // Bob has it: Ann (a technician) is not needed — Bob, an operator, may only close his own, so
    // «I have it» is Ann's to say for him; she checks hers in.
    const annOpen = stateOf(ann, assetId).open[0];
    await ann.localWrite({
      entity: "tool_checkin",
      kind: "append",
      payload: { site_id: SITE_1, asset_id: assetId, checkout_id: annOpen?.id },
    });
    for (let i = 0; i < 2; i++) for (const c of [ann, bob]) await syncOnce(c, stand.authority);
    for (const c of [ann, bob]) {
      const state = stateOf(c, assetId);
      expect(state.kind).toBe("out");
      expect(state.open[0]?.person_id).toBe(bobCtx.actor_id);
      expect(toolConflictsFor([state], bobCtx.actor_id)).toEqual([]);
      expect(c.attention()).toEqual([]);
    }
  });
});

function stateOf(client: ClientNode, assetId: string): ToolState {
  const view = client.view();
  const states = toolStates(
    toolFactRows(view.scan("tool_checkout")),
    toolFactRows(view.scan("tool_checkin")),
    0,
    [assetId],
  );
  return states.get(assetId) as ToolState;
}

describe("property: offline races never lose a fact (contracts §106.4)", () => {
  type Step =
    | { k: "out"; who: number; tool: number }
    | { k: "in"; who: number; tool: number }
    | { k: "sync"; who: number };
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ k: fc.constant("out" as const), who: fc.nat(2), tool: fc.nat(1) }),
    fc.record({ k: fc.constant("in" as const), who: fc.nat(2), tool: fc.nat(1) }),
    fc.record({ k: fc.constant("sync" as const), who: fc.nat(2) }),
  );

  it("random checkouts and check-ins by two or three people offline: every fact accepted and on every replica, the same state everywhere, a card exactly for the later open checkouts, nothing in Needs attention", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 100_000 }),
        fc.array(fc.constantFrom<ActorCtx["role"]>("technician", "operator", "manager"), {
          minLength: 2,
          maxLength: 3,
        }),
        fc.array(step, { minLength: 1, maxLength: 14 }),
        async (seed, roles, steps) => {
          const stand = await createStand({ seed: 50_000 + seed });
          const tools: string[] = [];
          for (const name of ["Crimper", "Meter"]) {
            const id = stand.system.newId();
            tools.push(id);
            await pushAccepted(stand.authority, stand.system, [
              await stand.system.op("asset", id, "create", { site_id: SITE_1, name }),
            ]);
          }
          const people: Array<{ client: ClientNode; ctx: ActorCtx; actor: Actor }> = [];
          for (const [i, role] of roles.entries()) {
            const ctx = actor(`tl${seed}p${i}`, role, [SITE_1]);
            const client = await createClient(stand, { seed: seed * 10 + i + 1, actor: ctx });
            await syncOnce(client, stand.authority);
            people.push({ client, ctx, actor: toActor(ctx) });
          }
          let outs = 0;
          let ins = 0;
          for (const s of steps) {
            const p = people[s.who % people.length];
            if (!p) continue;
            stand.clock.advance(500);
            if (s.k === "sync") {
              await syncOnce(p.client, stand.authority);
              continue;
            }
            const tool = tools[s.tool % tools.length] as string;
            const state = stateOf(p.client, tool);
            const view = p.client.view();
            const ctx = readContext(view.lookup, view.scan);
            // What the Tool section writes: the check-ins of the open checkouts the person may
            // close (a hand-over, or Check in), then the checkout for themselves (Check out).
            const closable = state.open.filter(
              (o) =>
                canWrite(
                  p.actor,
                  "tool_checkin",
                  "append",
                  { site_id: SITE_1, asset_id: tool, checkout_id: o.id, by: p.ctx.actor_id },
                  undefined,
                  ctx,
                ).ok,
            );
            for (const o of closable) {
              await p.client.localWrite({
                entity: "tool_checkin",
                kind: "append",
                payload: { site_id: SITE_1, asset_id: tool, checkout_id: o.id },
              });
              ins++;
            }
            if (s.k === "out") {
              await p.client.localWrite({
                entity: "tool_checkout",
                kind: "append",
                payload: { site_id: SITE_1, asset_id: tool, person_id: p.ctx.actor_id },
              });
              outs++;
            }
          }
          for (let round = 0; round < 2; round++)
            for (const p of people) await syncOnce(p.client, stand.authority);

          // every fact accepted and kept
          const store = stand.authority.store;
          expect([...store.scan("tool_checkout")]).toHaveLength(outs);
          expect([...store.scan("tool_checkin")]).toHaveLength(ins);
          // the oracle: open = checkouts no check-in names; the second ones = all but the first
          // by op clock
          const checkouts = toolFactRows(store.scan("tool_checkout"));
          const closed = new Set(
            toolFactRows(store.scan("tool_checkin")).map((r) => r.fields.checkout_id),
          );
          for (const tool of tools) {
            const open = checkouts
              .filter((c) => c.fields.asset_id === tool && !closed.has(c.id))
              .sort(compareToolFacts);
            const seconds = open.slice(1);
            for (const p of people) {
              expect(p.client.attention()).toEqual([]);
              expect(p.client.pendingOps()).toEqual([]);
              const state = stateOf(p.client, tool);
              expect(state.open.map((o) => o.id)).toEqual(open.map((o) => o.id));
              expect(secondCheckouts(state).map((o) => o.id)).toEqual(seconds.map((o) => o.id));
              const card = toolConflictsFor([state], p.ctx.actor_id).length === 1;
              expect(card).toBe(
                seconds.some(
                  (o) => o.fields.person_id === p.ctx.actor_id || o.fields.by === p.ctx.actor_id,
                ),
              );
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
