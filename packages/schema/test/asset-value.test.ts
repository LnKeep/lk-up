// Contracts §102.1–§102.2, §102.6–§102.7: the asset's straight-line value (never negative, never
// above the cost, never rising as the days pass, exact cents), the purchase columns in the payload
// schemas, and the pure floor plan rules (where a pin may stand, which lamp it shows).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assetValue, isExpectedLife, monthsElapsed } from "../src/asset-value.ts";
import {
  locationWithin,
  pinLamp,
  pinPlaceOk,
  placeOfAsset,
  planPercent,
} from "../src/floor-plans.ts";
import { PURCHASE_COST_MAX } from "../src/tables/core.ts";
import {
  AssetInsertSchema,
  AssetTemplateInsertSchema,
  AssetUpdateSchema,
  LocationUpdateSchema,
} from "../src/zod/index.ts";
import { IDS, ROWS, T0 } from "./helpers.ts";

const DAY = 86_400_000;
/** A calendar day `YYYY-MM-DD` between 1990 and 2060. */
const arbDay = fc
  .integer({ min: Date.UTC(1990, 0, 1) / DAY, max: Date.UTC(2060, 11, 31) / DAY })
  .map((d) => new Date(d * DAY).toISOString().slice(0, 10));
/** An amount of up to two decimals, 0…the cap. */
const arbCost = fc.integer({ min: 0, max: PURCHASE_COST_MAX * 100 }).map((cents) => cents / 100);
const arbLife = fc.integer({ min: 1, max: 1200 });

