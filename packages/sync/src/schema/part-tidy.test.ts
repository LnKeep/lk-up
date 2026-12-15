// Parts tidy-up through the authority (contracts §94): an org-wide part's limits at a site
// (`part_site_limits_duplicate`, `part_site_limits_not_shared`, `part_max_below_min`), a merged
// part (`part_merge_invalid`, its code released across scopes) and the merge planner — units, and
// a property over random worlds: every planned op is accepted, the stock per site of the kept part
// and its duplicates is the same before and after, no live row references a duplicate, every old
// movement is still there unchanged, and planning again plans nothing. Asset templates' bills of
// materials (§96.1) name the kept part afterwards, the quantities of folded lines added. Contracts
// §109.7: the duplicates' vendor offers and what their reservations hold move to the kept part (a
// unit test and a property: every op accepted, nothing live names a duplicate, Σ held per work
// order and storeroom kept, one live offer per vendor and scope, at most one preferred).

import { reservationLines } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LocalWrite } from "../client.ts";
import type { Op } from "../op.ts";
import type { EntityState } from "../state.ts";
import {
  actor,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  SITE_2,
  type Stand,
  type TestNode,
} from "../testkit.ts";
import { mergeBomLines, PART_MERGE_CHUNK, planPartMerge } from "./part-tidy.ts";

interface World {
  stand: Stand;
  manager: TestNode;
  /** A manager of site 1 only. */
  manager1: TestNode;
  rooms: Record<string, string>;
  assets: Record<string, string[]>;
}

async function world(seed: number): Promise<World> {
  const stand = await createStand({ seed, systemWrites: true });
  const manager = await createTestNode({
    seed: seed + 10,
    actor: actor(`prtmanager${seed}`, "manager", [SITE_1, SITE_2]),
    clock: stand.clock,
  });
  const manager1 = await createTestNode({
    seed: seed + 20,
    actor: actor(`prtmanager1${seed}`, "manager", [SITE_1]),
    clock: stand.clock,
  });
  for (const n of [manager, manager1]) await enrol(stand, n);
  const { system } = stand;
  const rooms = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  await pushAccepted(stand.authority, system, [
    await system.op("storeroom", rooms[SITE_1] as string, "create", { site_id: SITE_1 }),
    await system.op("storeroom", rooms[SITE_2] as string, "create", { site_id: SITE_2 }),
  ]);
  const assets: Record<string, string[]> = { [SITE_1]: [], [SITE_2]: [] };
  const ops: Op[] = [];
  for (const site of [SITE_1, SITE_2]) {
    for (let i = 0; i < 2; i++) {
      const id = manager.newId();
      assets[site]?.push(id);
      ops.push(await manager.op("asset", id, "create", { site_id: site, name: `Press ${i}` }));
    }
  }
  await pushAccepted(stand.authority, manager, ops);
  return { stand, manager, manager1, rooms, assets };
}

const scan = (w: World) => (e: string) => w.stand.authority.store.scan(e);

