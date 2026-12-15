// Money to the cent, unit prices to four places (contracts §67).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { workOrderTotals } from "../src/labor.ts";
import {
  decimalPlaces,
  lineCost,
  moneyText,
  UNIT_PRICE_DECIMALS,
  unitPriceDecimals,
  unitPriceFits,
  unitPriceText,
} from "../src/money.ts";

describe("moneyText (contracts §67.2)", () => {
  it("exactly two decimals, plain digits; empty for none", () => {
    expect(moneyText(38)).toBe("38.00");
    expect(moneyText(2200)).toBe("2200.00");
    expect(moneyText(12.5)).toBe("12.50");
    expect(moneyText(12345.678)).toBe("12345.68");
    expect(moneyText(0)).toBe("0.00");
    expect(moneyText(-0.001)).toBe("0.00");
    expect(moneyText(-3.5)).toBe("-3.50");
    expect(moneyText(0.1 + 0.2)).toBe("0.30");
    expect(moneyText(1e21)).toBe("1000000000000000000000.00");
    expect(moneyText(null)).toBe("");
    expect(moneyText(undefined)).toBe("");
    expect(moneyText(Number.NaN)).toBe("");
    expect(moneyText(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("unitPriceText (contracts §67.1)", () => {
  it("two to four decimals, the zeros after the second dropped; empty for none", () => {
    expect(unitPriceText(38.5)).toBe("38.50");
    expect(unitPriceText(0.035)).toBe("0.035");
    expect(unitPriceText(0.0351)).toBe("0.0351");
    expect(unitPriceText(12)).toBe("12.00");
    expect(unitPriceText(12345.678)).toBe("12345.678");
    expect(unitPriceText(0.1 + 0.2)).toBe("0.30");
    // only a stored value with more places (an API write) is rounded, and only on the way out
    expect(unitPriceText(0.03516)).toBe("0.0352");
    expect(unitPriceText(-0.00001)).toBe("0.00");
    expect(unitPriceText(null)).toBe("");
    expect(unitPriceText(undefined)).toBe("");
    expect(unitPriceText(Number.NaN)).toBe("");
  });

  it("the places a screen shows", () => {
    expect(unitPriceDecimals(38.5)).toBe(2);
    expect(unitPriceDecimals(0.035)).toBe(3);
    expect(unitPriceDecimals(0.0351)).toBe(4);
    expect(unitPriceDecimals(7)).toBe(2);
  });

  it("property: a price of up to four places reads back exactly, with 2–4 decimals", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000_000 }), (tenThousandths) => {
        const price = tenThousandths / 10 ** UNIT_PRICE_DECIMALS;
        expect(unitPriceFits(price)).toBe(true);
        const text = unitPriceText(price);
        expect(text).toMatch(/^\d+\.\d{2,4}$/);
        expect(Number(text)).toBe(price);
        expect(moneyText(price)).toMatch(/^\d+\.\d{2}$/);
      }),
      { numRuns: 2_000 },
    );
  });
});

describe("unit price input (contracts §67.1)", () => {
  it("up to four decimal places fit, five do not; nothing is rounded", () => {
    expect(unitPriceFits(0.0351)).toBe(true);
    expect(unitPriceFits(Number("0.03510"))).toBe(true);
    expect(unitPriceFits(38.5)).toBe(true);
    expect(unitPriceFits(12)).toBe(true);
    expect(unitPriceFits(0.03512)).toBe(false);
    expect(unitPriceFits(1e-7)).toBe(false);
    expect(decimalPlaces(1e-7)).toBe(7);
    expect(decimalPlaces(1.5e-5)).toBe(6);
    expect(decimalPlaces(1e21)).toBe(0);
    expect(decimalPlaces(0.0351)).toBe(4);
  });
});

describe("line costs to the cent (contracts §67.2)", () => {
  it("quantity × a four-place price rounds per line; the work order sums the lines", () => {
    expect(lineCost(3, 0.0351)).toBe(0.11);
    expect(lineCost(2, 38.5)).toBe(77);
    const totals = workOrderTotals(
      [],
      [
        { delta: -3, reason: "consumption", unit_cost_at: 0.0351 },
        { delta: -3, reason: "consumption", unit_cost_at: 0.0351 },
      ],
      [],
    );
    // 0.11 + 0.11, not 0.2106 → 0.21
    expect(totals.parts_cost).toBe(0.22);
    expect(moneyText(totals.parts_cost)).toBe("0.22");
  });
});