describe("monthsElapsed (contracts §102.2)", () => {
  it("counts a month on the same day, clamped to a shorter month's last day", () => {
    expect(monthsElapsed("2026-01-15", "2026-02-14")).toBe(0);
    expect(monthsElapsed("2026-01-15", "2026-02-15")).toBe(1);
    expect(monthsElapsed("2026-01-31", "2026-02-27")).toBe(0);
    expect(monthsElapsed("2026-01-31", "2026-02-28")).toBe(1);
    expect(monthsElapsed("2028-01-31", "2028-02-29")).toBe(1);
    expect(monthsElapsed("2026-01-31", "2026-03-30")).toBe(1);
    expect(monthsElapsed("2026-01-31", "2026-03-31")).toBe(2);
    expect(monthsElapsed("2020-06-10", "2026-06-10")).toBe(72);
    expect(monthsElapsed("2026-06-10", "2026-06-10")).toBe(0);
    expect(monthsElapsed("2026-06-10", "2025-06-10")).toBe(0);
    expect(monthsElapsed("2026-02-30", "2027-01-01")).toBe(0);
  });

  it("never goes down as the later day moves on (property)", () => {
    fc.assert(
      fc.property(arbDay, arbDay, fc.integer({ min: 0, max: 400 }), (from, to, step) => {
        const later = new Date(Date.parse(`${to}T00:00:00Z`) + step * DAY)
          .toISOString()
          .slice(0, 10);
        return monthsElapsed(from, later) >= monthsElapsed(from, to);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("assetValue (contracts §102.2)", () => {
  it("is null without all three facts", () => {
    const facts = { purchase_cost: 1200, purchase_date: "2026-01-01", expected_life_months: 12 };
    expect(assetValue(facts, "2026-06-01")).not.toBeNull();
    expect(assetValue({ ...facts, purchase_cost: null }, "2026-06-01")).toBeNull();
    expect(assetValue({ ...facts, purchase_date: undefined }, "2026-06-01")).toBeNull();
    expect(assetValue({ ...facts, expected_life_months: 0 }, "2026-06-01")).toBeNull();
    expect(assetValue({ ...facts, expected_life_months: 1.5 }, "2026-06-01")).toBeNull();
    expect(assetValue({ ...facts, purchase_cost: -1 }, "2026-06-01")).toBeNull();
    expect(assetValue({ ...facts, purchase_date: "2026-13-01" }, "2026-06-01")).toBeNull();
  });

  it("writes the cost off in equal months, to the cent", () => {
    const facts = { purchase_cost: 1000, purchase_date: "2026-01-10", expected_life_months: 3 };
    expect(assetValue(facts, "2026-01-09")).toMatchObject({
      value: 1000,
      months: 0,
      not_yet: true,
      fully_used: false,
    });
    expect(assetValue(facts, "2026-01-10")).toMatchObject({ value: 1000, not_yet: false });
    expect(assetValue(facts, "2026-02-10")).toMatchObject({ value: 666.67, months: 1 });
    expect(assetValue(facts, "2026-03-10")).toMatchObject({ value: 333.33, months: 2 });
    expect(assetValue(facts, "2026-04-10")).toMatchObject({
      value: 0,
      months: 3,
      fully_used: true,
    });
    expect(assetValue(facts, "2030-01-01")).toMatchObject({
      value: 0,
      months: 3,
      fully_used: true,
    });
    expect(assetValue(facts, "2026-02-10")?.monthly).toBe(333.33);
    // a cost typed with float noise is read to the cent first
    expect(
      assetValue({ ...facts, purchase_cost: 0.1 + 0.2, expected_life_months: 1 }, "2026-01-10")
        ?.value,
    ).toBe(0.3);
  });

  it("never below zero, never above the cost, exact cents (property)", () => {
    fc.assert(
      fc.property(arbCost, arbDay, arbLife, arbDay, (cost, day, life, today) => {
        const v = assetValue(
          { purchase_cost: cost, purchase_date: day, expected_life_months: life },
          today,
        );
        if (v === null) return false;
        // exact cents: the value is a whole number of cents written as a float
        return (
          v.value >= 0 &&
          v.value <= v.cost &&
          v.cost === cost &&
          Math.round(v.value * 100) / 100 === v.value &&
          (v.fully_used ? v.value === 0 : true) &&
          v.months <= life
        );
      }),
      { numRuns: 3000 },
    );
  });

  it("never rises as today moves on (property)", () => {
    fc.assert(
      fc.property(
        arbCost,
        arbDay,
        arbLife,
        arbDay,
        fc.integer({ min: 1, max: 3000 }),
        (cost, day, life, today, step) => {
          const facts = { purchase_cost: cost, purchase_date: day, expected_life_months: life };
          const later = new Date(Date.parse(`${today}T00:00:00Z`) + step * DAY)
            .toISOString()
            .slice(0, 10);
          const a = assetValue(facts, today);
          const b = assetValue(facts, later);
          return a !== null && b !== null && b.value <= a.value;
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("reaches exactly zero on the last month and exactly the cost before the first", () => {
    fc.assert(
      fc.property(arbCost, arbDay, arbLife, (cost, day, life) => {
        const facts = { purchase_cost: cost, purchase_date: day, expected_life_months: life };
        const end = new Date(Date.parse(`${day}T00:00:00Z`) + (life * 31 + 1) * DAY)
          .toISOString()
          .slice(0, 10);
        return assetValue(facts, end)?.value === 0 && assetValue(facts, day)?.value === cost;
      }),
      { numRuns: 1000 },
    );
  });
});

describe("the purchase columns in the payload schemas (contracts §102.1)", () => {
  const asset = { ...ROWS.assetA, created_at: T0, updated_at: T0 };
  const base = Object.fromEntries(
    Object.entries(asset).filter(([k]) => !["_clocks", "deleted_at", "deleted_by"].includes(k)),
  );

  it("takes a calendar day, an amount and a whole number of months", () => {
    const ok = AssetInsertSchema.safeParse({
      ...base,
      purchase_date: "2024-02-29",
      purchase_cost: 18_500.5,
      expected_life_months: 120,
    });
    expect(ok.success).toBe(true);
    expect(AssetUpdateSchema.safeParse({ updated_at: T0, purchase_cost: null }).success).toBe(true);
    for (const bad of [
      { purchase_date: "2025-02-29" },
      { purchase_date: "29/02/2024" },
      { purchase_cost: -0.01 },
      { purchase_cost: PURCHASE_COST_MAX + 1 },
      { expected_life_months: 0 },
      { expected_life_months: 1201 },
      { expected_life_months: 12.5 },
    ]) {
      expect(
        AssetUpdateSchema.safeParse({ updated_at: T0, ...bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
    expect(isExpectedLife(1200)).toBe(true);
  });

  it("a location's plan is a blob hash; a template's life follows the asset's rule", () => {
    expect(
      LocationUpdateSchema.safeParse({ updated_at: T0, plan_blob_sha: "a".repeat(64) }).success,
    ).toBe(true);
    expect(
      LocationUpdateSchema.safeParse({ updated_at: T0, plan_blob_sha: "plan.png" }).success,
    ).toBe(false);
    const tpl = Object.fromEntries(
      Object.entries(ROWS.atplA).filter(
        ([k]) => !["_clocks", "deleted_at", "deleted_by"].includes(k),
      ),
    );
    expect(AssetTemplateInsertSchema.safeParse({ ...tpl, expected_life_months: 96 }).success).toBe(
      true,
    );
    expect(AssetTemplateInsertSchema.safeParse({ ...tpl, expected_life_months: 0 }).success).toBe(
      false,
    );
  });
});

describe("floor plans, pure (contracts §102.6, §102.7)", () => {
  // Hall (site A) ⊃ Line 1 ⊃ Cell; a press on Line 1, its motor without a location, an oven of B.
  const locations: Record<string, { site_id: string; parent_id: string | null }> = {
    hall: { site_id: IDS.siteA, parent_id: null },
    line: { site_id: IDS.siteA, parent_id: "hall" },
    cell: { site_id: IDS.siteA, parent_id: "line" },
    loopA: { site_id: IDS.siteA, parent_id: "loopB" },
    loopB: { site_id: IDS.siteA, parent_id: "loopA" },
    other: { site_id: IDS.siteB, parent_id: null },
  };
  const assets: Record<
    string,
    { site_id: string; location_id: string | null; parent_id: string | null }
  > = {
    press: { site_id: IDS.siteA, location_id: "line", parent_id: null },
    motor: { site_id: IDS.siteA, location_id: null, parent_id: "press" },
    loose: { site_id: IDS.siteA, location_id: null, parent_id: null },
    oven: { site_id: IDS.siteB, location_id: "other", parent_id: null },
    cyc1: { site_id: IDS.siteA, location_id: null, parent_id: "cyc2" },
    cyc2: { site_id: IDS.siteA, location_id: null, parent_id: "cyc1" },
  };
  const assetOf = (id: string) => assets[id];
  const locationOf = (id: string) => locations[id];

  it("an asset stands at its own location or its machine's, cycle-safe", () => {
    expect(placeOfAsset("press", assetOf)).toBe("line");
    expect(placeOfAsset("motor", assetOf)).toBe("line");
    expect(placeOfAsset("loose", assetOf)).toBeNull();
    expect(placeOfAsset("cyc1", assetOf)).toBeNull();
    expect(locationWithin("cell", "hall", locationOf)).toBe(true);
    expect(locationWithin("hall", "cell", locationOf)).toBe(false);
    expect(locationWithin("loopA", "hall", locationOf)).toBe(false);
  });

  it("a pin's asset stands at the plan's location or below, on the pin's site", () => {
    const ok = (loc: string, asset: string, site: string = IDS.siteA) =>
      pinPlaceOk(site, loc, asset, assetOf, locationOf);
    expect(ok("line", "press")).toBe(true);
    expect(ok("hall", "press")).toBe(true);
    expect(ok("hall", "motor")).toBe(true);
    expect(ok("cell", "press")).toBe(false);
    expect(ok("hall", "loose")).toBe(false);
    expect(ok("hall", "oven")).toBe(false);
    expect(ok("other", "oven")).toBe(false);
    expect(ok("other", "oven", IDS.siteB)).toBe(true);
    expect(ok("line", "press", IDS.siteB)).toBe(false);
    expect(ok("nowhere", "press")).toBe(false);
    expect(pinPlaceOk(IDS.siteA, null, "press", assetOf, locationOf)).toBe(false);
  });

  it("the lamp: down → stop, degraded or open work → warn, operational → run, retired → unlit", () => {
    expect(pinLamp("down", 0)).toBe("stop");
    expect(pinLamp("down", 3)).toBe("stop");
    expect(pinLamp("degraded", 0)).toBe("warn");
    expect(pinLamp("operational", 1)).toBe("warn");
    expect(pinLamp("operational", 0)).toBe("run");
    expect(pinLamp("retired", 2)).toBe("off");
    expect(pinLamp("unknown", 0)).toBe("off");
  });

  it("per cent stays 0–100 with two decimals", () => {
    expect(planPercent(-3)).toBe(0);
    expect(planPercent(140)).toBe(100);
    expect(planPercent(33.3333)).toBe(33.33);
    expect(planPercent(Number.NaN)).toBe(0);
    fc.assert(
      fc.property(fc.double({ noNaN: true }), (n) => {
        const p = planPercent(n);
        return p >= 0 && p <= 100 && Math.round(p * 100) / 100 === p;
      }),
    );
  });
});
