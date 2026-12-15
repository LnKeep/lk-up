// Rounds (contracts §62): a work order with several assets. Examples on the authority first (the
// list of assets, the answers per asset, Done with a skipped asset, deleting an asset in a round,
// a schedule's extra assets), then the properties: counting per asset reads only that asset's
// answers, a work order without extra assets counts exactly as before §62, the round's asset
// invariant is the rule written in the contract, and on the authority Done is accepted iff every
// asset not skipped has its visible required items answered.

import type { ChecklistShowIf } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { InvariantCtx } from "../policy.ts";
import type { AppendRow, EditableState, EntityState } from "../state.ts";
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
import { countingAnswers } from "./counting.ts";
import { deleteBlockers } from "./invariants.ts";
import { answerAssetKey, roundAssetInvariant, roundSlots } from "./rounds.ts";

interface Item {
  id: string;
  label: string;
  kind: "pass_fail" | "number" | "text";
  required?: boolean;
  show_if?: ChecklistShowIf;
}

const CHECKLIST: { version: number; items: Item[] } = {
  version: 1,
  items: [
    { id: "guard", label: "Guard intact?", kind: "pass_fail", required: true },
    { id: "note", label: "Note", kind: "text" },
  ],
};

interface Plant {
  stand: Stand;
  tech: TestNode;
  operator: TestNode;
  /** Three fillers on site 1, one on site 2. */
  f1: string;
  f2: string;
  f3: string;
  other: string;
}

async function plant(seed: number): Promise<Plant> {
  const stand = await createStand({ seed, systemWrites: true });
  const tech = await createTestNode({
    seed: seed + 20,
    actor: actor(`tech${seed}`, "technician", [SITE_1]),
    clock: stand.clock,
  });
  const operator = await createTestNode({
    seed: seed + 30,
    actor: actor(`op${seed}`, "operator", [SITE_1]),
    clock: stand.clock,
  });
  await enrol(stand, tech);
  await enrol(stand, operator);
  const sys = stand.system;
  const [f1, f2, f3, other] = [sys.newId(), sys.newId(), sys.newId(), sys.newId()];
  await pushAccepted(stand.authority, sys, [
    await sys.op("asset", f1, "create", { site_id: SITE_1, name: "Filler 1" }),
    await sys.op("asset", f2, "create", { site_id: SITE_1, name: "Filler 2" }),
    await sys.op("asset", f3, "create", { site_id: SITE_1, name: "Filler 3" }),
    await sys.op("asset", other, "create", { site_id: SITE_2, name: "Filler B" }),
  ]);
  stand.clock.advance(1000);
  return { stand, tech, operator, f1, f2, f3, other };
}

async function push(stand: Stand, node: TestNode, op: Op) {
  const res = await stand.authority.push([op], { node_id: node.node_id });
  return { accepted: res.accepted.length === 1, reason: res.rejected[0]?.reason ?? null };
}

/** A round on `main` with the checklist, assigned to the operator, started. */
async function round(p: Plant, main: string, extra: Record<string, unknown> = {}) {
  const sys = p.stand.system;
  const wo = sys.newId();
  await pushAccepted(p.stand.authority, sys, [
    await sys.op("work_order", wo, "create", {
      site_id: SITE_1,
      title: "Filler round",
      type: "inspection",
      asset_id: main,
      assignee_id: p.operator.actor.actor_id,
      checklist_snapshot: CHECKLIST,
      ...extra,
    }),
    await sys.op("work_order", wo, "update", { status: "in_progress" }),
  ]);
  p.stand.clock.advance(1000);
  return wo;
}

const listed = (node: TestNode, wo: string, asset: string, position: number, site = SITE_1) =>
  node.op("work_order_asset", node.newId(), "create", {
    site_id: site,
    work_order_id: wo,
    asset_id: asset,
    position,
  });

const answer = (node: TestNode, wo: string, item: string, extra: Record<string, unknown>) =>
  node.op("checklist_result", node.newId(), "append", {
    work_order_id: wo,
    item_id: item,
    ...extra,
  });

