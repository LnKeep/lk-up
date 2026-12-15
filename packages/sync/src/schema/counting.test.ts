// The answers that count (contracts §59.1): an answer to a conditional item counts only while the
// item has stayed visible since the answer; a spent answer is answered again. Examples first (the
// owner's offline race, answers given while hidden, three-level chains, corrections), then the
// properties: the sweep `countingAnswers` equals the definition read literally
// (`testkit.countingByDefinition`); items without a condition count exactly as before (the newest
// live row); and on the authority, Done is accepted iff every visible required item has a counting
// answer — Fail/Pass flips, corrections and offline answers with an earlier `at` included.

import { type ChecklistShowIf, visibleItemIds } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../op.ts";
import type { AppendRow } from "../state.ts";
import {
  actor,
  countingByDefinition,
  createStand,
  createTestNode,
  enrol,
  pushAccepted,
  SITE_1,
  type TestNode,
} from "../testkit.ts";
import { countingAnswers } from "./counting.ts";
import { latestVerdicts } from "./invariants.ts";

const WO = "01WORKORDER000000000000000";

interface Item {
  id: string;
  label: string;
  kind: "pass_fail" | "number" | "text" | "section";
  required?: boolean;
  show_if?: ChecklistShowIf;
}

/** A hand-made row: `seq` orders the op clock, `at` the time the answer was given. */
function row(
  id: string,
  item: string,
  at: number,
  seq: number,
  answer: { pass?: boolean; value?: number; text?: string },
  extra: { retracts?: string; retracted_by?: string; work_order_id?: string } = {},
): AppendRow {
  const fields: Record<string, unknown> = {
    work_order_id: extra.work_order_id ?? WO,
    item_id: item,
    at,
    ...answer,
  };
  if (extra.retracts) fields.retracts = extra.retracts;
  return {
    cls: "row",
    entity: "checklist_result",
    entity_id: id,
    op_id: `op-${id}`,
    hlc: `h${String(seq).padStart(6, "0")}`,
    actor_id: "tech",
    fields,
    retracted_by: extra.retracted_by ?? null,
  };
}

const GUARD: Item[] = [
  { id: "a", label: "Guard intact?", kind: "pass_fail" },
  {
    id: "b",
    label: "Gap after the fix",
    kind: "number",
    required: true,
    show_if: { item: "a", answer: "fail" },
  },
];

function view(items: readonly Item[], rows: readonly AppendRow[]) {
  const c = countingAnswers(WO, items, rows);
  return {
    visible: [...c.visible].sort(),
    answers: Object.fromEntries([...c.answers].map(([item, r]) => [item, r.entity_id])),
    counting: rows.filter((r) => c.counts(r)).map((r) => r.entity_id),
  };
}