async function push(w: World, node: TestNode, op: Op) {
  w.stand.clock.advance(1000);
  const res = await w.stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

async function create(
  w: World,
  entity: string,
  payload: Record<string, unknown>,
  node: TestNode = w.manager,
) {
  const id = node.newId();
  const r = await push(w, node, await node.op(entity, id, "create", payload));
  return { id, ...r };
}

function fields(w: World, entity: string, id: string): Record<string, unknown> {
  return w.stand.authority.store.get(entity, id)?.fields ?? {};
}

/** Pushes every chunk of a plan, one push per chunk; returns the refusals. */
async function apply(w: World, node: TestNode, chunks: LocalWrite[][]): Promise<string[]> {
  const refused: string[] = [];
  for (const chunk of chunks) {
    w.stand.clock.advance(1000);
    const ops: Op[] = [];
    for (const write of chunk) {
      ops.push(
        await node.op(write.entity, write.entity_id ?? node.newId(), write.kind, write.payload),
      );
    }
    const res = await w.stand.authority.push(ops, { node_id: node.node_id });
    for (const r of res.rejected) refused.push(r.reason);
  }
  return refused;
}

/** Σ live delta per site of the given parts. */
function stockBySite(w: World, partIds: readonly string[]): Map<string, number> {
  const ids = new Set(partIds);
  const out = new Map<string, number>();
  for (const m of w.stand.authority.store.scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (!ids.has(String(m.fields.part_id))) continue;
    const site = String(m.fields.site_id);
    out.set(site, Math.round(((out.get(site) ?? 0) + Number(m.fields.delta)) * 1e6) / 1e6);
  }
  for (const [k, v] of out) if (v === 0) out.delete(k);
  return out;
}

function movement(w: World, partId: string, site: string, delta: number) {
  return w.manager.op("inventory_movement", w.manager.newId(), "append", {
    site_id: site,
    part_id: partId,
    storeroom_id: w.rooms[site],
    delta,
    reason: delta > 0 ? "receipt" : "consumption",
  });
}

describe("part_site_limits (contracts §94.1)", () => {
  it("only an org-wide part, one live row per site, the maximum never below the minimum", async () => {
    const w = await world(9401);
    const org = await create(w, "part", { site_id: null, name: "Bearing", code: "ORG-1" });
    const site = await create(w, "part", { site_id: SITE_1, name: "Seal", code: "S-1" });
    const row = await create(w, "part_site_limits", {
      site_id: SITE_2,
      part_id: org.id,
      min_qty: 4,
      max_qty: 12,
    });
    expect(row.accepted).toBe(true);
    // a second live row for the pair
    expect(
      (await create(w, "part_site_limits", { site_id: SITE_2, part_id: org.id, min_qty: 1 }))
        .reason,
    ).toBe("part_site_limits_duplicate");
    // another site is fine
    expect(
      (await create(w, "part_site_limits", { site_id: SITE_1, part_id: org.id, min_qty: 1 }))
        .accepted,
    ).toBe(true);
    // a site's part keeps its limits itself
    expect(
      (await create(w, "part_site_limits", { site_id: SITE_1, part_id: site.id, min_qty: 1 }))
        .reason,
    ).toBe("part_site_limits_not_shared");
    // max below min, on a create and on an update carrying one of the two
    expect(
      (
        await create(w, "part_site_limits", {
          site_id: SITE_2,
          part_id: org.id,
          min_qty: 5,
          max_qty: 2,
        })
      ).reason,
    ).not.toBeNull();
    const r = await push(
      w,
      w.manager,
      await w.manager.op("part_site_limits", row.id, "update", { min_qty: 20 }),
    );
    expect(r.reason).toBe("part_max_below_min");
    // removing it and adding it again is a new row
    await push(w, w.manager, await w.manager.op("part_site_limits", row.id, "delete", {}));
    expect(
      (await create(w, "part_site_limits", { site_id: SITE_2, part_id: org.id, min_qty: 3 }))
        .accepted,
    ).toBe(true);
    // a manager of site 1 only may not set site 2's limits
    const other = await create(w, "part", { site_id: null, name: "Belt", code: "ORG-2" });
    expect(
      (
        await create(
          w,
          "part_site_limits",
          { site_id: SITE_2, part_id: other.id, min_qty: 1 },
          w.manager1,
        )
      ).reason,
    ).toMatch(/outside|may not/i);
  });
});

describe("merged_into_id (contracts §94.2)", () => {
  it("names a live, unmerged part other than itself; a merged part's code no longer blocks across scopes", async () => {
    const w = await world(9402);
    const a = await create(w, "part", { site_id: SITE_1, name: "Bearing", code: "BRG-1" });
    const b = await create(w, "part", { site_id: SITE_2, name: "Bearing", code: "BRG-1" });
    const c = await create(w, "part", { site_id: SITE_1, name: "Other", code: "X-1" });
    const upd = async (id: string, payload: Record<string, unknown>) =>
      push(w, w.manager, await w.manager.op("part", id, "update", payload));
    expect((await upd(a.id, { merged_into_id: a.id })).reason).toBe("part_merge_invalid");
    expect((await upd(a.id, { merged_into_id: w.manager.newId() })).reason).not.toBeNull();
    // A cannot go org-wide while B holds its code …
    expect((await upd(a.id, { site_id: null })).reason).toBe("part_code_taken");
    // … until B is merged into it
    expect((await upd(b.id, { merged_into_id: a.id })).accepted).toBe(true);
    expect((await upd(a.id, { site_id: null })).accepted).toBe(true);
    // a part merged into A is never a kept part, nor is A merged into it
    expect((await upd(c.id, { merged_into_id: b.id })).reason).toBe("part_merge_invalid");
    // a deleted kept part takes no more merges
    await push(w, w.manager, await w.manager.op("part", c.id, "delete", {}));
    const d = await create(w, "part", { site_id: SITE_1, name: "D", code: "D-1" });
    expect((await upd(d.id, { merged_into_id: c.id })).reason).toBe("part_merge_invalid");
    // undoing an unfinished merge is fine
    expect((await upd(b.id, { merged_into_id: null })).accepted).toBe(true);
  });
});

describe("planPartMerge (contracts §94.2)", () => {
  it("two sites' duplicates → one org-wide part: stock per site kept, rows re-pointed, the BOM quantity kept, limits per site", async () => {
    const w = await world(9403);
    const [a1, a2] = w.assets[SITE_1] as [string, string];
    const [b1] = w.assets[SITE_2] as [string];
    const kept = await create(w, "part", {
      site_id: SITE_1,
      name: "Bearing 6204",
      code: "P-0042",
      min_qty: 2,
      max_qty: 10,
      unit_cost: 3,
    });
    const dup = await create(w, "part", {
      site_id: SITE_2,
      name: "Bearing 6204-2RS",
      code: "P-0042",
      min_qty: 5,
      max_qty: 20,
      unit_cost: 4,
    });
    const dup2 = await create(w, "part", { site_id: SITE_1, name: "Brg 6204", code: "P-0043" });
    for (const op of [
      await movement(w, kept.id, SITE_1, 7),
      await movement(w, dup.id, SITE_2, 12),
      await movement(w, dup.id, SITE_2, -3),
      await movement(w, dup2.id, SITE_1, 2),
    ]) {
      expect((await push(w, w.manager, op)).accepted).toBe(true);
    }
    await create(w, "part_compatibility", { site_id: SITE_1, part_id: kept.id, asset_id: a1 });
    await create(w, "part_compatibility", {
      site_id: SITE_1,
      part_id: dup2.id,
      asset_id: a1,
      qty: 2,
    });
    await create(w, "part_compatibility", { site_id: SITE_1, part_id: dup2.id, asset_id: a2 });
    const fitB = await create(w, "part_compatibility", {
      site_id: SITE_2,
      part_id: dup.id,
      asset_id: b1,
    });
    const comp = await create(w, "component_instance", {
      site_id: SITE_2,
      serial: "SN-1",
      name: "Bearing",
      part_id: dup.id,
    });
    expect(comp.accepted).toBe(true);
    const before = stockBySite(w, [kept.id, dup.id, dup2.id]);
    const plan = planPartMerge({
      keptId: kept.id,
      duplicateIds: [dup.id, dup2.id],
      scan: scan(w),
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.makesShared).toBe(true);
    expect(plan.sites).toEqual(
      [null, SITE_1, SITE_2].sort((a, b) => (a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)),
    );
    expect(plan.counts).toMatchObject({ compatibility: 3, components: 1, movements: 4 });
    expect(plan.blockers).toEqual([]);
    expect(await apply(w, w.manager, plan.chunks)).toEqual([]);
    expect(stockBySite(w, [kept.id])).toEqual(before);
    expect(stockBySite(w, [dup.id, dup2.id])).toEqual(new Map());
    expect(fields(w, "part", kept.id).site_id).toBeNull();
    expect(fields(w, "part", dup.id)).toMatchObject({ merged_into_id: kept.id });
    expect(fields(w, "part", dup.id).deleted_at).not.toBeNull();
    expect(fields(w, "part_compatibility", fitB.id).part_id).toBe(kept.id);
    expect(fields(w, "component_instance", comp.id).part_id).toBe(kept.id);
    // a1 held the kept part already: one live row, now with the duplicate's BOM quantity
    const onA1 = [...w.stand.authority.store.scan("part_compatibility")].filter(
      (c) => c.fields.asset_id === a1 && c.fields.deleted_at == null,
    );
    expect(onA1.map((c) => [c.fields.part_id, c.fields.qty])).toEqual([[kept.id, 2]]);
    // site 2 keeps the duplicate's limits; site 1 reads the kept part's own
    const rows = [...w.stand.authority.store.scan("part_site_limits")].filter(
      (r) => r.fields.deleted_at == null,
    );
    expect(
      rows.map((r) => [r.fields.part_id, r.fields.site_id, r.fields.min_qty, r.fields.max_qty]),
    ).toEqual([[kept.id, SITE_2, 5, 20]]);
    // the notes say where the stock went
    const notes = [...w.stand.authority.store.scan("inventory_movement")]
      .filter((m) => m.fields.reason === "adjustment")
      .map((m) => m.fields.note)
      .sort();
    expect(notes).toEqual([
      "Merged from P-0042",
      "Merged from P-0043",
      "Merged into P-0042",
      "Merged into P-0042",
    ]);
    // planning again: nothing to do
    const again = planPartMerge({
      keptId: kept.id,
      duplicateIds: [dup.id, dup2.id],
      scan: scan(w),
    });
    expect(again.chunks).toEqual([]);
  });

  it("asset templates' bills of materials name the kept part, the quantities added where both were on it (contracts §96.1)", async () => {
    const w = await world(9405);
    const kept = await create(w, "part", { site_id: SITE_1, name: "Belt", code: "B-1" });
    const dup = await create(w, "part", { site_id: SITE_2, name: "Belt dup", code: "B-2" });
    const other = await create(w, "part", { site_id: null, name: "Grease", code: "G-1" });
    const both = await create(w, "asset_template", {
      site_id: SITE_1,
      name: "Conveyor",
      bom: [
        { part_id: other.id, qty: 1 },
        { part_id: kept.id, qty: 2 },
      ],
    });
    const onlyDup = await create(w, "asset_template", {
      site_id: SITE_2,
      name: "Press",
      bom: [
        { part_id: dup.id, qty: 3 },
        { part_id: other.id, qty: 4 },
      ],
    });
    const gone = await create(w, "asset_template", {
      site_id: SITE_2,
      name: "Old press",
      bom: [{ part_id: dup.id, qty: 1 }],
    });
    for (const t of [both, onlyDup, gone]) expect(t.accepted).toBe(true);
    await push(w, w.manager, await w.manager.op("asset_template", gone.id, "delete", {}));
    // the site 1 template names the duplicate too once the part is shared — after the merge
    const plan = planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) });
    expect(plan.blockers).toEqual([]);
    expect(plan.counts.templates).toBe(1);
    expect(await apply(w, w.manager, plan.chunks)).toEqual([]);
    expect(fields(w, "asset_template", onlyDup.id).bom).toEqual([
      { part_id: kept.id, qty: 3 },
      { part_id: other.id, qty: 4 },
    ]);
    // a deleted template is history: left as it was
    expect(fields(w, "asset_template", gone.id).bom).toEqual([{ part_id: dup.id, qty: 1 }]);
    expect(
      planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) }).chunks,
    ).toEqual([]);
    // the fold itself: lines of the same part become one at the first one's place
    expect(
      mergeBomLines(
        [
          { part_id: "d1", qty: 1.5 },
          { part_id: "x", qty: 1 },
          { part_id: "k", qty: 2 },
          { part_id: "d2", qty: 0.25 },
        ],
        "k",
        new Set(["d1", "d2"]),
      ),
    ).toEqual([
      { part_id: "k", qty: 3.75 },
      { part_id: "x", qty: 1 },
    ]);
  });

  it("a late movement of a merged part is moved by planning again; blockers name the reasons", async () => {
    const w = await world(9404);
    const kept = await create(w, "part", { site_id: SITE_1, name: "A", code: "A-1" });
    const dup = await create(w, "part", { site_id: SITE_1, name: "A dup", code: "A-2" });
    const metres = await create(w, "part", { site_id: SITE_1, name: "Hose", unit: "m" });
    const elsewhere = await create(w, "part", { site_id: SITE_2, name: "B", code: "A-1" });
    const plan = planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) });
    expect(plan.makesShared).toBe(false);
    expect(await apply(w, w.manager, plan.chunks)).toEqual([]);
    // an offline phone consumed the duplicate before it knew: the movement is a fact, accepted
    expect((await push(w, w.manager, await movement(w, dup.id, SITE_1, -1))).accepted).toBe(true);
    const late = planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) });
    expect(late.chunks.flat().map((o) => [o.kind, o.payload.part_id, o.payload.delta])).toEqual([
      ["append", dup.id, 1],
      ["append", kept.id, -1],
    ]);
    expect(await apply(w, w.manager, late.chunks)).toEqual([]);
    expect(stockBySite(w, [kept.id])).toEqual(new Map([[SITE_1, -1]]));
    // the reasons it cannot
    const b = (ids: string[], keptId = kept.id) =>
      planPartMerge({ keptId, duplicateIds: ids, scan: scan(w) }).blockers.map((x) => x.code);
    expect(b([metres.id])).toEqual(["unit_mismatch"]);
    expect(b([kept.id])).toEqual(["same_part"]);
    expect(b([w.manager.newId()])).toEqual(["not_found"]);
    expect(b([kept.id], dup.id)).toEqual(["not_found"]);
    // A-1 at site 2 would block the kept part going org-wide (B is not merged)
    const third = await create(w, "part", { site_id: SITE_2, name: "C", code: "C-1" });
    expect(b([third.id])).toEqual(["code_taken"]);
    expect(elsewhere.accepted).toBe(true);
  });

  it("chunks hold at most 25 ops, the marks first, a pair never split, the deletes last", async () => {
    const w = await world(9405);
    const kept = await create(w, "part", { site_id: null, name: "K", code: "K-1" });
    const dups: string[] = [];
    for (let i = 0; i < 6; i++) {
      const d = await create(w, "part", { site_id: i % 2 ? SITE_1 : SITE_2, name: `D${i}` });
      dups.push(d.id);
      for (const site of [SITE_1, SITE_2]) {
        if (i % 2 === 0 || site === SITE_1) {
          await push(w, w.manager, await movement(w, d.id, i % 2 ? SITE_1 : SITE_2, 3 + i));
        }
      }
      for (const asset of [...(w.assets[SITE_1] ?? []), ...(w.assets[SITE_2] ?? [])]) {
        const site = (w.assets[SITE_1] ?? []).includes(asset) ? SITE_1 : SITE_2;
        if ((i % 2 ? SITE_1 : SITE_2) === site) {
          await create(w, "part_compatibility", { site_id: site, part_id: d.id, asset_id: asset });
        }
      }
    }
    const plan = planPartMerge({ keptId: kept.id, duplicateIds: dups, scan: scan(w) });
    const flat = plan.chunks.flat();
    expect(plan.chunks.length).toBeGreaterThan(1);
    for (const c of plan.chunks) expect(c.length).toBeLessThanOrEqual(PART_MERGE_CHUNK);
    expect(flat.slice(0, 6).every((o) => "merged_into_id" in o.payload)).toBe(true);
    expect(flat.slice(-6).every((o) => o.entity === "part" && o.kind === "delete")).toBe(true);
    for (const c of plan.chunks) {
      const appends = c.filter((o) => o.kind === "append");
      expect(appends.length % 2).toBe(0);
    }
    expect(await apply(w, w.manager, plan.chunks)).toEqual([]);
  });

  it("property: random worlds merge with every op accepted, the stock per site unchanged, nothing live pointing at a duplicate, history untouched", async () => {
    const scope = fc.constantFrom<string | null>(SITE_1, SITE_2, null);
    const partArb = fc.record({
      scope,
      moves: fc.array(
        fc.record({
          site: fc.constantFrom(SITE_1, SITE_2),
          delta: fc.integer({ min: -4, max: 9 }),
          retract: fc.boolean(),
        }),
        { maxLength: 4 },
      ),
      fits: fc.array(
        fc.record({
          asset: fc.nat(3),
          qty: fc.option(fc.integer({ min: 1, max: 4 }), { nil: null }),
        }),
        { maxLength: 3 },
      ),
      limits: fc.array(
        fc.record({ site: fc.constantFrom(SITE_1, SITE_2), min: fc.nat(5), extra: fc.nat(10) }),
        { maxLength: 2 },
      ),
      component: fc.boolean(),
      min: fc.option(fc.nat(5), { nil: null }),
    });
    let seed = 9500;
    await fc.assert(
      fc.asyncProperty(
        partArb,
        fc.array(partArb, { minLength: 1, maxLength: 3 }),
        fc.array(
          fc.record({
            scope,
            lines: fc.array(fc.record({ part: fc.nat(3), qty: fc.integer({ min: 1, max: 5 }) }), {
              maxLength: 4,
            }),
          }),
          { maxLength: 3 },
        ),
        async (keptSpec, dupSpecs, tplSpecs) => {
          const w = await world(seed++);
          const allAssets = [...(w.assets[SITE_1] ?? []), ...(w.assets[SITE_2] ?? [])];
          const ids: string[] = [];
          for (const [i, spec] of [keptSpec, ...dupSpecs].entries()) {
            const p = await create(w, "part", {
              site_id: spec.scope,
              name: `Part ${i}`,
              code: `C-${i}`,
              min_qty: spec.min,
              unit_cost: 2,
            });
            if (!p.accepted) return false;
            ids.push(p.id);
            for (const m of spec.moves) {
              const site = spec.scope ?? m.site;
              if (m.delta === 0) continue;
              const op = await movement(w, p.id, site, m.delta);
              await push(w, w.manager, op);
              if (m.retract) {
                await push(
                  w,
                  w.manager,
                  await w.manager.op("inventory_movement", w.manager.newId(), "retract", {
                    ...op.payload,
                    retracts: op.entity_id,
                  }),
                );
              }
            }
            const fitted = new Set<string>();
            for (const f of spec.fits) {
              const asset = allAssets[f.asset] as string;
              const site = (w.assets[SITE_1] ?? []).includes(asset) ? SITE_1 : SITE_2;
              if ((spec.scope !== null && spec.scope !== site) || fitted.has(asset)) continue;
              fitted.add(asset);
              await create(w, "part_compatibility", {
                site_id: site,
                part_id: p.id,
                asset_id: asset,
                qty: f.qty,
              });
            }
            if (spec.scope === null) {
              for (const l of spec.limits) {
                await create(w, "part_site_limits", {
                  site_id: l.site,
                  part_id: p.id,
                  min_qty: l.min,
                  max_qty: l.min + l.extra,
                });
              }
            }
            if (spec.component) {
              await create(w, "component_instance", {
                site_id: spec.scope ?? SITE_1,
                serial: `SN-${i}`,
                name: `Component ${i}`,
                part_id: p.id,
              });
            }
          }
          const [keptId, ...dupIds] = ids as [string, ...string[]];
          // asset templates naming the parts (§96.1): Σ of the merged parts' quantities per template
          const tplWant = new Map<string, number>();
          for (const [i, t] of tplSpecs.entries()) {
            const seen = new Set<number>();
            const bom = t.lines
              .filter((l) => l.part < ids.length && !seen.has(l.part) && seen.add(l.part))
              .map((l) => ({ part_id: ids[l.part] as string, qty: l.qty }));
            const tpl = await create(w, "asset_template", {
              site_id: t.scope,
              name: `Template ${i}`,
              bom,
            });
            if (tpl.accepted)
              tplWant.set(
                tpl.id,
                bom.reduce((sum, l) => sum + l.qty, 0),
              );
          }
          const before = stockBySite(w, ids);
          const history = new Map<string, string>();
          for (const m of w.stand.authority.store.scan("inventory_movement")) {
            history.set(m.entity_id, JSON.stringify(m));
          }
          const plan = planPartMerge({ keptId, duplicateIds: dupIds, scan: scan(w) });
          if (plan.blockers.length > 0) return false;
          const refused = await apply(w, w.manager, plan.chunks);
          if (refused.length > 0) throw new Error(`refused: ${refused.join(", ")}`);
          const dupSet = new Set(dupIds);
          const live = (e: string) =>
            [...w.stand.authority.store.scan(e)].filter(
              (s: EntityState) => s.fields.deleted_at == null,
            );
          const pointing = [
            ...live("part_compatibility"),
            ...live("component_instance"),
            ...live("part_site_limits"),
          ].filter((s) => dupSet.has(String(s.fields.part_id)));
          const unchanged = [...history].every(
            ([id, json]) =>
              JSON.stringify(w.stand.authority.store.get("inventory_movement", id)) === json,
          );
          const after = stockBySite(w, [keptId]);
          const again = planPartMerge({ keptId, duplicateIds: dupIds, scan: scan(w) });
          const pairs = new Set(
            live("part_compatibility")
              .filter((c) => c.fields.part_id === keptId)
              .map((c) => String(c.fields.asset_id)),
          );
          const templatesRight = [...tplWant].every(([id, want]) => {
            const bom = (fields(w, "asset_template", id).bom ?? []) as Array<{
              part_id: string;
              qty: number;
            }>;
            const parts = bom.map((l) => l.part_id);
            const keptQty = bom.find((l) => l.part_id === keptId)?.qty ?? 0;
            return (
              new Set(parts).size === parts.length &&
              !parts.some((p) => dupSet.has(p)) &&
              keptQty === want
            );
          });
          return (
            templatesRight &&
            JSON.stringify([...after].sort()) === JSON.stringify([...before].sort()) &&
            stockBySite(w, dupIds).size === 0 &&
            pointing.length === 0 &&
            unchanged &&
            dupIds.every(
              (id) =>
                fields(w, "part", id).merged_into_id === keptId &&
                fields(w, "part", id).deleted_at != null,
            ) &&
            pairs.size ===
              live("part_compatibility").filter((c) => c.fields.part_id === keptId).length &&
            again.chunks.length === 0
          );
        },
      ),
      { numRuns: 40 },
    );
  }, 120_000);
});