describe("rounds on the authority (contracts §62)", () => {
  it("the list: on the work order's site, never the main asset or twice; an operator only skips; a finished work order's list stays", async () => {
    const p = await plant(6201);
    const { stand, tech, operator, f1, f2, f3, other } = p;
    const wo = await round(p, f1);
    const second = await listed(tech, wo, f2, 1);
    expect((await push(stand, tech, second)).accepted).toBe(true);
    expect((await push(stand, tech, await listed(tech, wo, f2, 2))).reason).toBe(
      "round_asset_invalid: duplicate",
    );
    expect((await push(stand, tech, await listed(tech, wo, f1, 2))).reason).toBe(
      "round_asset_invalid: main",
    );
    // the asset of another site: the row on the work order's site still names it
    const sys = stand.system;
    expect((await push(stand, sys, await listed(sys, wo, other, 2))).reason).toBe(
      "round_asset_invalid: site",
    );
    // an operator on the work order skips and unskips, never adds
    expect((await push(stand, operator, await listed(operator, wo, f3, 2))).reason).toMatch(
      /operator may not create/,
    );
    const skip = await operator.op("work_order_asset", second.entity_id, "update", {
      skipped_reason: "No access",
    });
    expect((await push(stand, operator, skip)).accepted).toBe(true);
    const move = await operator.op("work_order_asset", second.entity_id, "update", {
      position: 5,
    });
    expect((await push(stand, operator, move)).reason).toMatch(/operator may not change position/);
    // the main asset never becomes a listed one
    const mainMove = await tech.op("work_order", wo, "update", { asset_id: f2 });
    expect((await push(stand, tech, mainMove)).reason).toBe("round_asset_invalid: main");
    // Done (asset 2 skipped, the main one answered), then the list stays
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, operator, [
      await answer(operator, wo, "guard", { pass: true }),
    ]);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, operator, [
      await operator.op("work_order", wo, "update", { status: "done" }),
    ]);
    stand.clock.advance(1000);
    const unskip = await operator.op("work_order_asset", second.entity_id, "update", {
      skipped_reason: null,
    });
    expect((await push(stand, operator, unskip)).reason).toBe("round_locked");
    expect((await push(stand, tech, await listed(tech, wo, f3, 3))).reason).toBe("round_locked");
    const remove = await tech.op("work_order_asset", second.entity_id, "delete", {});
    expect((await push(stand, tech, remove)).reason).toBe("round_locked");
  });

  it("answers per asset: the main one or a listed one, never another; Done waits for every asset not skipped", async () => {
    const p = await plant(6202);
    const { stand, tech, operator, f1, f2, f3 } = p;
    const wo = await round(p, f1);
    const second = await listed(tech, wo, f2, 1);
    const third = await listed(tech, wo, f3, 2);
    await pushAccepted(stand.authority, tech, [second, third]);
    stand.clock.advance(1000);
    expect(
      (
        await push(
          stand,
          operator,
          await answer(operator, wo, "guard", { pass: true, asset_id: p.other }),
        )
      ).reason,
    ).toBe("checklist_asset_unknown");
    // the main asset by null and by its id are one slot
    await pushAccepted(stand.authority, operator, [
      await answer(operator, wo, "guard", { pass: true, asset_id: f1 }),
      await answer(operator, wo, "guard", { pass: false, asset_id: f3 }),
    ]);
    stand.clock.advance(1000);
    let done = await push(
      stand,
      operator,
      await operator.op("work_order", wo, "update", { status: "done" }),
    );
    expect(done.reason).toBe(`checklist_incomplete: guard@${f2}`);
    stand.clock.advance(1000);
    await pushAccepted(stand.authority, operator, [
      await operator.op("work_order_asset", second.entity_id, "update", {
        skipped_reason: "No access",
      }),
    ]);
    stand.clock.advance(1000);
    done = await push(
      stand,
      operator,
      await operator.op("work_order", wo, "update", { status: "done" }),
    );
    expect(done.accepted).toBe(true);
  });

  it("an asset in a round: an open work order listing it blocks its delete, a schedule listing it too; a done one does not", async () => {
    const p = await plant(6203);
    const { stand, tech, f1, f2, f3 } = p;
    const sys = stand.system;
    const wo = await round(p, f1, { checklist_snapshot: null });
    await pushAccepted(stand.authority, tech, [await listed(tech, wo, f2, 1)]);
    const blockers = (id: string) =>
      deleteBlockers("asset", id, (e) => stand.authority.store.scan(e));
    expect(blockers(f2)).toEqual([{ code: "delete_in_use", what: "work_order", count: 1 }]);
    expect((await push(stand, sys, await sys.op("asset", f2, "delete", {}))).reason).toBe(
      "delete_in_use: work_order",
    );
    const pm = sys.newId();
    await pushAccepted(stand.authority, sys, [
      await sys.op("pm_schedule", pm, "create", {
        site_id: SITE_1,
        asset_id: f1,
        asset_ids: [f3],
        title: "Round",
        interval_count: 1,
        interval_unit: "week",
        start_at: stand.clock.now(),
      }),
    ]);
    expect(blockers(f3)).toEqual([{ code: "delete_has_children", what: "pm_schedule", count: 1 }]);
    await pushAccepted(stand.authority, sys, [
      await sys.op("work_order", wo, "update", { status: "done" }),
    ]);
    expect(blockers(f2)).toEqual([]);
  });

  it("a schedule's extra assets: on its site, never its main asset, at most 50 distinct", async () => {
    const p = await plant(6204);
    const { stand, f1, f2, other } = p;
    const sys = stand.system;
    const schedule = (extra: Record<string, unknown>) =>
      sys.op("pm_schedule", sys.newId(), "create", {
        site_id: SITE_1,
        asset_id: f1,
        title: "Round",
        interval_count: 1,
        interval_unit: "week",
        start_at: stand.clock.now(),
        ...extra,
      });
    expect((await push(stand, sys, await schedule({ asset_ids: [f2] }))).accepted).toBe(true);
    expect((await push(stand, sys, await schedule({ asset_ids: [other] }))).reason).toBe(
      "pm_assets_invalid",
    );
    expect((await push(stand, sys, await schedule({ asset_ids: [f2, f1] }))).reason).toBe(
      "pm_assets_invalid",
    );
    expect((await push(stand, sys, await schedule({ asset_ids: [f2, f2] }))).reason).toMatch(
      /distinct/,
    );
  });
});