describe("the answers that count (contracts §59.1)", () => {
  it("the owner's race: the phone's follow-up is spent when the web's Pass hides it; Fail again shows it empty; answered again, it counts", () => {
    // offline phone: A Fail (t1), B 5 mm (t2); the web, online: A Pass (t3) — synced
    const rows = [
      row("a1", "a", 1_000, 1, { pass: false }),
      row("b1", "b", 2_000, 2, { value: 5 }),
      row("a2", "a", 3_000, 3, { pass: true }),
    ];
    // every live row of the unconditional A counts (as before §59); B's is hidden
    expect(view(GUARD, rows)).toEqual({
      visible: ["a"],
      answers: { a: "a2" },
      counting: ["a1", "a2"],
    });
    // A Fail again (t4): B shows EMPTY — its answer was spent at t3
    rows.push(row("a3", "a", 4_000, 4, { pass: false }));
    let c = countingAnswers(WO, GUARD, rows);
    expect([...c.visible].sort()).toEqual(["a", "b"]);
    expect(c.answers.get("b")).toBeUndefined();
    expect([...c.spent]).toEqual(["b1"]);
    // B answered again (t5): it counts
    rows.push(row("b2", "b", 5_000, 5, { value: 5 }));
    c = countingAnswers(WO, GUARD, rows);
    expect(c.answers.get("b")?.entity_id).toBe("b2");
    expect(rows.filter((r) => c.counts(r)).map((r) => r.entity_id)).toEqual([
      "a1",
      "a2",
      "a3",
      "b2",
    ]);
  });

  it("the web's Pass arrives last but was given before the phone's answers: nothing hid B after them", () => {
    // web: A Pass at t0.5 (before the phone's answers by `at`) — hidden at the answer's time?
    // no: by time, A Fail (t1) is the newer verdict; B stays visible and counts
    const rows = [
      row("a1", "a", 1_000, 2, { pass: false }),
      row("b1", "b", 2_000, 3, { value: 5 }),
      row("a0", "a", 500, 4, { pass: true }),
    ];
    expect(view(GUARD, rows)).toEqual({
      visible: ["a", "b"],
      answers: { a: "a1", b: "b1" },
      counting: ["a1", "b1", "a0"],
    });
  });

  it("an answer given while the item was already hidden counts once the item shows, unless a change hid it after the answer", () => {
    const shown = [
      row("a1", "a", 1_000, 1, { pass: false }),
      row("a2", "a", 2_000, 2, { pass: true }),
      // an offline phone still saw the Fail
      row("b1", "b", 3_000, 3, { value: 1 }),
    ];
    expect(view(GUARD, shown).visible).toEqual(["a"]);
    expect(countingAnswers(WO, GUARD, shown).spent.size).toBe(0);
    const later = [...shown, row("a3", "a", 4_000, 4, { pass: false })];
    expect(view(GUARD, later)).toEqual({
      visible: ["a", "b"],
      answers: { a: "a3", b: "b1" },
      counting: ["a1", "a2", "b1", "a3"],
    });
    // a Pass after the answer (while still hidden) hides it again: spent
    const passedAgain = [
      ...shown,
      row("a3", "a", 3_500, 4, { pass: true }),
      row("a4", "a", 4_000, 5, { pass: false }),
    ];
    expect(view(GUARD, passedAgain).answers).toEqual({ a: "a4" });
  });

  it("the same verdict again keeps the follow-up's answer", () => {
    const rows = [
      row("a1", "a", 1_000, 1, { pass: false }),
      row("b1", "b", 2_000, 2, { value: 5 }),
      row("a2", "a", 3_000, 3, { pass: false }),
    ];
    expect(view(GUARD, rows).answers).toEqual({ a: "a2", b: "b1" });
  });

  it("a chain of three: a spent middle answer hides the last item; answered again, the last one shows empty", () => {
    const items: Item[] = [
      { id: "a", label: "Guard intact?", kind: "pass_fail" },
      { id: "b", label: "Guard fixed?", kind: "pass_fail", show_if: { item: "a", answer: "fail" } },
      {
        id: "c",
        label: "Gap after the fix",
        kind: "number",
        required: true,
        show_if: { item: "b", answer: "fail" },
      },
    ];
    const rows = [
      row("a1", "a", 1_000, 1, { pass: false }),
      row("b1", "b", 2_000, 2, { pass: false }),
      row("c1", "c", 3_000, 3, { value: 7 }),
    ];
    expect(view(items, rows).answers).toEqual({ a: "a1", b: "b1", c: "c1" });
    rows.push(row("a2", "a", 4_000, 4, { pass: true }));
    expect(view(items, rows).visible).toEqual(["a"]);
    rows.push(row("a3", "a", 5_000, 5, { pass: false }));
    // B shows empty; C waits for B's verdict, so it is hidden — the old Fail of B does not count
    expect(view(items, rows)).toEqual({
      visible: ["a", "b"],
      answers: { a: "a3" },
      counting: ["a1", "a2", "a3"],
    });
    rows.push(row("b2", "b", 6_000, 6, { pass: false }));
    expect(view(items, rows)).toEqual({
      visible: ["a", "b", "c"],
      answers: { a: "a3", b: "b2" },
      counting: ["a1", "a2", "a3", "b2"],
    });
  });

  it("corrections: a retracted Fail held until its correction; a Pass correction spends the follow-up, a Fail one keeps it", () => {
    const base = [
      row("a1", "a", 1_000, 1, { pass: false }, { retracted_by: "a2" }),
      row("b1", "b", 2_000, 2, { value: 5 }),
    ];
    const toPass = [...base, row("a2", "a", 3_000, 3, { pass: true }, { retracts: "a1" })];
    expect(view(GUARD, toPass)).toEqual({ visible: ["a"], answers: { a: "a2" }, counting: ["a2"] });
    const toFail = [...base, row("a2", "a", 3_000, 3, { pass: false }, { retracts: "a1" })];
    expect(view(GUARD, toFail).answers).toEqual({ a: "a2", b: "b1" });
    // a correction whose time is before the row it retracts: the row never held
    const early = [
      row("a1", "a", 1_000, 1, { pass: false }),
      row("a0", "a", 2_000, 2, { pass: true }, { retracted_by: "a9" }),
      row("b1", "b", 3_000, 3, { value: 5 }),
      row("a9", "a", 1_500, 4, { pass: false }, { retracts: "a0" }),
    ];
    expect(view(GUARD, early).answers).toEqual({ a: "a9", b: "b1" });
  });

  it("items without a condition: the newest live row, every live row counts; other work orders and unknown items are ignored", () => {
    const items: Item[] = [
      { id: "x", label: "Oil level", kind: "pass_fail" },
      { id: "y", label: "Pressure", kind: "number" },
    ];
    const rows = [
      row("x1", "x", 2_000, 1, { pass: false }),
      row("x2", "x", 1_000, 2, { pass: true }),
      row("y1", "y", 1_000, 3, { value: 4 }, { retracted_by: "y2" }),
      row("y2", "y", 1_500, 4, { value: 3 }, { retracts: "y1" }),
      row("z1", "z", 3_000, 5, { pass: true }),
      row("o1", "x", 9_000, 6, { pass: true }, { work_order_id: "01OTHER" }),
    ];
    expect(view(items, rows)).toEqual({
      visible: ["x", "y"],
      answers: { x: "x1", y: "y2" },
      counting: ["x1", "x2", "y2"],
    });
  });
});

