// Floor plans through the authority (contracts §102.6): `floor_plan_pin_out_of_scope` — a pin's
// asset stands at the pin's location or below it (its own location, else its machine's), all of
// the pin's site; `floor_plan_pin_taken` — one live pin per asset on a plan, a delete frees it; a
// drag (x / y only) is never judged again. Units, then a model-based property (fast-check) over
// random location trees, assets and pins against a slow oracle of its own.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op, OpKind } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { FLOOR_PLAN_PIN_OUT_OF_SCOPE, FLOOR_PLAN_PIN_TAKEN } from "./floor-plans.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  technician: TestNode;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const node = (name: string, role: "manager" | "technician", n: number) =>
    createTestNode({
      seed: seed + n,
      actor: actor(`${name}${seed}`, role, [SITE_1, SITE_2]),
      clock: stand.clock,
    });
  const manager = await node("fpmanager", "manager", 10);
  const technician = await node("fptech", "technician", 20);
  for (const n of [manager, technician]) await enrol(stand, n);
  return { stand, manager, technician };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

async function write(
  w: World,
  entity: string,
  id: string,
  kind: OpKind,
  payload: Record<string, unknown>,
) {
  return push(w.stand, w.manager, await w.manager.op(entity, id, kind, payload));
}

async function create(w: World, entity: string, payload: Record<string, unknown>) {
  const id = w.manager.newId();
  const r = await write(w, entity, id, "create", payload);
  if (!r.accepted) throw new Error(`${entity} create refused: ${r.reason}`);
  return id;
}

async function pin(w: World, site_id: string, location_id: string, asset_id: string) {
  const id = w.manager.newId();
  return {
    id,
    ...(await write(w, "floor_plan_pin", id, "create", {
      site_id,
      location_id,
      asset_id,
      x: 40,
      y: 60,
    })),
  };
}