// ----- properties -----

const WO = "01WORKORDER000000000000000";
const MAIN = "01MAINASSET000000000000000";
const ASSETS = ["01ASSETX000000000000000000", "01ASSETY000000000000000000"];

/** Checklists of 1–4 items: a later item may wait for an earlier pass/fail one. */
const arbItems: fc.Arbitrary<Item[]> = fc
  .array(
    fc.record({
      kind: fc.constantFrom<Item["kind"]>("pass_fail", "pass_fail", "number", "text"),
      required: fc.boolean(),
      cond: fc.option(
        fc.record({ pick: fc.nat(), answer: fc.constantFrom<"pass" | "fail">("pass", "fail") }),
        { nil: null, freq: 2 },
      ),
    }),
    { minLength: 0, maxLength: 3 },
  )
  .map((specs) => {
    const items: Item[] = [{ id: "i0", label: "Item 0", kind: "pass_fail", required: true }];
    specs.forEach((spec, n) => {
      const item: Item = { id: `i${n + 1}`, label: `Item ${n + 1}`, kind: spec.kind };
      if (spec.required) item.required = true;
      const targets = items.filter((t) => t.kind === "pass_fail");
      const target = spec.cond ? targets[spec.cond.pick % targets.length] : undefined;
      if (spec.cond && target) item.show_if = { item: target.id, answer: spec.cond.answer };
      items.push(item);
    });
    return items;
  });

interface Step {
  item: number;
  pass: boolean;
  at: number;
  /** 0 = the main asset by null, 1 = the main asset by its id, 2.. = a listed asset. */
  slot: number;
  retract: boolean;
}

const arbSteps = (slots: number): fc.Arbitrary<Step[]> =>
  fc.array(
    fc.record({
      item: fc.nat({ max: 3 }),
      pass: fc.boolean(),
      at: fc.integer({ min: 0, max: 30 }),
      slot: fc.nat({ max: slots + 1 }),
      retract: fc.boolean(),
    }),
    { maxLength: 20 },
  );

function answerOf(item: Item, pass: boolean): Record<string, unknown> {
  if (item.kind === "number") return { value: pass ? 1 : 9 };
  if (item.kind === "text") return { text: "ok" };
  return { pass };
}

function assetOfSlot(slot: number): string | null {
  return slot === 0 ? null : slot === 1 ? MAIN : (ASSETS[slot - 2] ?? null);
}

