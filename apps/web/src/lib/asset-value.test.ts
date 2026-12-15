// Contracts §102.3–§102.4: the purchase fields as typed, the maintenance so far (§40's totals of an
// asset's work orders, summed — a property against summing `workOrderTotals` by hand), and the
// Assets value block and table (rows with all three facts, highest value first, the gap, money to
// the cent).

import { moneyText, workOrderTotals } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AssetRow } from "./asset-tree.ts";
import {
  assetValueBlock,
  assetValueTable,
  maintenanceByAsset,
  maintenanceOf,
  parseLifeMonths,
  parsePurchaseCost,
  shareOfCost,
} from "./asset-value.ts";

function editable(id: string, fields: Record<string, unknown>): EntityState {
  return { cls: "editable", entity: "work_order", entity_id: id, fields, _clocks: {} } as never;
}

function row(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  retracted = false,
): EntityState {
  return {
    cls: "row",
    entity,
    entity_id: id,
    fields,
    retracted_by: retracted ? "x" : null,
  } as never;
}

function asset(id: string, extra: Partial<AssetRow>): AssetRow {
  return {
    id,
    site_id: "S1",
    location_id: null,
    parent_id: null,
    name: id,
    code: null,
    kind: "machine",
    status: "operational",
    criticality: null,
    manufacturer: null,
    model: null,
    serial: null,
    photo_blob_sha: null,
    ...extra,
  };
}

describe("the purchase fields as typed (contracts §102.3)", () => {
  it("an amount of two decimals at most, a comma and spaces accepted; whole months 1–1200", () => {
    expect(parsePurchaseCost("")).toEqual({ value: null });
    expect(parsePurchaseCost("18500")).toEqual({ value: 18500 });
    expect(parsePurchaseCost(" 18 500,5 ")).toEqual({ value: 18500.5 });
    expect(parsePurchaseCost("0.05")).toEqual({ value: 0.05 });
    expect(parsePurchaseCost("12.345")).toEqual({ problem: "decimals" });
    expect(parsePurchaseCost("-3")).toEqual({ problem: "invalid" });
    expect(parsePurchaseCost("abc")).toEqual({ problem: "invalid" });
    expect(parsePurchaseCost("10000000000.01")).toEqual({ problem: "too_large" });
    expect(parseLifeMonths("")).toEqual({ value: null });
    expect(parseLifeMonths("120")).toEqual({ value: 120 });
    expect(parseLifeMonths("0")).toEqual({ problem: "invalid" });
    expect(parseLifeMonths("1201")).toEqual({ problem: "invalid" });
    expect(parseLifeMonths("12.5")).toEqual({ problem: "invalid" });
    expect(shareOfCost(250, 1000)).toBe(25);
    expect(shareOfCost(250, 0)).toBeNull();
  });
});

describe("maintenance so far (contracts §102.3)", () => {
  it("sums §40's totals of the asset's live work orders: labour, parts, other; retracted and deleted left out", () => {
    const wos = [
      editable("W1", { asset_id: "A", status: "done" }),
      editable("W2", { asset_id: "A", status: "open" }),
      editable("W3", { asset_id: "B", status: "open" }),
      editable("W4", { asset_id: "A", status: "open", deleted_at: 5 }),
      editable("W5", { asset_id: null, status: "open" }),
    ];
    const labor = [
      row("labor_entry", "L1", { work_order_id: "W1", minutes: 90, rate_at: 40 }),
      row("labor_entry", "L2", { work_order_id: "W2", minutes: 30, rate_at: null }),
      row("labor_entry", "L3", { work_order_id: "W1", minutes: 60, rate_at: 40 }, true),
      row("labor_entry", "L4", { work_order_id: "W4", minutes: 60, rate_at: 40 }),
      row("labor_entry", "L5", { work_order_id: "W3", minutes: 60, rate_at: 10 }),
    ];
    const movements = [
      row("inventory_movement", "M1", {
        work_order_id: "W1",
        delta: -3,
        reason: "consumption",
        unit_cost_at: 0.0351,
      }),
      row("inventory_movement", "M2", {
        work_order_id: "W2",
        delta: -3,
        reason: "consumption",
        unit_cost_at: 0.0351,
      }),
      row("inventory_movement", "M3", { work_order_id: "W1", delta: 10, reason: "receipt" }),
    ];
    const costs = [
      row("additional_cost", "C1", { work_order_id: "W2", amount: 250 }),
      row("additional_cost", "C2", { work_order_id: "W2", amount: 99 }, true),
    ];
    const byAsset = maintenanceByAsset(wos, labor, movements, costs);
    expect(maintenanceOf(byAsset, "A")).toEqual({
      work_orders: 2,
      labor_cost: 60,
      // §67.2: each line to the cent — 0.11 + 0.11, not 0.21
      parts_cost: 0.22,
      other_cost: 250,
      total: 310.22,
      incomplete: true,
    });
    expect(maintenanceOf(byAsset, "B").total).toBe(10);
    expect(maintenanceOf(byAsset, "nothing")).toMatchObject({ work_orders: 0, total: 0 });
  });

  it("equals summing workOrderTotals work order by work order (property)", () => {
    const arbWo = fc.record({
      asset: fc.constantFrom("A", "B"),
      labor: fc.array(
        fc.record({
          minutes: fc.integer({ min: 1, max: 600 }),
          rate: fc.option(
            fc.integer({ min: 0, max: 20000 }).map((c) => c / 100),
            { nil: null },
          ),
        }),
        { maxLength: 3 },
      ),
      parts: fc.array(
        fc.record({
          qty: fc.integer({ min: 1, max: 20 }),
          cost: fc.integer({ min: 0, max: 100000 }).map((c) => c / 10000),
        }),
        { maxLength: 3 },
      ),
      other: fc.array(
        fc.integer({ min: 0, max: 100000 }).map((c) => c / 100),
        { maxLength: 2 },
      ),
    });
    fc.assert(
      fc.property(fc.array(arbWo, { maxLength: 6 }), (list) => {
        const wos: EntityState[] = [];
        const labor: EntityState[] = [];
        const movements: EntityState[] = [];
        const costs: EntityState[] = [];
        const expected = new Map<string, number>();
        list.forEach((w, i) => {
          const id = `W${i}`;
          wos.push(editable(id, { asset_id: w.asset, status: "open" }));
          w.labor.forEach((l, j) => {
            labor.push(
              row("labor_entry", `${id}L${j}`, {
                work_order_id: id,
                minutes: l.minutes,
                rate_at: l.rate,
              }),
            );
          });
          w.parts.forEach((p, j) => {
            movements.push(
              row("inventory_movement", `${id}M${j}`, {
                work_order_id: id,
                delta: -p.qty,
                reason: "consumption",
                unit_cost_at: p.cost,
              }),
            );
          });
          w.other.forEach((a, j) => {
            costs.push(row("additional_cost", `${id}C${j}`, { work_order_id: id, amount: a }));
          });
          const t = workOrderTotals(
            w.labor.map((l) => ({ minutes: l.minutes, rate_at: l.rate })),
            w.parts.map((p) => ({ delta: -p.qty, reason: "consumption", unit_cost_at: p.cost })),
            w.other.map((amount) => ({ amount })),
          );
          expected.set(w.asset, (expected.get(w.asset) ?? 0) + Math.round(t.total * 100));
        });
        const got = maintenanceByAsset(wos, labor, movements, costs);
        for (const a of ["A", "B"]) {
          if (Math.round(maintenanceOf(got, a).total * 100) !== (expected.get(a) ?? 0)) {
            return false;
          }
        }
        return true;
      }),
      { numRuns: 300 },
    );
  });
});

