// Numbers in CSV are just numbers (contracts §59.3).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { csvNumber } from "../src/csv.ts";

describe("csvNumber (contracts §59.3)", () => {
  it("plain digits and a dot: no separator, unit, sign or exponent; trailing zeros dropped", () => {
    expect(csvNumber(1570)).toBe("1570");
    expect(csvNumber(12500)).toBe("12500");
    expect(csvNumber(12.5)).toBe("12.5");
    expect(csvNumber(-3)).toBe("-3");
    expect(csvNumber(0.1 + 0.2)).toBe("0.3");
    expect(csvNumber(2.3456, 3)).toBe("2.346");
    expect(csvNumber(-0.0000001)).toBe("0");
    expect(csvNumber(1e-7, 9)).toBe("0.0000001");
    expect(csvNumber(1e21)).toBe("1000000000000000000000");
    expect(csvNumber(null)).toBe("");
    expect(csvNumber(undefined)).toBe("");
    expect(csvNumber(Number.NaN)).toBe("");
  });

  it("property: the cell reads back as the number rounded to its decimals, and is only digits, a minus and a dot", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e15, max: 1e15 }),
        fc.integer({ min: 0, max: 6 }),
        (value, decimals) => {
          const cell = csvNumber(value, decimals);
          expect(cell).toMatch(/^-?\d+(\.\d+)?$/);
          expect(Number(cell)).toBeCloseTo(Number(value.toFixed(decimals)), decimals);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