describe("planPartMerge moves offers and reservations (contracts §109.7)", () => {
  const liveOf = (w: World, e: string) =>
    [...w.stand.authority.store.scan(e)].filter((s: EntityState) => s.fields.deleted_at == null);

  /** Σ held per work order and storeroom over the given parts; `open` ignores the status. */
  function heldBy(w: World, partIds: readonly string[], open = false): Map<string, number> {
    const ids = new Set(partIds);
    const rows = liveOf(w, "part_reservation")
      .filter((r) => ids.has(String(r.fields.part_id)))
      .map((r) => ({
        id: r.entity_id,
        work_order_id: String(r.fields.work_order_id),
        part_id: String(r.fields.part_id),
        storeroom_id: String(r.fields.storeroom_id),
        qty: Number(r.fields.qty),
      }));
    const movements = [...w.stand.authority.store.scan("inventory_movement")]
      .filter(
        (m) =>
          m.cls === "row" &&
          m.retracted_by === null &&
          m.fields.retracts == null &&
          ids.has(String(m.fields.part_id)),
      )
      .map((m) => ({
        part_id: String(m.fields.part_id),
        storeroom_id: String(m.fields.storeroom_id),
        delta: Number(m.fields.delta),
        reason: String(m.fields.reason),
        work_order_id: (m.fields.work_order_id as string | undefined) ?? null,
      }));
    const lines = reservationLines(rows, movements, (id) => {
      const wo = w.stand.authority.store.get("work_order", id);
      if (wo?.cls !== "editable") return undefined;
      if (open) return wo.fields.deleted_at == null ? { status: "open" } : undefined;
      return {
        status: (wo.fields.status as string | undefined) ?? "open",
        deleted: wo.fields.deleted_at != null,
      };
    });
    const out = new Map<string, number>();
    for (const l of lines) {
      if (!liveRoom(w, l.storeroom_id) || l.held === 0) continue;
      const k = `${l.work_order_id}|${l.storeroom_id}`;
      out.set(k, Math.round(((out.get(k) ?? 0) + l.held) * 1e6) / 1e6);
    }
    return out;
  }
  const liveRoom = (w: World, id: string) => {
    const r = w.stand.authority.store.get("storeroom", id);
    return r?.cls === "editable" && r.fields.deleted_at == null;
  };
  const sorted = (m: Map<string, number>) => JSON.stringify([...m].sort());

  function issue(w: World, partId: string, site: string, wo: string, delta: number) {
    return w.manager.op("inventory_movement", w.manager.newId(), "append", {
      site_id: site,
      part_id: partId,
      storeroom_id: w.rooms[site],
      delta,
      reason: delta < 0 ? "consumption" : "return",
      work_order_id: wo,
    });
  }

  it("offers re-pointed, folded with their empty fields filled, a removed vendor's deleted, one preferred; reservations moved by what they hold", async () => {
    const w = await world(9601);
    const kept = await create(w, "part", { site_id: SITE_1, name: "Belt", code: "B-1" });
    const dup = await create(w, "part", { site_id: SITE_1, name: "Belt (dup)", code: "B-2" });
    const v1 = await create(w, "vendor", { site_id: SITE_1, name: "Valley" });
    const vo = await create(w, "vendor", { site_id: null, name: "World" });
    const vx = await create(w, "vendor", { site_id: null, name: "Gone" });
    const offer = (part: string, vendor: string, extra: Record<string, unknown>) =>
      create(w, "vendor_part", { site_id: SITE_1, part_id: part, vendor_id: vendor, ...extra });
    const keptV1 = await offer(kept.id, v1.id, { unit_price: 2, preferred: true });
    const dupV1 = await offer(dup.id, v1.id, {
      unit_price: 3,
      lead_time_days: 5,
      vendor_part_no: "VA-1",
    });
    const dupVo = await offer(dup.id, vo.id, { unit_price: 1.5, preferred: true });
    const dupVx = await offer(dup.id, vx.id, { unit_price: 1 });
    for (const o of [keptV1, dupV1, dupVo, dupVx]) expect(o.accepted).toBe(true);
    expect(
      (await push(w, w.manager, await w.manager.op("vendor", vx.id, "delete", {}))).accepted,
    ).toBe(true);
    // a work order reserved 5 of the duplicate and took 2 of it; the kept part was issued 3 to it
    // without a reservation
    const wo = await create(w, "work_order", { site_id: SITE_1, title: "Belt change" });
    const room = w.rooms[SITE_1] as string;
    const resv = await create(w, "part_reservation", {
      site_id: SITE_1,
      work_order_id: wo.id,
      part_id: dup.id,
      storeroom_id: room,
      qty: 5,
      note: "for the drive",
    });
    expect(resv.accepted).toBe(true);
    for (const op of [
      await movement(w, kept.id, SITE_1, 10),
      await movement(w, dup.id, SITE_1, 10),
      await issue(w, dup.id, SITE_1, wo.id, -2),
      await issue(w, kept.id, SITE_1, wo.id, -3),
    ]) {
      expect((await push(w, w.manager, op)).accepted).toBe(true);
    }
    const heldBefore = heldBy(w, [kept.id, dup.id]);
    expect(sorted(heldBefore)).toBe(sorted(new Map([[`${wo.id}|${room}`, 3]])));
    const plan = planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) });
    expect(plan.counts).toMatchObject({ offers: 3, reservations: 1 });
    expect(await apply(w, w.manager, plan.chunks)).toEqual([]);
    // offers: V1 folded into the kept one (its lead time and number filled, its price kept); World
    // re-pointed and still preferred? No — the kept part's V1 is preferred in that scope
    const offers = liveOf(w, "vendor_part").map((o) => [
      o.fields.part_id,
      o.fields.vendor_id,
      o.fields.preferred ?? false,
    ]);
    expect(offers.sort()).toEqual(
      [
        [kept.id, v1.id, true],
        [kept.id, vo.id, false],
      ].sort(),
    );
    expect(fields(w, "vendor_part", keptV1.id)).toMatchObject({
      unit_price: 2,
      lead_time_days: 5,
      vendor_part_no: "VA-1",
    });
    expect(fields(w, "vendor_part", dupVx.id).deleted_at).not.toBeNull();
    // reservations: the kept part holds the 3 the duplicate held (it was issued 3 itself, so its
    // new row is 3 + 3), the duplicate's row is gone
    expect(sorted(heldBy(w, [kept.id]))).toBe(sorted(heldBefore));
    const rows = liveOf(w, "part_reservation");
    expect(rows.map((r) => [r.fields.part_id, r.fields.qty, r.fields.note])).toEqual([
      [kept.id, 6, "for the drive"],
    ]);
    expect(
      planPartMerge({ keptId: kept.id, duplicateIds: [dup.id], scan: scan(w) }).chunks,
    ).toEqual([]);
  });

  it("property: every op accepted, nothing live names a duplicate, Σ held kept, one offer per vendor and scope, one preferred", async () => {
    const scope = fc.constantFrom<string | null>(SITE_1, SITE_2, null);
    const partArb = fc.record({
      scope,
      offers: fc.array(
        fc.record({
          vendor: fc.nat(3),
          at: fc.constantFrom<string | null>(SITE_1, SITE_2, null),
          price: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
          lead: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
          preferred: fc.boolean(),
        }),
        { maxLength: 3 },
      ),
      reservations: fc.array(
        fc.record({
          wo: fc.nat(3),
          qty: fc.integer({ min: 1, max: 6 }),
          issued: fc.integer({ min: -2, max: 8 }),
        }),
        { maxLength: 3 },
      ),
      // an issue to a work order without any reservation of the part (it may hold one later)
      bare: fc.option(fc.record({ wo: fc.nat(3), qty: fc.integer({ min: 1, max: 6 }) }), {
        nil: null,
      }),
    });
    let seed = 9700;
    await fc.assert(
      fc.asyncProperty(
        partArb,
        fc.array(partArb, { minLength: 1, maxLength: 2 }),
        fc.array(fc.constantFrom("open", "in_progress", "done", "closed", "removed"), {
          minLength: 4,
          maxLength: 4,
        }),
        fc.boolean(),
        async (keptSpec, dupSpecs, woFates, dropVendor) => {
          const w = await world(seed++);
          // vendors: V0 of site 1, V1 of site 2, V2 and V3 org-wide (V3 removed when asked)
          const vendors: string[] = [];
          for (const [i, site] of [SITE_1, SITE_2, null, null].entries()) {
            vendors.push((await create(w, "vendor", { site_id: site, name: `V${i}` })).id);
          }
          // work orders: 0, 1 of site 1; 2, 3 of site 2
          const wos: Array<{ id: string; site: string }> = [];
          for (const [i, site] of [SITE_1, SITE_1, SITE_2, SITE_2].entries()) {
            wos.push({
              id: (await create(w, "work_order", { site_id: site, title: `WO ${i}` })).id,
              site,
            });
          }
          const ids: string[] = [];
          for (const [i, spec] of [keptSpec, ...dupSpecs].entries()) {
            const p = await create(w, "part", {
              site_id: spec.scope,
              name: `Part ${i}`,
              code: `C-${i}`,
              unit_cost: 2,
            });
            if (!p.accepted) return false;
            ids.push(p.id);
            for (const o of spec.offers) {
              // refusals (out of scope, a second offer, a second preferred) are fine here
              await create(w, "vendor_part", {
                site_id: spec.scope ?? o.at,
                part_id: p.id,
                vendor_id: vendors[o.vendor],
                unit_price: o.price,
                lead_time_days: o.lead,
                preferred: o.preferred,
              });
            }
            for (const r of spec.reservations) {
              const wo = wos[r.wo] as { id: string; site: string };
              if (spec.scope !== null && spec.scope !== wo.site) continue;
              await push(w, w.manager, await movement(w, p.id, wo.site, 10));
              await create(w, "part_reservation", {
                site_id: wo.site,
                work_order_id: wo.id,
                part_id: p.id,
                storeroom_id: w.rooms[wo.site],
                qty: r.qty,
              });
              if (r.issued !== 0)
                await push(w, w.manager, await issue(w, p.id, wo.site, wo.id, -r.issued));
            }
          }
          for (const [i, spec] of [keptSpec, ...dupSpecs].entries()) {
            const wo = spec.bare ? wos[spec.bare.wo] : undefined;
            if (!spec.bare || !wo || (spec.scope !== null && spec.scope !== wo.site)) continue;
            await push(
              w,
              w.manager,
              await issue(w, ids[i] as string, wo.site, wo.id, -spec.bare.qty),
            );
          }
          if (dropVendor)
            await push(
              w,
              w.manager,
              await w.manager.op("vendor", vendors[3] as string, "delete", {}),
            );
          for (const [i, fate] of woFates.entries()) {
            const wo = wos[i] as { id: string };
            const op =
              fate === "removed"
                ? await w.manager.op("work_order", wo.id, "delete", {})
                : await w.manager.op("work_order", wo.id, "update", { status: fate });
            await push(w, w.manager, op);
          }
          const [keptId, ...dupIds] = ids as [string, ...string[]];
          const vendorLive = (id: unknown) => {
            const v = w.stand.authority.store.get("vendor", String(id));
            return v?.cls === "editable" && v.fields.deleted_at == null;
          };
          const offerKeys = (parts: readonly string[]) =>
            new Set(
              liveOf(w, "vendor_part")
                .filter(
                  (o) => parts.includes(String(o.fields.part_id)) && vendorLive(o.fields.vendor_id),
                )
                .map((o) => `${o.fields.vendor_id}|${o.fields.site_id ?? ""}`),
            );
          const keysBefore = offerKeys(ids);
          const heldBefore = heldBy(w, ids);
          const openBefore = heldBy(w, ids, true);
          const plan = planPartMerge({ keptId, duplicateIds: dupIds, scan: scan(w) });
          if (plan.blockers.length > 0) return false;
          const refused = await apply(w, w.manager, plan.chunks);
          if (refused.length > 0) throw new Error(`refused: ${refused.join(", ")}`);
          const dupSet = new Set(dupIds);
          const pointing = [...liveOf(w, "vendor_part"), ...liveOf(w, "part_reservation")].filter(
            (s) => dupSet.has(String(s.fields.part_id)),
          );
          const keptOffers = liveOf(w, "vendor_part").filter(
            (o) => o.fields.part_id === keptId && vendorLive(o.fields.vendor_id),
          );
          const keys = keptOffers.map((o) => `${o.fields.vendor_id}|${o.fields.site_id ?? ""}`);
          const preferredScopes = keptOffers
            .filter((o) => o.fields.preferred === true)
            .map((o) => String(o.fields.site_id ?? ""));
          const again = planPartMerge({ keptId, duplicateIds: dupIds, scan: scan(w) });
          return (
            pointing.length === 0 &&
            new Set(keys).size === keys.length &&
            JSON.stringify([...keys].sort()) === JSON.stringify([...keysBefore].sort()) &&
            new Set(preferredScopes).size === preferredScopes.length &&
            sorted(heldBy(w, [keptId])) === sorted(heldBefore) &&
            sorted(heldBy(w, [keptId], true)) === sorted(openBefore) &&
            again.chunks.length === 0
          );
        },
      ),
      { numRuns: 30 },
    );
  }, 180_000);
});
