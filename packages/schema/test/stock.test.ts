import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  belowMinimum,
  isLiveMovement,
  partStock,
  type StockMovement,
  stockByPart,
  stockLevel,
  stockOf,
} from "../src/stock.ts";

const P1 = "part-1";
const P2 = "part-2";
const ROOM = "room";

function m(part: string, delta: number, extra: Partial<StockMovement> = {}): StockMovement {
  return { part_id: part, storeroom_id: ROOM, delta, ...extra };
}

describe("stock is Σ delta of the live movements (contracts §35, decision 1)", () => {
  it("sums receipts, consumption, adjustments and returns per part and storeroom", () => {
    const stock = stockByPart([
      m(P1, 10),
      m(P1, -3),
      m(P1, -1),
      m(P1, 1),
      m(P2, 2, { storeroom_id: "other" }),
      m(P2, -5),
    ]);
    expect(stock.get(P1)?.get(ROOM)).toBe(7);
    expect(stock.get(P2)?.get(ROOM)).toBe(-5);
    expect(stock.get(P2)?.get("other")).toBe(2);
    expect(stockOf(stock, P1)).toBe(7);
    expect(stockOf(stock, P2)).toBe(-3);
    expect(stockOf(stock, "nobody")).toBe(0);
    expect(partStock(P1, [m(P1, 10), m(P1, -3), m(P2, 100)])).toBe(7);
  });

  it("leaves out a retracted row and the retract row that cancelled it", () => {
    const rows: StockMovement[] = [
      m(P1, 10),
      m(P1, -4, { retracted_by: "r1" }),
      m(P1, -4, { retracts: "orig" }),
      m(P1, -1),
    ];
    expect(isLiveMovement(rows[1] as StockMovement)).toBe(false);
    expect(isLiveMovement(rows[2] as StockMovement)).toBe(false);
    expect(partStock(P1, rows)).toBe(9);
  });

  it("keeps fractions tidy and never answers -0", () => {
    expect(partStock(P1, [m(P1, 0.1), m(P1, 0.2), m(P1, -0.3)])).toBe(0);
    expect(Object.is(partStock(P1, [m(P1, 1), m(P1, -1)]), -0)).toBe(false);
    expect(partStock(P1, [m(P1, 1.5), m(P1, -0.25)])).toBe(1.25);
  });

  it("lists the parts below their minimum, never those without one or exactly at it", () => {
    const stock = stockByPart([m(P1, 1), m(P2, 5), m("p3", 2)]);
    const parts = [
      { id: P1, min_qty: 2 },
      { id: P2, min_qty: 5 },
      { id: "p3", min_qty: null },
      { id: "p4", min_qty: 1 }, // no movements at all: stock 0
      { id: "p5", min_qty: 0 }, // stock 0 is not below 0
    ];
    expect(belowMinimum(parts, stock).map((p) => p.id)).toEqual([P1, "p4"]);
    expect(stockLevel(1, 2)).toBe("stop");
    expect(stockLevel(5, 5)).toBe("warn");
    expect(stockLevel(6, 5)).toBe("ok");
    expect(stockLevel(-3, null)).toBe("ok");
  });

  const arbMovement: fc.Arbitrary<StockMovement> = fc.record({
    part_id: fc.constantFrom(P1, P2, "p3"),
    storeroom_id: fc.constantFrom(ROOM, "other"),
    delta: fc.integer({ min: -50, max: 50 }).filter((d) => d !== 0),
    retracts: fc.option(fc.constant("x"), { nil: null }),
    retracted_by: fc.option(fc.constant("y"), { nil: null }),
  });

  it("property: the stock of every part equals Σ delta over the live rows, whatever the mix and order", () => {
    fc.assert(
      fc.property(fc.array(arbMovement, { maxLength: 60 }), (rows) => {
        const stock = stockByPart(rows);
        for (const part of [P1, P2, "p3"]) {
          const expected = rows
            .filter((r) => r.part_id === part && r.retracts === null && r.retracted_by === null)
            .reduce((sum, r) => sum + r.delta, 0);
          if (stockOf(stock, part) !== expected) return false;
          if (partStock(part, rows) !== expected) return false;
        }
        // order never matters
        const shuffled = [...rows].reverse();
        return [P1, P2, "p3"].every((p) => partStock(p, shuffled) === partStock(p, rows));
      }),
    );
  });

  it("property: a part is below its minimum exactly when its stock is smaller than it", () => {
    fc.assert(
      fc.property(
        fc.array(arbMovement, { maxLength: 40 }),
        fc.option(fc.integer({ min: -5, max: 60 }), { nil: null }),
        (rows, min) => {
          const stock = stockByPart(rows);
          const listed = belowMinimum([{ id: P1, min_qty: min }], stock).length === 1;
          const qty = stockOf(stock, P1);
          const expected = min !== null && qty < min;
          return listed === expected && (stockLevel(qty, min) === "stop") === expected;
        },
      ),
    );
  });
});
