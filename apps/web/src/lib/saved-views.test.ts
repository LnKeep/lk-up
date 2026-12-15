// Saved views (contracts §56): the person's own views of a list in their order, where a new one
// goes, why one cannot be saved, the writes of a save and of a reorder; and the CSV of a list
// (every filtered row, BOM and CRLF like the report CSVs, `lkup-<list>-<date>.csv`).

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import type { ListColumn } from "../components/list/types.ts";
import { listCsv, listCsvRecords, listFileName } from "./list-csv.ts";
import {
  createViewWrite,
  nextPosition,
  reorderWrites,
  type SavedView,
  savedViewsOf,
  saveProblem,
} from "./saved-views.ts";

function state(id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity: "saved_view", entity_id: id, fields, _clocks: {} };
}

const view = (id: string, position: number, name = id): SavedView => ({
  id,
  list: "work_orders",
  name,
  query: "",
  position,
});

describe("saved views (contracts §56)", () => {
  it("lists the person's views of one list by position, then name", () => {
    const states = [
      state("V1", { person_id: "P1", list: "work_orders", name: "B", query: "a=1", position: 2 }),
      state("V2", { person_id: "P1", list: "work_orders", name: "A", query: "", position: 2 }),
      state("V3", { person_id: "P1", list: "requests", name: "R", query: "", position: 0 }),
      state("V4", { person_id: "P2", list: "work_orders", name: "Theirs", query: "", position: 0 }),
      state("V5", { person_id: "P1", list: "work_orders", name: "First", query: "", position: -1 }),
    ];
    expect(savedViewsOf(states, "P1", "work_orders").map((v) => v.name)).toEqual([
      "First",
      "A",
      "B",
    ]);
    expect(savedViewsOf(states, "P2", "requests")).toEqual([]);
    expect(savedViewsOf(states, null, "work_orders")).toEqual([]);
  });

  it("a new view goes last; a name is required and the query fits in 2000", () => {
    expect(nextPosition([])).toBe(0);
    expect(nextPosition([view("a", 0), view("b", 4.5)])).toBe(5.5);
    expect(saveProblem("  ", "")).toBe("name");
    expect(saveProblem("Urgent", "q=".padEnd(2001, "x"))).toBe("long");
    expect(saveProblem("Urgent", "priority=high")).toBeNull();
    expect(createViewWrite("P1", "work_orders", "  Line 2   urgent ", "priority=high", 3)).toEqual({
      entity: "saved_view",
      kind: "create",
      payload: {
        person_id: "P1",
        list: "work_orders",
        name: "Line 2 urgent",
        query: "priority=high",
        position: 3,
      },
    });
  });

  it("a reorder renumbers the views whose place changes, nothing at either end", () => {
    const views = [view("a", 0), view("b", 1), view("c", 2)];
    expect(reorderWrites(views, "c", -1)).toEqual([
      { entity: "saved_view", entity_id: "c", kind: "update", payload: { position: 1 } },
      { entity: "saved_view", entity_id: "b", kind: "update", payload: { position: 2 } },
    ]);
    expect(reorderWrites(views, "a", -1)).toEqual([]);
    expect(reorderWrites(views, "c", 1)).toEqual([]);
    expect(reorderWrites(views, "zzz", 1)).toEqual([]);
    // Positions that were never 0, 1, 2 (two devices saved at once) are straightened out.
    const odd = [view("a", 3), view("b", 3), view("c", 7)];
    expect(reorderWrites(odd, "a", 1).map((w) => [w.entity_id, w.payload.position])).toEqual([
      ["b", 0],
      ["a", 1],
      ["c", 2],
    ]);
  });
});

describe("list CSV (contracts §56)", () => {
  interface Row {
    n: string;
    t: string;
  }
  const columns: ListColumn<Row>[] = [
    { key: "n", header: "Number", text: (r) => r.n },
    { key: "t", header: "Title", text: (r) => r.t },
  ];

  it("the header and every row as text; UTF-8 with a BOM and CRLF like the reports", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ n: `WO-${i + 1}`, t: `Job, ${i}` }));
    const records = listCsvRecords(columns, rows);
    expect(records).toHaveLength(251);
    expect(records[0]).toEqual(["Number", "Title"]);
    const blob = listCsv(columns, rows);
    expect(blob.type).toBe("text/csv;charset=utf-8");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes.slice(3));
    expect(text.split("\r\n")).toHaveLength(252); // 251 records and the final CRLF
    expect(text.startsWith('Number,Title\r\nWO-1,"Job, 0"\r\n')).toBe(true);
  });

  it("contracts §59.3: a column's CSV cell when it has one (a number alone), and CSV-only columns", () => {
    interface Part {
      name: string;
      stock: number;
      unit: string;
    }
    const parts: ListColumn<Part>[] = [
      { key: "name", header: "Name", text: (p) => p.name },
      {
        key: "stock",
        header: "Stock",
        text: (p) => `${p.stock.toLocaleString("en")} ${p.unit}`,
        csv: (p) => String(p.stock),
      },
      { key: "unit", header: "Unit", text: (p) => p.unit, csvOnly: true },
    ];
    expect(listCsvRecords(parts, [{ name: "Gear oil", stock: 12500, unit: "L" }])).toEqual([
      ["Name", "Stock", "Unit"],
      ["Gear oil", "12500", "L"],
    ]);
  });

  it("names the file after the list and the day", () => {
    const at = Date.parse("2026-09-30T17:00:00Z");
    expect(listFileName("work_orders", at, "America/Los_Angeles")).toBe(
      "lkup-work-orders-2026-09-30.csv",
    );
    expect(listFileName("pm", at, "Asia/Tokyo")).toBe("lkup-pm-2026-10-01.csv");
  });
});