describe("floor plans (contracts §102.6)", () => {
  it("a pin's asset stands at the plan's location or below, on the pin's site", async () => {
    const w = await world(10201);
    const hall = await create(w, "location", { site_id: SITE_1, name: "Hall" });
    const line = await create(w, "location", { site_id: SITE_1, name: "Line 1", parent_id: hall });
    const cell = await create(w, "location", { site_id: SITE_1, name: "Cell", parent_id: line });
    const yard = await create(w, "location", { site_id: SITE_2, name: "Yard" });
    const press = await create(w, "asset", { site_id: SITE_1, name: "Press", location_id: line });
    const motor = await create(w, "asset", { site_id: SITE_1, name: "Motor", parent_id: press });
    const loose = await create(w, "asset", { site_id: SITE_1, name: "Loose" });
    const tank = await create(w, "asset", { site_id: SITE_2, name: "Tank", location_id: yard });

    expect((await pin(w, SITE_1, line, press)).accepted).toBe(true);
    expect((await pin(w, SITE_1, hall, press)).accepted).toBe(true);
    expect((await pin(w, SITE_1, hall, motor)).accepted).toBe(true);
    expect((await pin(w, SITE_1, cell, press)).reason).toBe(FLOOR_PLAN_PIN_OUT_OF_SCOPE);
    expect((await pin(w, SITE_1, hall, loose)).reason).toBe(FLOOR_PLAN_PIN_OUT_OF_SCOPE);
    expect((await pin(w, SITE_1, hall, tank)).reason).toBe(FLOOR_PLAN_PIN_OUT_OF_SCOPE);
    expect((await pin(w, SITE_2, line, press)).reason).toBe(FLOOR_PLAN_PIN_OUT_OF_SCOPE);
    expect((await pin(w, SITE_2, yard, tank)).accepted).toBe(true);
    expect((await pin(w, SITE_1, hall, w.manager.newId())).reason).toBe("fk_missing: asset_id");
    // the matrix: a technician places no pin
    const byTech = await push(
      w.stand,
      w.technician,
      await w.technician.op("floor_plan_pin", w.technician.newId(), "create", {
        site_id: SITE_1,
        location_id: cell,
        asset_id: press,
        x: 1,
        y: 1,
      }),
    );
    expect(byTech.reason).toBe("technician may not create floor_plan_pin");
  });

  it("one live pin per asset on a plan; a delete frees it; a drag is never judged again", async () => {
    const w = await world(10202);
    const hall = await create(w, "location", { site_id: SITE_1, name: "Hall" });
    const line = await create(w, "location", { site_id: SITE_1, name: "Line", parent_id: hall });
    const press = await create(w, "asset", { site_id: SITE_1, name: "Press", location_id: line });
    const oven = await create(w, "asset", { site_id: SITE_1, name: "Oven", location_id: line });
    const first = await pin(w, SITE_1, hall, press);
    expect(first.accepted).toBe(true);
    expect((await pin(w, SITE_1, hall, press)).reason).toBe(FLOOR_PLAN_PIN_TAKEN);
    expect((await pin(w, SITE_1, line, press)).accepted).toBe(true);
    const second = await pin(w, SITE_1, hall, oven);
    expect(second.accepted).toBe(true);
    expect(
      (await write(w, "floor_plan_pin", second.id, "update", { asset_id: press })).reason,
    ).toBe(FLOOR_PLAN_PIN_TAKEN);
    // a drag
    expect(
      (await write(w, "floor_plan_pin", first.id, "update", { x: 10.25, y: 90 })).accepted,
    ).toBe(true);
    // the press moves to another hall: its old pin still drags, a new one is refused
    const other = await create(w, "location", { site_id: SITE_1, name: "Hall 2" });
    expect((await write(w, "asset", press, "update", { location_id: other })).accepted).toBe(true);
    expect((await write(w, "floor_plan_pin", first.id, "update", { x: 11 })).accepted).toBe(true);
    expect(
      (await write(w, "floor_plan_pin", first.id, "update", { location_id: line })).reason,
    ).toBe(FLOOR_PLAN_PIN_OUT_OF_SCOPE);
    // a delete frees the place
    expect(
      (await write(w, "floor_plan_pin", second.id, "delete", { deleted_at: 1 })).accepted,
    ).toBe(true);
    expect((await pin(w, SITE_1, hall, oven)).accepted).toBe(true);
    // the asset and the location are deleted with pins still on them (pins never block a delete)
    expect((await write(w, "asset", oven, "delete", { deleted_at: 1 })).accepted).toBe(true);
    expect((await pin(w, SITE_1, line, oven)).reason).toBe("parent_deleted: asset");
  });

  it("model: random trees, assets and pins are accepted exactly when the slow oracle says so", async () => {
    type Step =
      | { k: "loc"; parent: number | null; site: 0 | 1 }
      | { k: "asset"; loc: number | null; parent: number | null; site: 0 | 1 }
      | { k: "pin"; loc: number; asset: number; otherSite: boolean }
      | { k: "unpin"; pin: number };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        k: fc.constant("loc" as const),
        parent: fc.option(fc.nat(9), { nil: null, freq: 3 }),
        site: fc.constantFrom(0 as const, 1 as const),
      }),
      fc.record({
        k: fc.constant("asset" as const),
        loc: fc.option(fc.nat(9), { nil: null, freq: 4 }),
        parent: fc.option(fc.nat(9), { nil: null }),
        site: fc.constantFrom(0 as const, 1 as const),
      }),
      {
        weight: 3,
        arbitrary: fc.record({
          k: fc.constant("pin" as const),
          loc: fc.nat(9),
          asset: fc.nat(9),
          otherSite: fc.nat(5).map((n) => n === 0),
        }),
      },
      fc.record({ k: fc.constant("unpin" as const), pin: fc.nat(9) }),
    );
    const SITES = [SITE_1, SITE_2] as const;
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 3, maxLength: 30 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        async (steps, seed) => {
          const w = await world(seed);
          const locs: Array<{ id: string; site: string; parent: number | null }> = [];
          const assets: Array<{
            id: string;
            site: string;
            loc: number | null;
            parent: number | null;
          }> = [];
          const pins: Array<{ id: string; loc: number; asset: number; live: boolean }> = [];
          // The slow oracle: walk up the asset chain to a location, then up the location chain.
          const placeOf = (a: number): number | null => {
            const seen = new Set<number>();
            let cur: number | null = a;
            while (cur !== null && !seen.has(cur)) {
              seen.add(cur);
              const row: (typeof assets)[number] | undefined = assets[cur];
              if (!row) return null;
              if (row.loc !== null) return row.loc;
              cur = row.parent;
            }
            return null;
          };
          const below = (l: number, top: number): boolean => {
            const seen = new Set<number>();
            let cur: number | null = l;
            while (cur !== null && !seen.has(cur)) {
              if (cur === top) return true;
              seen.add(cur);
              cur = locs[cur]?.parent ?? null;
            }
            return false;
          };
          for (const s of steps) {
            if (s.k === "loc") {
              const parent = s.parent !== null && locs.length > 0 ? s.parent % locs.length : null;
              const site = parent !== null ? (locs[parent]?.site ?? SITES[s.site]) : SITES[s.site];
              const id = await create(w, "location", {
                site_id: site,
                name: `L${locs.length}`,
                parent_id: parent === null ? null : locs[parent]?.id,
              });
              locs.push({ id, site, parent });
            } else if (s.k === "asset") {
              // A location of the list (its site), else a machine of the list (its site), else none.
              const at = s.loc !== null && locs.length > 0 ? s.loc % locs.length : null;
              const under =
                at === null && s.parent !== null && assets.length > 0
                  ? s.parent % assets.length
                  : null;
              const site =
                at !== null
                  ? (locs[at]?.site ?? SITES[s.site])
                  : under !== null
                    ? (assets[under]?.site ?? SITES[s.site])
                    : SITES[s.site];
              const id = await create(w, "asset", {
                site_id: site,
                name: `A${assets.length}`,
                location_id: at === null ? null : locs[at]?.id,
                parent_id: under === null ? null : assets[under]?.id,
              });
              assets.push({ id, site, loc: at, parent: under });
            } else if (s.k === "pin") {
              const l = locs[s.loc % Math.max(1, locs.length)];
              const a = assets[s.asset % Math.max(1, assets.length)];
              if (!l || !a) continue;
              const li = locs.indexOf(l);
              const ai = assets.indexOf(a);
              const site = s.otherSite ? (l.site === SITE_1 ? SITE_2 : SITE_1) : l.site;
              const place = placeOf(ai);
              const inScope =
                l.site === site && a.site === site && place !== null && below(place, li);
              const taken = pins.some((p) => p.live && p.loc === li && p.asset === ai);
              const expected = !inScope
                ? FLOOR_PLAN_PIN_OUT_OF_SCOPE
                : taken
                  ? FLOOR_PLAN_PIN_TAKEN
                  : null;
              const r = await pin(w, site, l.id, a.id);
              if (r.reason !== expected) return false;
              if (r.accepted) pins.push({ id: r.id, loc: li, asset: ai, live: true });
            } else {
              const p = pins[s.pin % Math.max(1, pins.length)];
              if (!p?.live) continue;
              const r = await write(w, "floor_plan_pin", p.id, "delete", { deleted_at: 1 });
              if (!r.accepted) return false;
              p.live = false;
            }
          }
          return true;
        },
      ),
      { numRuns: 60 },
    );
  }, 120_000);
});
