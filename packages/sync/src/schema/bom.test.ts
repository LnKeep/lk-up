// The machine's bill of materials through the authority (contracts §80.1–80.2): `bom_qty_invalid`
// — a compatibility row's `qty`, when set, is a finite number above zero, whole for a part counted
// in a count unit — and `bom_duplicate` — a second live row for the same part and machine that
// carries a quantity (without one it stays §35's `duplicate_compatibility`). Units and a property
// (fast-check) over random adds, quantity edits and removals against a reference model.

import { bomQtyValid } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  type Stand,
  type TestNode,
} from "../testkit.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  technician: TestNode;
  /** Two machines of site 1. */
  assets: [string, string];
  /** A part counted in pieces and one sold by the metre. */
  parts: { pc: string; m: string };
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed });
  const manager = await createTestNode({
    seed: seed + 10,
    actor: actor(`bommanager${seed}`, "manager", [SITE_1]),
    clock: stand.clock,
  });
  const technician = await createTestNode({
    seed: seed + 20,
    actor: actor(`bomtech${seed}`, "technician", [SITE_1]),
    clock: stand.clock,
  });
  for (const n of [manager, technician]) await enrol(stand, n);
  const assets: [string, string] = [manager.newId(), manager.newId()];
  const parts = { pc: manager.newId(), m: manager.newId() };
  await pushAccepted(stand.authority, manager, [
    await manager.op("asset", assets[0], "create", { site_id: SITE_1, name: "Press" }),
    await manager.op("asset", assets[1], "create", { site_id: SITE_1, name: "Oven" }),
    // no unit: the catalog's default, `pc`
    await manager.op("part", parts.pc, "create", { site_id: SITE_1, name: "Bearing" }),
    await manager.op("part", parts.m, "create", { site_id: SITE_1, name: "Hose", unit: "m" }),
  ]);
  return { stand, manager, technician, assets, parts };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  stand.clock.advance(1000);
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

function fieldsOf(w: World, id: string): Record<string, unknown> {
  const s = w.stand.authority.store.get("part_compatibility", id);
  return s?.cls === "editable" ? s.fields : {};
}

describe("bom_qty_invalid (contracts §80.1)", () => {
  it("refuses zero, a negative and a fraction of a count unit; null and decimals of other units pass", async () => {
    const w = await world(80);
    const create = async (part: string, asset: string, qty: number | null) =>
      push(
        w.stand,
        w.manager,
        await w.manager.op("part_compatibility", w.manager.newId(), "create", {
          site_id: SITE_1,
          part_id: part,
          asset_id: asset,
          qty,
        }),
      );
    expect((await create(w.parts.pc, w.assets[0], 0)).reason).toBe("bom_qty_invalid");
    expect((await create(w.parts.pc, w.assets[0], -2)).reason).toBe("bom_qty_invalid");
    expect((await create(w.parts.pc, w.assets[0], 1.5)).reason).toBe("bom_qty_invalid");
    expect((await create(w.parts.m, w.assets[0], 0)).reason).toBe("bom_qty_invalid");
    expect((await create(w.parts.m, w.assets[0], 2.5)).accepted).toBe(true);
    expect((await create(w.parts.pc, w.assets[1], null)).accepted).toBe(true);
    expect((await create(w.parts.pc, w.assets[0], 4)).accepted).toBe(true);
  });

  it("judges an update of the quantity against the stored part; clearing it is «fits» again", async () => {
    const w = await world(81);
    const id = w.manager.newId();
    let r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part_compatibility", id, "create", {
        site_id: SITE_1,
        part_id: w.parts.pc,
        asset_id: w.assets[0],
      }),
    );
    expect(r.accepted).toBe(true);
    const update = async (payload: Record<string, unknown>) =>
      push(w.stand, w.manager, await w.manager.op("part_compatibility", id, "update", payload));
    expect((await update({ qty: 0.5 })).reason).toBe("bom_qty_invalid");
    expect((await update({ qty: 3 })).accepted).toBe(true);
    expect(fieldsOf(w, id).qty).toBe(3);
    // the note alone does not re-judge the quantity
    expect((await update({ note: "Drive side" })).accepted).toBe(true);
    expect((await update({ qty: null })).accepted).toBe(true);
    expect(fieldsOf(w, id).qty).toBeNull();
    // the matrix stays the compatibility's: a technician sets no quantity
    r = await push(
      w.stand,
      w.technician,
      await w.technician.op("part_compatibility", id, "update", { qty: 2 }),
    );
    expect(r.accepted).toBe(false);
    expect(r.reason).not.toBe("bom_qty_invalid");
  });
});

