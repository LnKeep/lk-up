// The BOM's pure rules (contracts §80.1–80.2): which quantities a line may hold, and its value.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bomQtyValid, bomTotal } from "../src/bom.ts";
import { lineCost } from "../src/money.ts";
import { COUNT_PART_UNITS } from "../src/parts-stock.ts";

describe("bomQtyValid", () => {
  it("a positive finite number, whole for a count unit; the default unit is pc", () => {
    expect(bomQtyValid(1, "pc")).toBe(true);
    expect(bomQtyValid(12, "Box")).toBe(true);
    expect(bomQtyValid(2.5, "m")).toBe(true);
    expect(bomQtyValid(0.25, "L")).toBe(true);
    expect(bomQtyValid(1.5, "pc")).toBe(false);
    expect(bomQtyValid(1.5, " pair ")).toBe(false);
    expect(bomQtyValid(1.5, null)).toBe(false);
    expect(bomQtyValid(1.5, undefined)).toBe(false);
    expect(bomQtyValid(0, "m")).toBe(false);
    expect(bomQtyValid(-1, "m")).toBe(false);
    expect(bomQtyValid(Number.NaN, "m")).toBe(false);
    expect(bomQtyValid(Number.POSITIVE_INFINITY, "m")).toBe(false);
    expect(bomQtyValid("2", "m")).toBe(false);
    expect(bomQtyValid(null, "m")).toBe(false);
  });

  it("property: a count unit takes exactly the positive integers", () => {
    fc.assert(
      fc.property(fc.constantFrom(...COUNT_PART_UNITS), fc.double(), (unit, qty) => {
        expect(bomQtyValid(qty, unit)).toBe(Number.isInteger(qty) && qty > 0);
      }),
    );
  });
});

describe("bomTotal", () => {
  it("sums each line to the cent; a line without a unit cost makes the total a floor", () => {
    expect(bomTotal([])).toEqual({ cost: 0, incomplete: false });
    expect(
      bomTotal([
        { qty: 3, unit_cost: 0.035 },
        { qty: 2, unit_cost: 12.5 },
      ]),
    ).toEqual({ cost: 25.11, incomplete: false });
    expect(
      bomTotal([
        { qty: 2, unit_cost: 12.5 },
        { qty: 1, unit_cost: null },
      ]),
    ).toEqual({ cost: 25, incomplete: true });
  });

  it("property: the total is the cent-rounded sum of the lines' costs", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            qty: fc.integer({ min: 1, max: 500 }),
            unit_cost: fc.option(
              fc.integer({ min: 0, max: 1_000_000 }).map((c) => c / 10_000),
              {
                nil: null,
              },
            ),
          }),
        ),
        (lines) => {
          const cents = lines.reduce(
            (sum, l) =>
              sum + (l.unit_cost === null ? 0 : Math.round(lineCost(l.qty, l.unit_cost) * 100)),
            0,
          );
          const total = bomTotal(lines);
          expect(Math.round(total.cost * 100)).toBe(cents);
          expect(total.incomplete).toBe(lines.some((l) => l.unit_cost === null));
        },
      ),
    );
  });
});
