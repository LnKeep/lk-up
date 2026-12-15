// Contracts §72: the maximum and the reorder quantity, stale stock on the site's calendar, the
// count units — pure rules shared by the web, the server and the export.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  COMMON_PART_UNITS,
  COUNT_PART_UNITS,
  isCountUnit,
  isOverMax,
  isStale,
  lastMovementByPart,
  maxBelowMin,
  reorderQty,
  STALE_DAYS_CHOICES,
  STALE_DAYS_DEFAULT,
  staleCutoff,
  staleStock,
  staleTotal,
} from "../src/parts-stock.ts";
import { stockByPart } from "../src/stock.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("the maximum and the reorder quantity (§72.1)", () => {
  it("orders up to the maximum at or below the minimum, back to the minimum without one, nothing above it", () => {
    // the contract's example: min 10, max 50, on hand 4 → 46
    expect(reorderQty(4, { min_qty: 10, max_qty: 50 })).toBe(46);
    expect(reorderQty(10, { min_qty: 10, max_qty: 50 })).toBe(40);
    expect(reorderQty(11, { min_qty: 10, max_qty: 50 })).toBeNull();
    expect(reorderQty(-2, { min_qty: 10, max_qty: 50 })).toBe(52);
    // without a maximum: the hint of before, min − on hand
    expect(reorderQty(4, { min_qty: 10, max_qty: null })).toBe(6);
    expect(reorderQty(10, { min_qty: 10, max_qty: null })).toBeNull();
    // without a minimum nothing triggers
    expect(reorderQty(0, { min_qty: null, max_qty: 50 })).toBeNull();
    // fractions stay tidy
    expect(reorderQty(0.1, { min_qty: 0.5, max_qty: 0.3 + 0.6 })).toBe(0.8);
  });

  it("«Over max» only above a set maximum; the invariant's rule allows equal", () => {
    expect(isOverMax(60, 50)).toBe(true);
    expect(isOverMax(50, 50)).toBe(false);
    expect(isOverMax(60, null)).toBe(false);
    expect(maxBelowMin(10, 5)).toBe(true);
    expect(maxBelowMin(10, 10)).toBe(false);
    expect(maxBelowMin(null, 5)).toBe(false);
    expect(maxBelowMin(10, null)).toBe(false);
  });

  it("property: the reorder quantity lands the stock on the maximum (or the minimum) and never orders above the minimum", () => {
    const n = fc.integer({ min: -50, max: 200 });
    fc.assert(
      fc.property(n, fc.option(n, { nil: null }), fc.option(n, { nil: null }), (onHand, a, b) => {
        const min = a === null ? null : Math.abs(a);
        const max = b === null || min === null ? b && Math.abs(b) : Math.max(min, Math.abs(b));
        const q = reorderQty(onHand, { min_qty: min, max_qty: max });
        if (min === null || onHand > min) return q === null;
        const target = max ?? min;
        return target - onHand > 0 ? q === target - onHand : q === null;
      }),
      { numRuns: 300 },
    );
  });
});

describe("stale stock (§72.2)", () => {
  const NOW = Date.UTC(2026, 9, 1, 15, 0); // 2026-10-01 15:00 UTC
  const part = (id: string, unit_cost: number | null, code: string | null = id) => ({
    id,
    code,
    name: `Part ${id}`,
    unit: "pc",
    unit_cost,
  });
  const mv = (part_id: string, delta: number, at: number, extra = {}) => ({
    part_id,
    storeroom_id: "room",
    delta,
    at,
    ...extra,
  });

  it("the cutoff is the start of the day N − 1 days back on the site's calendar", () => {
    // Los Angeles: 2026-10-01 08:00 local; 180 days back counting today → 2026-04-05 00:00 PDT
    expect(new Date(staleCutoff(NOW, 180, "America/Los_Angeles")).toISOString()).toBe(
      "2026-04-05T07:00:00.000Z",
    );
    expect(new Date(staleCutoff(NOW, 1, "UTC")).toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(new Date(staleCutoff(NOW, 90, "Europe/Madrid")).toISOString()).toBe(
      "2026-07-03T22:00:00.000Z",
    );
    expect(STALE_DAYS_CHOICES[0]).toBe(STALE_DAYS_DEFAULT);
  });

  it("stock on hand that has not moved since the cutoff; the opening receipt is a movement; retracted rows move nothing", () => {
    const movements = [
      mv("old", 5, NOW - 400 * DAY),
      mv("old", -1, NOW - 200 * DAY),
      mv("fresh", 3, NOW - 400 * DAY),
      mv("fresh", -1, NOW - 10 * DAY),
      mv("empty", 2, NOW - 400 * DAY),
      mv("empty", -2, NOW - 300 * DAY),
      mv("opening", 7, NOW - 181 * DAY),
      // a mistaken consumption last week, corrected: it does not count as a movement
      mv("fixed", 4, NOW - 365 * DAY),
      mv("fixed", -1, NOW - 7 * DAY, { retracted_by: "r1" }),
      mv("fixed", -1, NOW - 7 * DAY, { retracts: "x" }),
    ];
    const last = lastMovementByPart(movements);
    expect(last.get("old")).toBe(NOW - 200 * DAY);
    expect(last.get("fixed")).toBe(NOW - 365 * DAY);
    expect(last.has("never")).toBe(false);
    const stock = stockByPart(movements);
    const cutoff = staleCutoff(NOW, 180, "UTC");
    const rows = staleStock(
      [
        part("old", 2.5),
        part("fresh", 1),
        part("empty", 1),
        part("opening", 10),
        part("fixed", null),
        part("never", 1),
      ],
      stock,
      last,
      cutoff,
      NOW,
    );
    expect(rows.map((r) => [r.part.id, r.on_hand, r.value, r.idle_days])).toEqual([
      ["opening", 7, 70, 181],
      ["old", 4, 10, 200],
      ["fixed", 4, null, 365],
    ]);
    expect(staleTotal(rows)).toBe(80);
    // a part that never moved has no stock, so it is never stale; negative stock neither
    expect(isStale(0, null, cutoff)).toBe(false);
    expect(isStale(-1, null, cutoff)).toBe(false);
    expect(isStale(1, null, cutoff)).toBe(true);
    expect(isStale(1, cutoff, cutoff)).toBe(false);
    expect(isStale(1, cutoff - 1, cutoff)).toBe(true);
  });

  it("the value is on hand × unit cost to the cent (§67.2)", () => {
    const rows = staleStock(
      [part("a", 0.035)],
      stockByPart([mv("a", 3, NOW - 400 * DAY)]),
      new Map([["a", NOW - 400 * DAY]]),
      staleCutoff(NOW, 90, "UTC"),
      NOW,
    );
    expect(rows[0]?.value).toBe(0.11);
  });
});

describe("units (§72.3)", () => {
  it("offers the common units and counts things in whole numbers", () => {
    expect(COMMON_PART_UNITS).toContain("pc");
    expect(COMMON_PART_UNITS).toContain("mL");
    for (const u of COUNT_PART_UNITS) expect(COMMON_PART_UNITS).toContain(u);
    expect(isCountUnit("pc")).toBe(true);
    expect(isCountUnit(" Box ")).toBe(true);
    expect(isCountUnit("PAIR")).toBe(true);
    expect(isCountUnit("m")).toBe(false);
    expect(isCountUnit("kg")).toBe(false);
    expect(isCountUnit("h")).toBe(false);
    expect(isCountUnit("")).toBe(false);
    expect(isCountUnit(null)).toBe(false);
  });
});