describe("bom_duplicate (contracts §80.2)", () => {
  it("a second live row with a quantity is bom_duplicate, without one duplicate_compatibility; a removed row frees the pair", async () => {
    const w = await world(82);
    const first = w.manager.newId();
    const row = (id: string, qty: number | null) =>
      w.manager.op("part_compatibility", id, "create", {
        site_id: SITE_1,
        part_id: w.parts.pc,
        asset_id: w.assets[0],
        qty,
      });
    expect((await push(w.stand, w.manager, await row(first, null))).accepted).toBe(true);
    expect((await push(w.stand, w.manager, await row(w.manager.newId(), 2))).reason).toBe(
      "bom_duplicate",
    );
    expect((await push(w.stand, w.manager, await row(w.manager.newId(), null))).reason).toBe(
      "duplicate_compatibility",
    );
    // the existing row takes the quantity instead
    const r = await push(
      w.stand,
      w.manager,
      await w.manager.op("part_compatibility", first, "update", { qty: 2 }),
    );
    expect(r.accepted).toBe(true);
    await push(w.stand, w.manager, await w.manager.op("part_compatibility", first, "delete", {}));
    expect((await push(w.stand, w.manager, await row(w.manager.newId(), 6))).accepted).toBe(true);
  });
});

describe("the BOM, property", () => {
  const qty = fc.option(fc.constantFrom(-1, 0, 0.5, 1, 2, 2.5, 12), { nil: null });

  it("whatever adds, quantity edits and removals arrive: one live row per part and machine, every live quantity valid, and an op is refused exactly when the model says so", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            what: fc.constantFrom("add", "add", "qty", "remove"),
            part: fc.constantFrom("pc" as const, "m" as const),
            asset: fc.constantFrom(0, 1),
            qty,
            pick: fc.nat(),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        async (steps) => {
          const w = await world(83);
          const unit = { pc: "pc", m: "m" };
          // the model: row id → its pair and quantity, live rows only
          const live = new Map<string, { pair: string; unit: string; qty: number | null }>();
          for (const s of steps) {
            const rows = [...live.keys()];
            if (s.what === "add" || rows.length === 0) {
              const id = w.manager.newId();
              const pair = `${s.part}|${s.asset}`;
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("part_compatibility", id, "create", {
                  site_id: SITE_1,
                  part_id: w.parts[s.part],
                  asset_id: w.assets[s.asset],
                  qty: s.qty,
                }),
              );
              const taken = [...live.values()].some((x) => x.pair === pair);
              const expected = taken
                ? s.qty === null
                  ? "duplicate_compatibility"
                  : "bom_duplicate"
                : s.qty !== null && !bomQtyValid(s.qty, unit[s.part])
                  ? "bom_qty_invalid"
                  : null;
              expect(r.reason).toBe(expected);
              if (r.accepted) live.set(id, { pair, unit: unit[s.part], qty: s.qty });
              continue;
            }
            const id = rows[s.pick % rows.length] as string;
            const row = live.get(id) as { pair: string; unit: string; qty: number | null };
            if (s.what === "remove") {
              const r = await push(
                w.stand,
                w.manager,
                await w.manager.op("part_compatibility", id, "delete", {}),
              );
              expect(r.accepted).toBe(true);
              live.delete(id);
              continue;
            }
            const r = await push(
              w.stand,
              w.manager,
              await w.manager.op("part_compatibility", id, "update", { qty: s.qty }),
            );
            const bad = s.qty !== null && !bomQtyValid(s.qty, row.unit);
            expect(r.reason).toBe(bad ? "bom_qty_invalid" : null);
            if (r.accepted) row.qty = s.qty;
          }
          // the authority holds exactly the model's live rows, one per pair, valid quantities
          const pairs = new Set<string>();
          let count = 0;
          for (const st of w.stand.authority.store.scan("part_compatibility")) {
            if (st.cls !== "editable" || st.fields.deleted_at != null) continue;
            count++;
            const pair = `${st.fields.part_id}|${st.fields.asset_id}`;
            if (pairs.has(pair)) return false;
            pairs.add(pair);
            const model = live.get(st.entity_id);
            if (!model || (st.fields.qty ?? null) !== model.qty) return false;
            const q = st.fields.qty;
            if (q != null && !bomQtyValid(q, model.unit)) return false;
          }
          return count === live.size;
        },
      ),
      { numRuns: 30 },
    );
  });
});