/** Rows as the merge leaves them; a correction repeats its row's asset, as the web writes it. */
function rowsOf(items: readonly Item[], steps: readonly Step[]): AppendRow[] {
  const rows: AppendRow[] = [];
  steps.forEach((step, seq) => {
    const item = items[step.item % items.length] as Item;
    const asset = assetOfSlot(step.slot);
    const key = answerAssetKey(asset, MAIN);
    const fields: Record<string, unknown> = {
      work_order_id: WO,
      item_id: item.id,
      at: step.at,
      asset_id: asset,
      ...answerOf(item, step.pass),
    };
    const id = `r${seq}`;
    const target = step.retract
      ? rows.findLast(
          (r) =>
            r.retracted_by === null &&
            r.fields.item_id === item.id &&
            answerAssetKey(r.fields.asset_id, MAIN) === key,
        )
      : undefined;
    if (target) {
      fields.retracts = target.entity_id;
      fields.asset_id = target.fields.asset_id;
      fields.at = Math.max(step.at, (target.fields.at as number) + 1);
      target.retracted_by = id;
    }
    rows.push({
      cls: "row",
      entity: "checklist_result",
      entity_id: id,
      op_id: `op-${id}`,
      hlc: `h${String(seq).padStart(6, "0")}`,
      actor_id: "tech",
      fields,
      retracted_by: null,
    });
  });
  return rows;
}

function summary(c: ReturnType<typeof countingAnswers>, rows: readonly AppendRow[]) {
  return {
    visible: [...c.visible].sort(),
    answers: Object.fromEntries([...c.answers].map(([k, r]) => [k, r.entity_id])),
    counting: rows.filter((r) => c.counts(r)).map((r) => r.entity_id),
  };
}