// ----- properties -----

/** Checklists of 2–5 items: every later item may wait for an earlier pass/fail one (chains). */
const arbItems: fc.Arbitrary<Item[]> = fc
  .array(
    fc.record({
      kind: fc.constantFrom<Item["kind"]>("pass_fail", "pass_fail", "pass_fail", "number", "text"),
      required: fc.boolean(),
      // a condition on two items of three (`freq`: one in three is none)
      cond: fc.option(
        fc.record({ pick: fc.nat(), answer: fc.constantFrom<"pass" | "fail">("pass", "fail") }),
        { nil: null, freq: 3 },
      ),
    }),
    { minLength: 1, maxLength: 4 },
  )
  .map((specs) => {
    const items: Item[] = [{ id: "i0", label: "Item 0", kind: "pass_fail" }];
    specs.forEach((spec, n) => {
      const i = n + 1;
      const item: Item = { id: `i${i}`, label: `Item ${i}`, kind: spec.kind };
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
  /** The answer's `at`: small numbers, so offline answers land between others and on ties. */
  at: number;
  /** A correction of an earlier live row of the same item (its index among the rows so far). */
  retract: number | null;
  /** The correction's own time before the row it retracts: the row never held. */
  early: boolean;
}

const arbSteps: fc.Arbitrary<Step[]> = fc.array(
  fc.record({
    item: fc.nat({ max: 4 }),
    pass: fc.boolean(),
    at: fc.integer({ min: 0, max: 40 }),
    retract: fc.oneof(
      { arbitrary: fc.constant(null), weight: 3 },
      { arbitrary: fc.nat(), weight: 1 },
    ),
    early: fc.boolean(),
  }),
  { maxLength: 24 },
);

/** Rows as the merge leaves them: a retract names its target, the target its first retract. */
function rowsOf(items: readonly Item[], steps: readonly Step[]): AppendRow[] {
  const rows: AppendRow[] = [];
  steps.forEach((step, seq) => {
    const item = items[step.item % items.length] as Item;
    const answer =
      item.kind === "number"
        ? { value: step.pass ? 1 : 9 }
        : item.kind === "text"
          ? { text: "ok" }
          : { pass: step.pass };
    const live = rows.filter((r) => r.retracted_by === null && r.fields.item_id === item.id);
    const target =
      step.retract === null ? undefined : live[step.retract % Math.max(1, live.length)];
    const id = `r${seq}`;
    if (target) {
      const targetAt = target.fields.at as number;
      const at = step.early ? targetAt - 1 : Math.max(targetAt + 1, step.at);
      rows.push(row(id, item.id, at, seq, answer, { retracts: target.entity_id }));
      target.retracted_by = id;
    } else {
      rows.push(row(id, item.id, step.at, seq, answer));
    }
  });
  return rows;
}

describe("the answers that count: properties (contracts §59.1)", () => {
  it("property: the sweep equals the definition read literally — visible items, the counting answer per item, every live row", () => {
    fc.assert(
      fc.property(arbItems, arbSteps, (items, steps) => {
        const rows = rowsOf(items, steps);
        const sweep = countingAnswers(WO, items, rows);
        const model = countingByDefinition(WO, items, rows);
        const context = JSON.stringify({ items, rows });
        expect([...sweep.visible].sort(), context).toEqual([...model.visible].sort());
        expect(
          Object.fromEntries([...sweep.answers].map(([k, r]) => [k, r.entity_id])),
          context,
        ).toEqual(Object.fromEntries(model.answers));
        for (const r of rows) {
          expect(sweep.counts(r), `${r.entity_id} ${context}`).toBe(
            model.counting.has(r.entity_id),
          );
        }
        // visible now = `visibleItemIds` over the counting answers' verdicts
        const verdicts = (id: string) => {
          const pass = sweep.answers.get(id)?.fields.pass;
          return typeof pass === "boolean" ? pass : undefined;
        };
        expect([...visibleItemIds(items, verdicts)].sort()).toEqual([...sweep.visible].sort());
      }),
      { numRuns: 1_500 },
    );
  });

  it("property: without conditions every live row counts and the newest (by `at`, then the op clock) is the answer, as before §59", () => {
    const plain = arbItems.map((items) => items.map(({ show_if: _s, ...rest }) => rest));
    fc.assert(
      fc.property(plain, arbSteps, (items, steps) => {
        const rows = rowsOf(items, steps);
        const c = countingAnswers(WO, items, rows);
        expect([...c.visible].sort()).toEqual(items.map((i) => i.id).sort());
        expect(rows.filter((r) => c.counts(r))).toEqual(
          rows.filter((r) => r.retracted_by === null),
        );
        const verdicts = latestVerdicts(WO, () => rows);
        for (const item of items) {
          const pass = c.answers.get(item.id)?.fields.pass;
          expect(typeof pass === "boolean" ? pass : null).toBe(verdicts.get(item.id) ?? null);
          expect(c.answers.has(item.id)).toBe(verdicts.has(item.id));
        }
      }),
      { numRuns: 500 },
    );
  });
});

// ----- on the authority: Done and `checklist_incomplete` -----

async function technicianStand(seed: number) {
  const stand = await createStand({ seed, systemWrites: true });
  const tech = await createTestNode({
    seed: seed + 20,
    actor: actor(`tech${seed}`, "technician", [SITE_1]),
    clock: stand.clock,
  });
  await enrol(stand, tech);
  return { stand, tech };
}

function answerFields(item: Item, pass: boolean): Record<string, unknown> {
  if (item.kind === "number") return { value: pass ? 1 : 9 };
  if (item.kind === "text") return { text: "ok" };
  return { pass };
}

describe("Done on the authority (contracts §59.1)", () => {
  it("property: Done is accepted iff every visible required item has a counting answer — flips, corrections and offline answers included", async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        arbItems,
        fc.array(
          fc.record({
            item: fc.nat({ max: 4 }),
            pass: fc.boolean(),
            // an offline phone's answer, given before others that arrived first
            backMs: fc.constantFrom(0, 0, 0, 1_500, 4_000),
            correct: fc.boolean(),
          }),
          { maxLength: 14 },
        ),
        async (items, steps) => {
          run += 1;
          const { stand, tech } = await technicianStand(59_100 + run);
          const woId = tech.newId();
          await pushAccepted(stand.authority, stand.system, [
            await stand.system.op("work_order", woId, "create", {
              site_id: SITE_1,
              title: "Guard check",
              checklist_snapshot: { version: 1, items },
            }),
            await stand.system.op("work_order", woId, "update", { status: "in_progress" }),
          ]);
          const live = new Map<string, string>(); // item → the row to correct
          for (const step of steps) {
            stand.clock.advance(1_000);
            const item = items[step.item % items.length] as Item;
            const at = stand.clock.now() - step.backMs;
            const target = step.correct ? live.get(item.id) : undefined;
            const payload: Record<string, unknown> = {
              work_order_id: woId,
              item_id: item.id,
              at,
              ...answerFields(item, step.pass),
            };
            const id = tech.newId();
            let op: Op;
            if (target) {
              payload.retracts = target;
              op = await tech.op("checklist_result", id, "retract", payload);
            } else {
              op = await tech.op("checklist_result", id, "append", payload);
            }
            await pushAccepted(stand.authority, tech, [op]);
            live.set(item.id, id);
          }
          const rows = [...stand.authority.store.scan("checklist_result")];
          const model = countingByDefinition(woId, items, rows);
          const missing = items
            .filter((i) => i.required && i.kind !== "section" && model.visible.has(i.id))
            .filter((i) => !model.answers.has(i.id))
            .map((i) => i.id);
          stand.clock.advance(1_000);
          const res = await stand.authority.push(
            [await tech.op("work_order", woId, "update", { status: "done" })],
            { node_id: tech.node_id },
          );
          const context = JSON.stringify({ items, steps, reason: res.rejected[0]?.reason });
          expect(res.accepted.length === 1, context).toBe(missing.length === 0);
          if (missing.length > 0) {
            expect(res.rejected[0]?.reason).toBe(`checklist_incomplete: ${missing.join(", ")}`);
          }
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);

  it("the owner's race on the authority: Done is refused while the follow-up is spent, accepted once answered again", async () => {
    const { stand, tech } = await technicianStand(59_001);
    const woId = tech.newId();
    await pushAccepted(stand.authority, stand.system, [
      await stand.system.op("work_order", woId, "create", {
        site_id: SITE_1,
        title: "Guard check",
        checklist_snapshot: { version: 1, items: GUARD },
      }),
      await stand.system.op("work_order", woId, "update", { status: "in_progress" }),
    ]);
    const answer = async (node: TestNode, item: string, fields: Record<string, unknown>) => {
      stand.clock.advance(1_000);
      await pushAccepted(stand.authority, node, [
        await node.op("checklist_result", node.newId(), "append", {
          work_order_id: woId,
          item_id: item,
          ...fields,
        }),
      ]);
    };
    const done = async () => {
      stand.clock.advance(1_000);
      const res = await stand.authority.push(
        [await tech.op("work_order", woId, "update", { status: "done" })],
        { node_id: tech.node_id },
      );
      return res.rejected[0]?.reason ?? null;
    };
    await answer(tech, "a", { pass: false });
    await answer(tech, "b", { value: 5 });
    await answer(tech, "a", { pass: true });
    await answer(tech, "a", { pass: false });
    expect(await done()).toBe("checklist_incomplete: b");
    await answer(tech, "b", { value: 1 });
    expect(await done()).toBeNull();
  });
});
