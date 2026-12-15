// Count sessions in the app (contracts §104): the typed quantity, the scan or typed code inside a
// count, the writes of a close (the `count` movements, then the status) and the rows of a session's
// list with their flags and order.

import { describe, expect, it } from "vitest";
import type { MovementRow, PartData, PartRow } from "./parts.tsx";
import {
  type CountLineRow,
  type CountRow,
  cancelCountWrite,
  closeCountWrites,
  countLineWrite,
  countListRows,
  openCountOf,
  parseCount,
  resolveCountScan,
  startCountWrite,
} from "./stock-count.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const OTHER = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";
const ROOM = "R-MAIN";

function part(id: string, extra: Partial<PartRow> = {}): PartRow {
  return {
    id,
    site_id: SITE,
    code: id,
    name: `Part ${id}`,
    description: null,
    manufacturer: null,
    manufacturer_part_no: null,
    unit: "pc",
    unit_cost: 2,
    min_qty: null,
    max_qty: null,
    bin: null,
    category_id: null,
    photo_blob_sha: null,
    ...extra,
  };
}

function move(id: string, partId: string, delta: number, at: number, extra = {}): MovementRow {
  return {
    id,
    site_id: SITE,
    part_id: partId,
    storeroom_id: ROOM,
    delta,
    reason: "receipt",
    work_order_id: null,
    note: null,
    unit_cost_at: null,
    by: "U",
    at,
    retracts: null,
    retracted_by: null,
    ...extra,
  };
}

function line(id: string, partId: string, qty: number, at: number, by = "ANN"): CountLineRow {
  return {
    id,
    site_id: SITE,
    count_id: "C1",
    part_id: partId,
    qty,
    note: null,
    by,
    at,
    retracts: null,
    retracted_by: null,
  };
}

const session: CountRow = {
  id: "C1",
  site_id: SITE,
  storeroom_id: ROOM,
  category_id: null,
  bin_prefix: null,
  blind: false,
  note: null,
  status: "open",
  started_by: "MGR",
  created_at: 5,
  closed_at: null,
  closed_by: null,
};

function data(parts: PartRow[], movements: MovementRow[]) {
  const stock = new Map<string, number>();
  for (const m of movements) stock.set(m.part_id, (stock.get(m.part_id) ?? 0) + m.delta);
  return {
    parts,
    movements,
    roomLimits: [],
    storeroomBySite: new Map([[SITE, { id: ROOM, site_id: SITE, name: "Main", code: "MAIN" }]]),
    stockIn: (p: string) => stock.get(p) ?? 0,
  } as unknown as Pick<
    PartData,
    "parts" | "movements" | "roomLimits" | "storeroomBySite" | "stockIn"
  >;
}

describe("count writes (contracts §104.1–104.5)", () => {
  it("parses a count: zero is fine, a negative or a fraction of a count unit is not", () => {
    expect(parseCount("0", "pc")).toEqual({ qty: 0 });
    expect(parseCount(" 12 ", "pc")).toEqual({ qty: 12 });
    expect(parseCount("2,5", "m")).toEqual({ qty: 2.5 });
    expect(parseCount("2.5", "pc")).toEqual({ problem: "not_whole" });
    expect(parseCount("-1", "pc")).toEqual({ problem: "negative" });
    expect(parseCount("", "pc")).toEqual({ problem: "empty" });
    expect(parseCount("ten", "pc")).toEqual({ problem: "not_a_number" });
  });

  it("start, a line, cancel; one open count per storeroom", () => {
    const start = startCountWrite({
      site_id: SITE,
      storeroom_id: ROOM,
      category_id: null,
      bin_prefix: "  ",
      blind: true,
      note: " Year end ",
      started_by: "MGR",
    });
    expect(start.entity_id).toMatch(/^[0-9A-Z]{26}$/);
    expect(start.payload).toEqual({
      site_id: SITE,
      storeroom_id: ROOM,
      category_id: null,
      bin_prefix: null,
      blind: true,
      note: "Year end",
      status: "open",
      started_by: "MGR",
    });
    expect(countLineWrite(session, "P1", 0, " ")).toEqual({
      entity: "stock_count_line",
      kind: "append",
      payload: { site_id: SITE, count_id: "C1", part_id: "P1", qty: 0 },
    });
    expect(cancelCountWrite(session, "MGR", 9).payload).toEqual({
      status: "cancelled",
      closed_at: 9,
      closed_by: "MGR",
    });
    expect(openCountOf([session], ROOM)?.id).toBe("C1");
    expect(openCountOf([{ ...session, status: "closed" }], ROOM)).toBeUndefined();
  });

  it("the close: the count movements against the stock at each count, then the status", () => {
    const movements = [
      move("M1", "P1", 10, 1),
      move("M2", "P1", 3, 50),
      move("M3", "P2", 4, 1),
      move("M4", "P3", 1, 1),
    ];
    const lines = [line("L1", "P1", 8, 20), line("L2", "P2", 4, 20), line("L3", "P3", 0, 20)];
    const writes = closeCountWrites({
      session,
      lines,
      movements,
      unitCost: (p) => (p === "P1" ? 2.5 : null),
      by: "MGR",
      now: 100,
    });
    expect(
      writes.map((w) => [w.entity, w.kind, w.payload.part_id ?? null, w.payload.delta ?? null]),
    ).toEqual([
      ["inventory_movement", "append", "P1", -2],
      ["inventory_movement", "append", "P3", -1],
      ["stock_count", "update", null, null],
    ]);
    expect(writes[0]?.payload).toMatchObject({
      reason: "count",
      count_id: "C1",
      storeroom_id: ROOM,
      site_id: SITE,
      unit_cost_at: 2.5,
    });
    expect(writes[1]?.payload.unit_cost_at).toBeUndefined();
    expect(writes[2]).toEqual({
      entity: "stock_count",
      entity_id: "C1",
      kind: "update",
      payload: { status: "closed", closed_at: 100, closed_by: "MGR" },
    });
  });
});