describe("rounds: properties (contracts §62)", () => {
  it("property: a work order without extra assets counts exactly as before §62 — answers by null or by the main asset's id", () => {
    fc.assert(
      fc.property(arbItems, arbSteps(0), (items, steps) => {
        const rows = rowsOf(
          items,
          steps.map((s) => ({ ...s, slot: s.slot % 2 })),
        );
        const before = countingAnswers(WO, items, rows);
        const main = countingAnswers(WO, items, rows, { key: null, main: MAIN });
        expect(summary(main, rows)).toEqual(summary(before, rows));
      }),
      { numRuns: 500 },
    );
  });

  it("property: an asset's answers never show, hide or count for another asset", () => {
    fc.assert(
      fc.property(arbItems, arbSteps(ASSETS.length), (items, steps) => {
        const rows = rowsOf(items, steps);
        for (const key of [null, ...ASSETS]) {
          const alone = rows
            .filter((r) => answerAssetKey(r.fields.asset_id, MAIN) === key)
            .map((r) => ({ ...r, fields: { ...r.fields, asset_id: null } }));
          const inRound = countingAnswers(WO, items, rows, { key, main: MAIN });
          const single = countingAnswers(WO, items, alone);
          const s = summary(inRound, rows);
          const t = summary(single, alone);
          expect(s.visible).toEqual(t.visible);
          expect(s.answers).toEqual(t.answers);
          expect(s.counting).toEqual(t.counting);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("property: a round's asset is refused exactly by the contract's rule — finished, site, main, twice, over 50", () => {
    const SITE_A = "01SITEA0000000000000000000";
    const SITE_B = "01SITEB0000000000000000000";
    fc.assert(
      fc.property(
        fc.constantFrom("open", "in_progress", "on_hold", "done", "closed"),
        fc.integer({ min: 0, max: 52 }),
        fc.constantFrom("new", "main", "listed", "other_site"),
        fc.boolean(),
        fc.constantFrom<"create" | "update" | "delete">("create", "create", "update", "delete"),
        (status, count, pick, rowOtherSite, kind) => {
          const editable = (entity: string, id: string, fields: Record<string, unknown>) =>
            ({ cls: "editable", entity, entity_id: id, fields, _clocks: {} }) as EditableState;
          const asset = (n: number, site = SITE_A) =>
            editable("asset", `A${String(n).padStart(25, "0")}`, { site_id: site });
          const assets = Array.from({ length: count + 3 }, (_, n) => asset(n));
          const otherAsset = asset(999, SITE_B);
          const wo = editable("work_order", WO, { site_id: SITE_A, status, asset_id: MAIN });
          const main = editable("asset", MAIN, { site_id: SITE_A });
          const rows = assets.slice(0, count).map((a, n) =>
            editable("work_order_asset", `R${n}`, {
              site_id: SITE_A,
              work_order_id: WO,
              asset_id: a.entity_id,
              position: n,
            }),
          );
          const target =
            pick === "main"
              ? MAIN
              : pick === "listed" && count > 0
                ? (assets[0] as EditableState).entity_id
                : pick === "other_site"
                  ? otherAsset.entity_id
                  : (assets[count] as EditableState).entity_id;
          const all: EntityState[] = [wo, main, otherAsset, ...assets, ...rows];
          const lookup = (e: string, id: string) =>
            all.find((s) => s.entity === e && s.entity_id === id);
          const scan = (e: string) => all.filter((s) => s.entity === e);
          const current = kind === "create" ? undefined : rows[0];
          if (kind !== "create" && !current) return;
          const payload =
            kind === "create"
              ? {
                  site_id: rowOtherSite ? SITE_B : SITE_A,
                  work_order_id: WO,
                  asset_id: target,
                  position: count,
                }
              : kind === "update"
                ? { skipped_reason: "No access" }
                : { deleted_at: 1 };
          const op = {
            entity: "work_order_asset",
            entity_id: kind === "create" ? "NEW" : (current as EditableState).entity_id,
            kind,
            payload,
          } as unknown as Op;
          const reason = roundAssetInvariant({ op, current, lookup, scan } as InvariantCtx);
          const finished = status === "done" || status === "closed";
          let expected: string | null = null;
          if (finished) expected = "round_locked";
          else if (kind === "create") {
            const site = pick === "other_site" ? SITE_B : SITE_A;
            if (site !== SITE_A || rowOtherSite) expected = "round_asset_invalid: site";
            else if (pick === "main") expected = "round_asset_invalid: main";
            else if (pick === "listed" && count > 0) expected = "round_asset_invalid: duplicate";
            else if (count >= 50) expected = "round_assets_max";
          }
          expect(reason).toBe(expected);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("Done on a round, on the authority (contracts §62.3)", () => {
  it("property: Done is accepted iff every asset not skipped has its visible required items answered (the main one is never skipped)", async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        arbItems,
        fc.array(fc.boolean(), { minLength: 0, maxLength: 2 }),
        fc.array(
          fc.record({ item: fc.nat({ max: 3 }), pass: fc.boolean(), slot: fc.nat({ max: 3 }) }),
          { maxLength: 12 },
        ),
        async (items, skips, steps) => {
          run += 1;
          const p = await plant(62_300 + run * 7);
          const { stand, tech } = p;
          const extra = [p.f2, p.f3].slice(0, skips.length);
          const wo = await round(p, p.f1, { checklist_snapshot: { version: 1, items } });
          const listRows: Op[] = [];
          for (const [n, asset] of extra.entries())
            listRows.push(await listed(tech, wo, asset, n + 1));
          if (listRows.length) await pushAccepted(stand.authority, tech, listRows);
          for (const [n, skip] of skips.entries()) {
            if (!skip) continue;
            stand.clock.advance(1000);
            await pushAccepted(stand.authority, tech, [
              await tech.op("work_order_asset", (listRows[n] as Op).entity_id, "update", {
                skipped_reason: "No access",
              }),
            ]);
          }
          const slotAssets = [null, p.f1, ...extra];
          for (const step of steps) {
            stand.clock.advance(1000);
            const item = items[step.item % items.length] as Item;
            const asset = slotAssets[step.slot % slotAssets.length] ?? null;
            await pushAccepted(stand.authority, tech, [
              await answer(tech, wo, item.id, { asset_id: asset, ...answerOf(item, step.pass) }),
            ]);
          }
          const scan = (e: string) => stand.authority.store.scan(e);
          const rows = [...scan("checklist_result")];
          const missing: string[] = [];
          for (const slot of roundSlots(wo, p.f1, scan)) {
            if (slot.skipped_reason !== null) continue;
            const c = countingAnswers(wo, items, rows, { key: slot.key, main: p.f1 });
            for (const i of items) {
              if (i.required && c.visible.has(i.id) && !c.answers.has(i.id))
                missing.push(slot.key === null ? i.id : `${i.id}@${slot.key}`);
            }
          }
          stand.clock.advance(1000);
          const res = await stand.authority.push(
            [await tech.op("work_order", wo, "update", { status: "done" })],
            { node_id: tech.node_id },
          );
          const context = JSON.stringify({ items, skips, steps, reason: res.rejected[0]?.reason });
          expect(res.accepted.length === 1, context).toBe(missing.length === 0);
          if (missing.length > 0)
            expect(res.rejected[0]?.reason).toBe(`checklist_incomplete: ${missing.join(", ")}`);
          // every slot not skipped really was required to be answered: skipping all extra assets
          // and answering the main one is always enough
          expect(roundSlots(wo, p.f1, scan).length).toBe(1 + extra.length);
        },
      ),
      { numRuns: 40 },
    );
  }, 90_000);
});
