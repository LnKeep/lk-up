// The checklist the device shows and its Done sheet (contracts §59.1): a spent answer is not the
// item's answer — the item reads as unanswered and is answered again; the device's Done sheet
// (`checklistAnswers` → `missingRequired`) and the authority's `checklist_incomplete` agree over
// random conditional checklists, Fail/Pass flips, corrections and offline answers.

import type { ChecklistItem } from "@lkup/schema";
import { type AppendRow, type Op, testkit } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checklistAnswers, latestAnswers, missingRequired, unansweredItems } from "./pm.ts";

const WO = "01JDDDDDDDDDDDDDDDDDDDDDDD";

function row(id: string, fields: Record<string, unknown>, hlc: string): AppendRow {
  return {
    cls: "row",
    entity: "checklist_result",
    entity_id: id,
    op_id: `op-${id}`,
    hlc,
    actor_id: "tech",
    fields: { work_order_id: WO, ...fields },
    retracted_by: null,
  };
}

const GUARD: ChecklistItem[] = [
  { id: "a", label: "Guard intact?", kind: "pass_fail" },
  {
    id: "b",
    label: "Gap after the fix",
    kind: "number",
    unit: "mm",
    max: 2,
    required: true,
    show_if: { item: "a", answer: "fail" },
  },
];

describe("the checklist's answers (contracts §59.1)", () => {
  it("the owner's race: the follow-up's answer is spent — hidden, then shown empty; answered again, it counts", () => {
    const rows = [
      row("a1", { item_id: "a", pass: false, at: 1_000 }, "h1"),
      row("b1", { item_id: "b", value: 5, at: 2_000 }, "h2"),
      row("a2", { item_id: "a", pass: true, at: 3_000 }, "h3"),
    ];
    let shown = checklistAnswers(rows, WO, GUARD);
    expect([...shown.visible]).toEqual(["a"]);
    expect(shown.answers.get("b")).toBeUndefined();
    rows.push(row("a3", { item_id: "a", pass: false, at: 4_000 }, "h4"));
    shown = checklistAnswers(rows, WO, GUARD);
    expect([...shown.visible]).toEqual(["a", "b"]);
    // the item reads as unanswered and blocks Done, though a live answer exists (the copy stays
    // locked: `latestAnswers` still sees it)
    expect(shown.answers.get("b")).toBeUndefined();
    expect(unansweredItems(GUARD, shown.answers).map((i) => i.id)).toEqual(["b"]);
    expect(missingRequired(GUARD, shown.answers).map((i) => i.id)).toEqual(["b"]);
    expect(latestAnswers(rows, WO).get("b")?.value).toBe(5);
    rows.push(row("b2", { item_id: "b", value: 1, at: 5_000 }, "h5"));
    shown = checklistAnswers(rows, WO, GUARD);
    expect(shown.answers.get("b")).toMatchObject({ value: 1, row_id: "b2", op_id: "op-b2" });
    expect(missingRequired(GUARD, shown.answers)).toEqual([]);
  });

  it("items without a condition show their newest answer, as before", () => {
    const items: ChecklistItem[] = [{ id: "x", label: "Oil level", kind: "pass_fail" }];
    const rows = [
      row("x1", { item_id: "x", pass: false, at: 2_000 }, "h1"),
      row("x2", { item_id: "x", pass: true, at: 1_000 }, "h2"),
    ];
    expect(checklistAnswers(rows, WO, items).answers).toEqual(latestAnswers(rows, WO));
  });
});

// ----- the device and the authority agree -----

type Kind = "pass_fail" | "number" | "text" | "section";