describe("the list of a count (contracts §104.4, 104.6)", () => {
  it("not counted first, then by bin; the flags; a found part", () => {
    const parts = [
      part("P1", { bin: "B-02" }),
      part("P2", { bin: "A-01" }),
      part("P3", { bin: "A-02", site_id: OTHER }),
      part("P4", { bin: "C-09", site_id: null }),
    ];
    const movements = [
      move("M1", "P1", 5, 1),
      move("M2", "P1", -1, 40, { reason: "consumption" }),
      move("M3", "P2", 2, 1),
    ];
    const lines = [
      line("L1", "P1", 5, 10, "ANN"),
      line("L2", "P1", 6, 11, "BOB"),
      line("L3", "P4", 1, 12),
    ];
    const rows = countListRows({ session, data: data(parts, movements), lines });
    expect(rows.map((r) => r.part.id)).toEqual(["P2", "P1", "P4"]);
    const p1 = rows.find((r) => r.part.id === "P1");
    expect(p1).toMatchObject({ expected: 4, difference: 1, found: false });
    expect(p1?.line?.id).toBe("L2");
    expect(p1?.moved_after).toEqual({ qty: -1, movements: 1, latest_at: 40 });
    expect(p1?.differing.map((l) => l.by)).toEqual(["ANN", "BOB"]);
    expect(p1?.history.map((l) => l.id)).toEqual(["L1", "L2"]);
    expect(rows.find((r) => r.part.id === "P4")?.found).toBe(true);
    expect(rows.find((r) => r.part.id === "P2")).toMatchObject({ line: null, difference: null });
  });

  it("a closed count: what the close wrote, a gap when something arrived later, a line after the close", () => {
    const closed: CountRow = { ...session, status: "closed", closed_at: 100 };
    const parts = [part("P1"), part("P2")];
    const movements = [
      move("M1", "P1", 5, 1),
      move("W1", "P1", -2, 100, { reason: "count", count_id: "C1" }),
      move("M2", "P2", 5, 1),
      move("W2", "P2", 1, 100, { reason: "count", count_id: "C1" }),
      // a consumption made before the count of P2 that synced after the close
      move("M3", "P2", -1, 15, { reason: "consumption" }),
    ];
    const lines = [line("L1", "P1", 3, 20), line("L2", "P2", 6, 20), line("L9", "P1", 3, 150)];
    const rows = countListRows({ session: closed, data: data(parts, movements), lines });
    const p1 = rows.find((r) => r.part.id === "P1");
    const p2 = rows.find((r) => r.part.id === "P2");
    expect(p1).toMatchObject({ applied: -2, after_close: true });
    expect(p2).toMatchObject({ applied: 1, gap: 1 });
  });
});

describe("a scan inside a count (contracts §104.7)", () => {
  const parts = [part("01J9Z3M4Q8R2T6V0W5X7Y9ZP01", { code: "P-0042" })];
  const resolve = (text: string, instanceId = "INST") =>
    resolveCountScan({
      text,
      session,
      parts: [...parts, part("01J9Z3M4Q8R2T6V0W5X7Y9ZP02", { code: "P-0099", site_id: OTHER })],
      refs: [{ id: "01J9Z3M4Q8R2T6V0W5X7Y9ZP03", code: null, merged_into: parts[0]?.id }],
      instanceId,
    });

  it("a label of this server, a typed code, a merged duplicate's label; refusals", () => {
    const label = "https://qr.linekeeper.net/p/01J9Z3M4Q8R2T6V0W5X7Y9ZP01?s=INST";
    expect(resolve(label)).toEqual({ part: parts[0] });
    expect(resolve(" p-0042 ")).toEqual({ part: parts[0] });
    expect(resolve("https://qr.linekeeper.net/p/01J9Z3M4Q8R2T6V0W5X7Y9ZP03")).toEqual({
      part: parts[0],
    });
    expect(resolve(label, "OTHER")).toEqual({ error: "other_instance" });
    expect(resolve("P-0099")).toEqual({ error: "other_site" });
    expect(resolve("P-7777")).toEqual({ error: "not_found" });
    expect(resolve("https://example.com/x")).toEqual({ error: "unreadable" });
  });
});
