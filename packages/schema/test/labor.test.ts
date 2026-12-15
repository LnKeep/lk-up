// Contracts §40: the cost of a work order and the duration a person types, as pure functions.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  formatDuration,
  hoursOf,
  laborCost,
  parseDuration,
  roundMoney,
  workOrderTotals,
} from "../src/labor.ts";
import { LABOR_MINUTES_MAX } from "../src/tables/labor.ts";

describe("durations (h:mm)", () => {
  it("reads minutes and h:mm, refuses the rest", () => {
    expect(parseDuration("45")).toBe(45);
    expect(parseDuration(" 90 ")).toBe(90);
    expect(parseDuration("1:30")).toBe(90);
    expect(parseDuration("0:05")).toBe(5);
    expect(parseDuration("24:00")).toBe(1_440);
    expect(parseDuration("1440")).toBe(1_440);
    for (const bad of [
      "",
      "0",
      "0:00",
      "1441",
      "24:01",
      "1:60",
      "1.5",
      "1h",
      "-30",
      "1:5",
      "abc",
    ]) {
      expect(parseDuration(bad), bad).toBeNull();
    }
  });

  it("formats minutes as h:mm and reads them back", () => {
    expect(formatDuration(90)).toBe("1:30");
    expect(formatDuration(45)).toBe("0:45");
    expect(formatDuration(600)).toBe("10:00");
    fc.assert(
      fc.property(fc.integer({ min: 1, max: LABOR_MINUTES_MAX }), (m) => {
        return parseDuration(formatDuration(m)) === m && parseDuration(String(m)) === m;
      }),
    );
  });

  it("hours are a decimal to two places", () => {
    expect(hoursOf(90)).toBe(1.5);
    expect(hoursOf(45)).toBe(0.75);
    expect(hoursOf(100)).toBe(1.67);
  });
});

describe("the cost of a work order", () => {
  it("labour: minutes at the rate copied when the entry was written; none without a rate", () => {
    expect(laborCost(90, 30)).toBe(45);
    expect(laborCost(45, 38)).toBe(28.5);
    expect(laborCost(90, null)).toBeNull();
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });

  it("sums labour, parts (consumption adds, return takes away) and other costs; flags what is short", () => {
    const totals = workOrderTotals(
      [
        { minutes: 90, rate_at: 30 },
        { minutes: 30, rate_at: 40 },
      ],
      [
        { delta: -2, reason: "consumption", unit_cost_at: 12.5 },
        { delta: 1, reason: "return", unit_cost_at: 12.5 },
        { delta: 5, reason: "receipt", unit_cost_at: 100 }, // not a use of the work order
      ],
      [{ amount: 250 }, { amount: 19.99 }],
    );
    expect(totals).toEqual({
      labor_entries: 2,
      labor_minutes: 120,
      labor_cost: 65,
      labor_incomplete: false,
      parts_lines: 2,
      parts_cost: 12.5,
      parts_incomplete: false,
      other_entries: 2,
      other_cost: 269.99,
      total: 347.49,
      incomplete: false,
    });
    const short = workOrderTotals(
      [
        { minutes: 60, rate_at: null },
        { minutes: 60, rate_at: 20 },
      ],
      [{ delta: -1, reason: "consumption", unit_cost_at: null }],
      [],
    );
    expect(short.labor_minutes).toBe(120);
    expect(short.labor_cost).toBe(20);
    expect(short.labor_incomplete).toBe(true);
    expect(short.parts_incomplete).toBe(true);
    expect(short.parts_cost).toBe(0);
    expect(short.incomplete).toBe(true);
    expect(short.total).toBe(20);
    const empty = workOrderTotals([], [], []);
    expect(empty.total).toBe(0);
    expect(empty.incomplete).toBe(false);
  });

  it("property: the total is the three sums, to the cent, and complete exactly when nothing is missing", () => {
    const money = fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100);
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            minutes: fc.integer({ min: 1, max: LABOR_MINUTES_MAX }),
            rate_at: fc.option(money, { nil: null }),
          }),
          { maxLength: 6 },
        ),
        fc.array(
          fc.record({
            delta: fc.integer({ min: -5, max: 5 }).filter((d) => d !== 0),
            reason: fc.constantFrom("consumption", "return", "receipt", "adjustment"),
            unit_cost_at: fc.option(money, { nil: null }),
          }),
          { maxLength: 6 },
        ),
        fc.array(fc.record({ amount: money }), { maxLength: 6 }),
        (labor, parts, costs) => {
          const t = workOrderTotals(labor, parts, costs);
          const uses = parts.filter((p) => p.reason === "consumption" || p.reason === "return");
          // Each labour line is rounded to cents on its own (what the list shows), then summed.
          const laborExpected = roundMoney(
            labor.reduce((s, l) => s + (laborCost(l.minutes, l.rate_at) ?? 0), 0),
          );
          const partsExpected = roundMoney(
            uses.reduce((s, p) => s + (p.unit_cost_at === null ? 0 : -p.delta * p.unit_cost_at), 0),
          );
          return (
            t.labor_minutes === labor.reduce((s, l) => s + l.minutes, 0) &&
            t.labor_cost === laborExpected &&
            Math.abs(t.parts_cost - partsExpected) < 0.011 &&
            t.parts_lines === uses.length &&
            t.total === roundMoney(t.labor_cost + t.parts_cost + t.other_cost) &&
            t.incomplete ===
              (labor.some((l) => l.rate_at === null) || uses.some((p) => p.unit_cost_at === null))
          );
        },
      ),
    );
  });
});