describe("the Assets value block (contracts §102.4)", () => {
  const today = () => "2026-10-02";
  const assets = [
    asset("press", {
      code: "A-0001",
      name: "Press",
      purchase_cost: 12000,
      purchase_date: "2024-10-02",
      expected_life_months: 120,
    }),
    asset("oven", {
      code: "A-0002",
      name: "Oven",
      purchase_cost: 600,
      purchase_date: "2020-01-01",
      expected_life_months: 24,
    }),
    asset("lathe", { code: "A-0003", name: "Lathe", purchase_cost: 5000 }),
    asset("drill", { code: "A-0004", name: "Drill" }),
  ];
  const label = (id: string) => assets.find((a) => a.id === id)?.code ?? id;
  const spent = new Map([
    [
      "press",
      {
        work_orders: 2,
        labor_cost: 100,
        parts_cost: 20.5,
        other_cost: 0,
        total: 120.5,
        incomplete: false,
      },
    ],
  ]);

  it("one row per asset with all three facts, highest value first; the others are the gap", () => {
    const block = assetValueBlock(assets, spent, today, label);
    expect(block.rows.map((r) => r.asset_id)).toEqual(["press", "oven"]);
    expect(block.rows[0]?.value.value).toBe(9600);
    expect(block.rows[1]?.value).toMatchObject({ value: 0, fully_used: true });
    expect(block.total_value).toBe(9600);
    expect(block.total_cost).toBe(12600);
    expect(block.total_maintenance).toBe(120.5);
    expect(block.completeness).toEqual({
      based_on: 2,
      gaps: [{ kind: "no_value_data", count: 2 }],
    });
    const table = assetValueTable(block, label, {
      asset: "Asset",
      purchased: "Purchased",
      cost: "Cost",
      life: "Life (months)",
      value: "Current value",
      maintenance: "Maintenance so far",
    });
    expect(table.columns).toHaveLength(6);
    expect(table.rows).toEqual([
      ["A-0001", "2024-10-02", "12000.00", "120", "9600.00", "120.50"],
      ["A-0002", "2020-01-01", "600.00", "24", "0.00", "0.00"],
    ]);
  });

  it("every money cell has exactly two decimals and the value never tops the cost (property)", () => {
    const arb = fc.array(
      fc.record({
        cents: fc.integer({ min: 0, max: 10_000_000_00 }),
        months: fc.integer({ min: 1, max: 1200 }),
        back: fc.integer({ min: 0, max: 20_000 }),
      }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(arb, (list) => {
        const rows = list.map((r, i) =>
          asset(`a${i}`, {
            purchase_cost: r.cents / 100,
            expected_life_months: r.months,
            purchase_date: new Date(Date.UTC(2026, 9, 2) - r.back * 86_400_000)
              .toISOString()
              .slice(0, 10),
          }),
        );
        const block = assetValueBlock(rows, new Map(), today, (id) => id);
        const table = assetValueTable(block, (id) => id, {
          asset: "a",
          purchased: "p",
          cost: "c",
          life: "l",
          value: "v",
          maintenance: "m",
        });
        return (
          block.rows.every((r) => r.value.value <= r.value.cost && r.value.value >= 0) &&
          table.rows.every((cells) =>
            [cells[2], cells[4], cells[5]].every((c) => /^\d+\.\d{2}$/.test(c ?? "")),
          ) &&
          block.rows.every(
            (r, i, all) => i === 0 || (all[i - 1]?.value.value ?? 0) >= r.value.value,
          ) &&
          moneyText(block.total_value) === block.total_value.toFixed(2)
        );
      }),
      { numRuns: 300 },
    );
  });
});
