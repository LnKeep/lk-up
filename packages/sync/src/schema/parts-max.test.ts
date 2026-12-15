// A part's maximum through the authority (contracts §72.1): `part_max_below_min` — after any
// accepted create or update, a live part with both `min_qty` and `max_qty` set has the maximum at
// or above the minimum; an update that carries one of them is checked against the other as
// stored. Units and a property (fast-check) over random sequences of ops.

import { maxBelowMin } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  SITE_1,
  type Stand,
  type TestNode,
} from "../testkit.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  technician: TestNode;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const manager = await createTestNode({
    seed: seed + 10,
    actor: actor(`pmaxmanager${seed}`, "manager", [SITE_1]),
    clock: stand.clock,
  });
  const technician = await createTestNode({
    seed: seed + 20,
    actor: actor(`pmaxtech${seed}`, "technician", [SITE_1]),
    clock: stand.clock,
  });
  for (const n of [manager, technician]) await enrol(stand, n);
  return { stand, manager, technician };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

function fieldsOf(w: World, id: string): Record<string, unknown> {
  const s = w.stand.authority.store.get("part", id);
  return s?.cls === "editable" ? s.fields : {};
}

describe("part_max_below_min (contracts §72.1)", () => {
  it("refuses a maximum below the minimum on a create and on either field of an update; equal is fine", async () => {
    const w = await world(72);
    const id = w.manager.newId();
    const create = (min: number | null, max: number | null) =>
      w.manager.op("part", w.manager.newId(), "create", {
        site_id: SITE_1,
        name: "Bearing",
        min_qty: min,
        max_qty: max,
      });
    expect((await push(w.stand, w.manager, await create(10, 5))).reason).toBe("part_max_below_min");
    expect((await push(w.stand, w.manager, await create(10, 10))).accepted).toBe(true);
    expect((await push(w.stand, w.manager, await create(null, 3))).accepted).toBe(true);
    expect((await push(w.stand, w.manager, await create(3, null))).accepted).toBe(true);
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", id, "create", {
        site_id: SITE_1,
        name: "Belt",
        min_qty: 10,
        max_qty: 50,
      }),
    );
    expect(r.accepted).toBe(true);
    w.stand.clock.advance(1000);
    // the maximum alone below the stored minimum
    r = await push(w.stand, w.manager, await w.manager.op("part", id, "update", { max_qty: 9 }));
    expect(r.reason).toBe("part_max_below_min");
    // the minimum alone above the stored maximum
    r = await push(w.stand, w.manager, await w.manager.op("part", id, "update", { min_qty: 51 }));
    expect(r.reason).toBe("part_max_below_min");
    // both together, consistent: fine
    r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part", id, "update", { min_qty: 60, max_qty: 80 }),
    );
    expect(r.accepted).toBe(true);
    expect(fieldsOf(w, id)).toMatchObject({ min_qty: 60, max_qty: 80 });
    // clearing the maximum frees the minimum
    w.stand.clock.advance(1000);
    r = await push(w.stand, w.manager, await w.manager.op("part", id, "update", { max_qty: null }));
    expect(r.accepted).toBe(true);
    r = await push(w.stand, w.manager, await w.manager.op("part", id, "update", { min_qty: 99 }));
    expect(r.accepted).toBe(true);
    // a negative maximum is the schema's, not the invariant's
    r = await push(w.stand, w.manager, await w.manager.op("part", id, "update", { max_qty: -1 }));
    expect(r.accepted).toBe(false);
    expect(r.reason).not.toBe("part_max_below_min");
    // the matrix stays the catalog's: a technician sets no maximum
    r = await push(
      w.stand,
      w.technician,
      await w.technician.op("part", id, "update", { max_qty: 200 }),
    );
    expect(r.reason).toBe("technician may not update part");
  });
});

describe("part_max_below_min, property", () => {
  const qty = fc.option(fc.constantFrom(0, 1, 5, 10, 10.5, 50), { nil: null });

  it("whatever creates and updates arrive, a live part never holds a maximum below its minimum, and an op is refused exactly when it would leave one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            what: fc.constantFrom("create", "min", "max", "both"),
            min: qty,
            max: qty,
            pick: fc.nat(),
          }),
          { minLength: 1, maxLength: 14 },
        ),
        async (steps) => {
          const w = await world(90);
          const ids: string[] = [];
          for (const s of steps) {
            w.stand.clock.advance(1000);
            let op: Op;
            let next: { min: unknown; max: unknown };
            if (s.what === "create" || ids.length === 0) {
              const id = w.manager.newId();
              op = await w.manager.op("part", id, "create", {
                site_id: SITE_1,
                name: "Part",
                min_qty: s.min,
                max_qty: s.max,
              });
              next = { min: s.min, max: s.max };
              const r = await push(w.stand, w.manager, op);
              expect(r.accepted).toBe(!maxBelowMin(s.min, s.max));
              if (!r.accepted) expect(r.reason).toBe("part_max_below_min");
              if (r.accepted) ids.push(id);
              continue;
            }
            const id = ids[s.pick % ids.length] as string;
            const before = fieldsOf(w, id);
            const payload: Record<string, unknown> = {};
            if (s.what !== "max") payload.min_qty = s.min;
            if (s.what !== "min") payload.max_qty = s.max;
            next = {
              min: "min_qty" in payload ? payload.min_qty : before.min_qty,
              max: "max_qty" in payload ? payload.max_qty : before.max_qty,
            };
            op = await w.manager.op("part", id, "update", payload);
            const r = await push(w.stand, w.manager, op);
            const bad = maxBelowMin(next.min as number | null, next.max as number | null);
            expect(r.accepted).toBe(!bad);
            if (bad) expect(r.reason).toBe("part_max_below_min");
          }
          for (const st of w.stand.authority.store.scan("part")) {
            if (st.cls !== "editable" || st.fields.deleted_at != null) continue;
            const min = st.fields.min_qty as number | null | undefined;
            const max = st.fields.max_qty as number | null | undefined;
            if (maxBelowMin(min, max)) return false;
          }
          return true;
        },
      ),
      { numRuns: 30 },
    );
  });
});
