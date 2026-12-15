// The selection store of the lists (contracts §79.1): boxes only while Select is on, «Select all N
// shown» takes exactly the shown rows, a sort keeps the selection, a filter change clears it and
// says so, Done empties it.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseListQuery } from "./list-query.ts";
import { WO_LIST_SPEC } from "./lists/work-orders.tsx";
import {
  filterKeyOf,
  initialSelection,
  type SelectionAction,
  type SelectionState,
  selectedShown,
  selectionReducer,
} from "./selection.ts";

function run(actions: SelectionAction[], start: SelectionState = initialSelection("k")) {
  return actions.reduce(selectionReducer, start);
}

describe("selectionReducer", () => {
  it("picks only while Select is on; Done empties the selection", () => {
    expect(run([{ type: "toggle", id: "a" }]).ids.size).toBe(0);
    const on = run([
      { type: "toggle-mode" },
      { type: "toggle", id: "a" },
      { type: "toggle", id: "b" },
    ]);
    expect([...on.ids]).toEqual(["a", "b"]);
    expect([...run([{ type: "toggle", id: "a" }], on).ids]).toEqual(["b"]);
    const off = run([{ type: "toggle-mode" }], on);
    expect(off.on).toBe(false);
    expect(off.ids.size).toBe(0);
  });

  it("«Select all» takes the shown rows and nothing else", () => {
    const s = run([
      { type: "toggle-mode" },
      { type: "toggle", id: "x" },
      { type: "select-all", ids: ["a", "b"] },
    ]);
    expect([...s.ids]).toEqual(["a", "b"]);
  });

  it("a filter change clears a selection and says so; the same filters keep it", () => {
    const picked = run([{ type: "toggle-mode" }, { type: "toggle", id: "a" }]);
    expect(run([{ type: "filters", key: "k" }], picked)).toBe(picked);
    const changed = run([{ type: "filters", key: "k2" }], picked);
    expect(changed.ids.size).toBe(0);
    expect(changed.cleared).toBe(true);
    expect(changed.on).toBe(true);
    expect(run([{ type: "toggle", id: "b" }], changed).cleared).toBe(false);
    // nothing was picked: nothing to say
    expect(run([{ type: "toggle-mode" }, { type: "filters", key: "k2" }]).cleared).toBe(false);
  });

  it("property: the selection is always a subset of what was picked or selected-all, never kept across filters", () => {
    const action = fc.oneof(
      fc.constant<SelectionAction>({ type: "toggle-mode" }),
      fc.constantFrom("a", "b", "c").map<SelectionAction>((id) => ({ type: "toggle", id })),
      fc
        .subarray(["a", "b", "c", "d"])
        .map<SelectionAction>((ids) => ({ type: "select-all", ids })),
      fc.constant<SelectionAction>({ type: "clear" }),
      fc.constantFrom("k", "k2").map<SelectionAction>((key) => ({ type: "filters", key })),
    );
    fc.assert(
      fc.property(fc.array(action, { maxLength: 30 }), (actions) => {
        let state = initialSelection("k");
        for (const a of actions) {
          const next = selectionReducer(state, a);
          if (!next.on) expect(next.ids.size).toBe(0);
          if (a.type === "filters" && a.key !== state.filterKey) expect(next.ids.size).toBe(0);
          if (a.type === "select-all" && state.on)
            expect([...next.ids].sort()).toEqual([...a.ids].sort());
          state = next;
        }
      }),
    );
  });
});

describe("filterKeyOf and selectedShown", () => {
  it("a sort is not a filter change", () => {
    const a = parseListQuery("?status=open&sort=due", WO_LIST_SPEC);
    const b = parseListQuery("?status=open&sort=-priority", WO_LIST_SPEC);
    const c = parseListQuery("?status=done&sort=due", WO_LIST_SPEC);
    expect(filterKeyOf(a, WO_LIST_SPEC)).toBe(filterKeyOf(b, WO_LIST_SPEC));
    expect(filterKeyOf(a, WO_LIST_SPEC)).not.toBe(filterKeyOf(c, WO_LIST_SPEC));
  });

  it("only picked rows that are still shown count, in the list's order", () => {
    const rows = [{ id: "c" }, { id: "a" }, { id: "b" }];
    expect(selectedShown(new Set(["a", "c", "gone"]), rows, (r) => r.id)).toEqual([
      { id: "c" },
      { id: "a" },
    ]);
  });
});