const arbItems: fc.Arbitrary<ChecklistItem[]> = fc
  .array(
    fc.record({
      kind: fc.constantFrom<Kind>(
        "pass_fail",
        "pass_fail",
        "pass_fail",
        "number",
        "text",
        "section",
      ),
      required: fc.boolean(),
      cond: fc.option(
        fc.record({ pick: fc.nat(), answer: fc.constantFrom<"pass" | "fail">("pass", "fail") }),
        { nil: null, freq: 3 },
      ),
    }),
    { minLength: 1, maxLength: 5 },
  )
  .map((specs) => {
    const items: ChecklistItem[] = [{ id: "i0", label: "Item 0", kind: "pass_fail" }];
    specs.forEach((spec, n) => {
      const i = n + 1;
      const item: ChecklistItem = { id: `i${i}`, label: `Item ${i}`, kind: spec.kind };
      if (spec.kind !== "section") {
        if (spec.required) item.required = true;
        const targets = items.filter((t) => t.kind === "pass_fail");
        const target = spec.cond ? targets[spec.cond.pick % targets.length] : undefined;
        if (spec.cond && target) item.show_if = { item: target.id, answer: spec.cond.answer };
      }
      items.push(item);
    });
    return items;
  });

function answerFields(item: ChecklistItem, pass: boolean): Record<string, unknown> {
  if (item.kind === "number") return { value: pass ? 1 : 9 };
  if (item.kind === "text") return { text: "ok" };
  return { pass };
}

describe("the device's Done sheet and the authority agree (contracts §59.1)", () => {
  it("property: the items the Done sheet waits for are exactly the ones `checklist_incomplete` names", async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(
        arbItems,
        fc.array(
          fc.record({
            item: fc.nat({ max: 5 }),
            pass: fc.boolean(),
            backMs: fc.constantFrom(0, 0, 0, 1_500, 4_000),
            correct: fc.constantFrom(false, false, true),
          }),
          { maxLength: 14 },
        ),
        async (items, steps) => {
          run += 1;
          const stand = await testkit.createStand({ seed: 59_500 + run, systemWrites: true });
          const tech = await testkit.createTestNode({
            seed: 59_600 + run,
            actor: testkit.actor(`tech${run}`, "technician", [testkit.SITE_1]),
            clock: stand.clock,
          });
          await testkit.enrol(stand, tech);
          const woId = tech.newId();
          await testkit.pushAccepted(stand.authority, stand.system, [
            await stand.system.op("work_order", woId, "create", {
              site_id: testkit.SITE_1,
              title: "Guard check",
              checklist_snapshot: { version: 1, items },
            }),
            await stand.system.op("work_order", woId, "update", { status: "in_progress" }),
          ]);
          const answerable = items.filter((i) => i.kind !== "section");
          const newest = new Map<string, string>();
          for (const step of steps) {
            stand.clock.advance(1_000);
            const item = answerable[step.item % answerable.length] as ChecklistItem;
            const id = tech.newId();
            const target = step.correct ? newest.get(item.id) : undefined;
            const payload: Record<string, unknown> = {
              work_order_id: woId,
              item_id: item.id,
              at: stand.clock.now() - step.backMs,
              ...answerFields(item, step.pass),
            };
            if (target) payload.retracts = target;
            const op: Op = await tech.op(
              "checklist_result",
              id,
              target ? "retract" : "append",
              payload,
            );
            await testkit.pushAccepted(stand.authority, tech, [op]);
            newest.set(item.id, id);
          }
          // the device: the same rows through the web's own functions
          const rows = [...stand.authority.store.scan("checklist_result")];
          const { answers } = checklistAnswers(rows, woId, items);
          const waits = missingRequired(items, answers).map((i) => i.id);
          stand.clock.advance(1_000);
          const res = await stand.authority.push(
            [await tech.op("work_order", woId, "update", { status: "done" })],
            { node_id: tech.node_id },
          );
          const reason = res.rejected[0]?.reason ?? null;
          const context = JSON.stringify({ items, steps, reason, waits });
          expect(reason, context).toBe(
            waits.length === 0 ? null : `checklist_incomplete: ${waits.join(", ")}`,
          );
        },
      ),
      { numRuns: 60 },
    );
  }, 60_000);
});
