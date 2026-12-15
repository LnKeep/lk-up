// Needs attention cards (contracts §60.3): which refused ops share a card (a transition row and
// its status change, §60.2), which work order a change is about, and who set a status last.

import type { AttentionItem, EntityState, Op, ReadableStore } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { groupAttention, statusSetBy, workOrderIdOf } from "./attention-words.tsx";

let seq = 0;
function item(op: Partial<Op>, reason = "refused"): AttentionItem {
  seq += 1;
  return {
    op: {
      op_id: `op${seq}`,
      hlc: `h${String(seq).padStart(4, "0")}`,
      node_id: "N1",
      actor_id: "P1",
      entity: "work_order",
      entity_id: "WO1",
      kind: "update",
      payload: {},
      schema_v: 1,
      sig: "",
      ...op,
    },
    receipt: null,
    reason,
    status: "open",
  };
}

const status = (to: string, extra: Partial<Op> = {}) =>
  item({ payload: { status: to }, ...extra }, "transition done -> in_progress is not allowed");
const row = (to: string, extra: Partial<Op> = {}, wo = "WO1") =>
  item(
    {
      entity: "wo_status_transition",
      entity_id: `T${seq}`,
      kind: "append",
      payload: { work_order_id: wo, from_status: "open", to_status: to },
      ...extra,
    },
    "transition_not_applied",
  );

const ids = (groups: ReturnType<typeof groupAttention>) =>
  groups.map((g) => g.items.map((i) => i.op.op_id));

describe("groupAttention", () => {
  it("a transition row joins the status change written with it; the rest stay alone", () => {
    const start = status("in_progress");
    const startRow = row("in_progress");
    const other = item({ payload: { priority: "high" } });
    const done = status("done");
    const doneRow = row("done");
    const groups = groupAttention([start, startRow, other, done, doneRow]);
    expect(ids(groups)).toEqual([
      [start.op.op_id, startRow.op.op_id],
      [other.op.op_id],
      [done.op.op_id, doneRow.op.op_id],
    ]);
    expect(groups[0]?.main).toBe(start);
  });

  it("pairs by work order, target status, node and person; the nearest change before the row", () => {
    const a1 = status("in_progress");
    const a2 = status("in_progress"); // started again later: the second row is its
    const elsewhere = row("in_progress", { node_id: "N2" });
    const otherWo = row("in_progress", {}, "WO2");
    const r2 = row("in_progress");
    const groups = groupAttention([a1, a2, elsewhere, otherWo, r2]);
    expect(ids(groups)).toEqual([
      [a1.op.op_id],
      [a2.op.op_id, r2.op.op_id],
      [elsewhere.op.op_id],
      [otherWo.op.op_id],
    ]);
  });

  it("a row listed before its status change still shares its card, placed first", () => {
    const r = row("done");
    const s = status("done", { hlc: "h0000" }); // written before the row
    expect(ids(groupAttention([r, s]))).toEqual([[s.op.op_id, r.op.op_id]]);
  });

  it("a lone row is a card of its own", () => {
    const r = row("done");
    expect(ids(groupAttention([r]))).toEqual([[r.op.op_id]]);
  });
});

describe("workOrderIdOf", () => {
  it("the work order itself, the one a row names, or the one a comment is on", () => {
    expect(workOrderIdOf(status("done"))).toBe("WO1");
    expect(
      workOrderIdOf(
        item({ entity: "checklist_result", kind: "append", payload: { work_order_id: "W" } }),
      ),
    ).toBe("W");
    expect(
      workOrderIdOf(
        item({
          entity: "comment",
          kind: "append",
          payload: { entity: "work_order", entity_id: "W3", body: "x" },
        }),
      ),
    ).toBe("W3");
    expect(workOrderIdOf(item({ entity: "asset", entity_id: "A1" }))).toBeNull();
  });
});

describe("statusSetBy", () => {
  const rowState = (
    fields: Record<string, unknown>,
    retracted: string | null = null,
  ): EntityState => {
    seq += 1;
    return {
      cls: "row",
      entity: "wo_status_transition",
      entity_id: `R${seq}`,
      op_id: `o${seq}`,
      hlc: `h${seq}`,
      actor_id: "SYS",
      fields,
      retracted_by: retracted,
    };
  };
  const store = (rows: EntityState[]) =>
    ({
      scan: (entity: string) => (entity === "wo_status_transition" ? rows : []),
    }) as unknown as ReadableStore;

  it("the latest live row to that status: its `by`, else the row's actor", () => {
    const rows = [
      rowState({ work_order_id: "W", to_status: "done", by: "ANN", at: 100 }),
      rowState({ work_order_id: "W", to_status: "done", by: "BOB", at: 300 }),
      rowState({ work_order_id: "W", to_status: "done", by: "EVE", at: 500 }, "retracted"),
      rowState({ work_order_id: "W", to_status: "in_progress", by: "TOM", at: 400 }),
      rowState({ work_order_id: "X", to_status: "done", by: "ZED", at: 900 }),
      rowState({ work_order_id: "Y", to_status: "done", at: 50 }),
    ];
    expect(statusSetBy(store(rows), "W", "done")).toEqual({ by: "BOB", at: 300 });
    expect(statusSetBy(store(rows), "Y", "done")).toEqual({ by: "SYS", at: 50 });
    expect(statusSetBy(store(rows), "W", "closed")).toBeNull();
    expect(statusSetBy(null, "W", "done")).toBeNull();
  });
});
