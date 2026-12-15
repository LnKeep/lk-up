// The machine Case PDF's numbers (contracts §155): stops overlapping the period and clipped to it,
// the machine with everything under it, the reasons, the card's figures for the same period, the
// top three causes, the repeats, the money and the cost of a downtime hour — plus the maintenance
// rollup with a window and a grouping (§155.4) and the setting's reader and schema (§155.3).

import { describe, expect, it } from "vitest";
import { maintenanceByAsset } from "../src/asset-value.ts";
import {
  CASE_TOP_CAUSES,
  type CaseInput,
  caseSheet,
  downtimeHourCostOf,
  isDowntimeHourCost,
} from "../src/case-sheet.ts";
import {
  type ReliabilityAsset,
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  reliabilityReport,
} from "../src/reliability.ts";
import { repeatCount } from "../src/repeat.ts";
import { OrgSettingsSchema } from "../src/zod/core.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 9, 21, 12);
const FROM = NOW - 90 * DAY;
const TO = NOW + DAY; // the card's window: to the start of tomorrow, cut at now

const tree: ReliabilityAsset[] = [
  { id: "M1", kind: "machine", parent_id: null, deleted: false },
  { id: "S1", kind: "sub_assembly", parent_id: "M1", deleted: false },
  { id: "P1", kind: "position", parent_id: "S1", deleted: false },
  { id: "M2", kind: "machine", parent_id: null, deleted: false },
];

let n = 0;
function stop(
  asset_id: string,
  started_at: number,
  ended_at: number | null,
  reason = "breakdown",
  deleted = false,
): ReliabilityStop {
  n += 1;
  return { id: `st${n}`, asset_id, started_at, ended_at, reason, deleted };
}

function wo(fields: Partial<ReliabilityWorkOrder> & { id: string }): ReliabilityWorkOrder {
  return {
    asset_id: "M1",
    type: "corrective",
    status: "done",
    closed_at: NOW - DAY,
    problem_code_id: null,
    deleted: false,
    ...fields,
  };
}

const MONEY = {
  maintenance: {
    work_orders: 2,
    labor_cost: 300,
    parts_cost: 120.5,
    other_cost: 10,
    total: 430.5,
    incomplete: false,
  },
  downtime_hour_cost: null,
};

function input(over: Partial<CaseInput>): CaseInput {
  return {
    machine_id: "M1",
    period: { from: FROM, to: TO },
    now: NOW,
    stops: [],
    workOrders: [],
    assets: tree,
    money: null,
    ...over,
  };
}

describe("caseSheet stops (contracts §155.2)", () => {
  it("counts the stops that start in the period or overlap it, clips the hours, runs an open one to now", () => {
    const stops = [
      stop("M1", FROM - 5 * HOUR, FROM + 2 * HOUR), // starts before: 2 h inside
      stop("M1", NOW - 10 * DAY, NOW - 10 * DAY + 3 * HOUR), // 3 h
      stop("M1", NOW - 4 * HOUR, null), // open: 4 h up to now
      stop("M1", FROM - 3 * DAY, FROM - 2 * DAY), // before the period: not a stop of it
      stop("M1", NOW - 2 * DAY, NOW - 2 * DAY + HOUR, "breakdown", true), // deleted
      stop("M2", NOW - 3 * DAY, NOW - 3 * DAY + HOUR), // another machine
    ];
    const sheet = caseSheet(input({ stops }));
    expect(sheet.stops.count).toBe(3);
    expect(sheet.stops.ms).toBe(9 * HOUR);
    expect(sheet.stops.reasons).toEqual([{ reason: "breakdown", stops: 3, ms: 9 * HOUR }]);
    expect(sheet.figures.downtime_ms).toBe(9 * HOUR);
    expect(sheet.period).toEqual({ from: FROM, to: NOW });
  });

  it("counts the stops of the sub-assemblies and positions with the machine; a part's own card has its own", () => {
    const stops = [
      stop("M1", NOW - 5 * DAY, NOW - 5 * DAY + HOUR),
      stop("S1", NOW - 4 * DAY, NOW - 4 * DAY + 2 * HOUR),
      stop("P1", NOW - 3 * DAY, NOW - 3 * DAY + 3 * HOUR),
    ];
    expect(caseSheet(input({ stops })).stops.count).toBe(3);
    expect(caseSheet(input({ stops })).stops.ms).toBe(6 * HOUR);
    // a card of a position (outside the sheet's contract, but the rule is the card's): its own only
    expect(caseSheet(input({ stops, machine_id: "P1" })).stops.count).toBe(1);
  });

  it("counts overlapping stops of one reason once and keeps the reasons apart, most hours first", () => {
    const at = NOW - 6 * DAY;
    const stops = [
      stop("M1", at, at + 4 * HOUR),
      stop("S1", at + 2 * HOUR, at + 6 * HOUR), // overlaps the first: union 6 h
      stop("M1", NOW - 3 * DAY, NOW - 3 * DAY + 10 * HOUR, "planned"),
      stop("M1", NOW - 2 * DAY, NOW - 2 * DAY + HOUR, "unspecified"),
    ];
    const sheet = caseSheet(input({ stops }));
    expect(sheet.stops.reasons).toEqual([
      { reason: "planned", stops: 1, ms: 10 * HOUR },
      { reason: "breakdown", stops: 2, ms: 6 * HOUR },
      { reason: "unspecified", stops: 1, ms: HOUR },
    ]);
    expect(sheet.stops.count).toBe(4);
    expect(sheet.stops.ms).toBe(17 * HOUR);
    // Downtime is the card's figure: breakdown only
    expect(sheet.figures.downtime_ms).toBe(6 * HOUR);
    expect(sheet.unspecified).toEqual({ stops: 1, downtime_ms: HOUR });
  });

  it("gives the figures of the card's Reliability block for the same machine and window", () => {
    const stops = [
      stop("M1", NOW - 20 * DAY, NOW - 20 * DAY + 5 * HOUR),
      stop("S1", NOW - 9 * DAY, NOW - 9 * DAY + 3 * HOUR),
    ];
    const workOrders = [wo({ id: "w1", problem_code_id: "BRD" })];
    const sheet = caseSheet(input({ stops, workOrders }));
    const card = reliabilityReport(
      stops.map((s) => ({ ...s, asset_id: "M1" })),
      workOrders,
      ["M1"],
      { from: FROM, to: TO },
      NOW,
    );
    expect(sheet.figures).toEqual(card.figures);
  });

  it("an empty period has no stops and zero figures", () => {
    const sheet = caseSheet(input({}));
    expect(sheet.stops).toEqual({ count: 0, ms: 0, reasons: [] });
    expect(sheet.figures.failures).toBe(0);
    expect(sheet.causes).toEqual({ top: [], no_code: 0 });
    expect(sheet.repeats).toBe(0);
    expect(sheet.maintenance).toBeNull();
    expect(sheet.downtime_cost).toBeNull();
  });
});

describe("caseSheet causes and repeats (contracts §155.2)", () => {
  it("names the three most frequent coded problems and counts the work orders without a code apart", () => {
    const fixed = (id: string, code: string | null, days: number, asset = "M1") =>
      wo({ id, problem_code_id: code, closed_at: NOW - days * DAY, asset_id: asset });
    const workOrders = [
      fixed("a1", "BRD", 3),
      fixed("a2", "BRD", 10),
      fixed("a3", "BRD", 20, "S1"), // a sub-assembly's counts for the machine
      fixed("b1", "WEA", 4),
      fixed("b2", "WEA", 30),
      fixed("c1", "NOI", 5),
      fixed("d1", "ELE", 6),
      fixed("n1", null, 7),
      fixed("n2", null, 8),
      fixed("old", "OLD", 200), // outside the period
      fixed("other", "BRD", 3, "M2"), // another machine
    ];
    const sheet = caseSheet(input({ workOrders }));
    expect(CASE_TOP_CAUSES).toBe(3);
    expect(sheet.causes.top).toEqual([
      { code_id: "BRD", count: 3 },
      { code_id: "WEA", count: 2 },
      { code_id: "ELE", count: 1 },
    ]);
    expect(sheet.causes.no_code).toBe(2);
  });

  it("counts repeats with the one rule (repeatCount over the machine's work orders)", () => {
    const workOrders = [
      wo({ id: "r1", problem_code_id: "BRD", closed_at: NOW - 60 * DAY }),
      wo({ id: "r2", problem_code_id: "BRD", closed_at: NOW - 30 * DAY, asset_id: "S1" }),
      wo({ id: "r3", problem_code_id: "BRD", closed_at: NOW - 5 * DAY }),
      wo({ id: "r4", problem_code_id: "WEA", closed_at: NOW - 5 * DAY }),
      wo({ id: "r5", problem_code_id: "BRD", closed_at: NOW - 5 * DAY, asset_id: "M2" }),
    ];
    const sheet = caseSheet(input({ workOrders }));
    expect(sheet.repeats).toBe(2);
    const moved = workOrders.map((w) => (w.asset_id === "S1" ? { ...w, asset_id: "M1" } : w));
    expect(sheet.repeats).toBe(
      repeatCount(
        moved.filter((w) => w.asset_id === "M1"),
        { from: FROM, to: TO },
        NOW,
      ),
    );
    // a window narrower than the history counts only the repeats that fall in it
    const narrow = caseSheet(input({ workOrders, period: { from: NOW - 10 * DAY, to: TO } }));
    expect(narrow.repeats).toBe(1);
  });
});

describe("caseSheet money (contracts §155.3, §155.4)", () => {
  const stops = [stop("M1", NOW - 5 * DAY, NOW - 5 * DAY + 62 * HOUR + 30 * 60_000)];

  it("has no money at all without cost visibility", () => {
    const sheet = caseSheet(input({ stops, money: null }));
    expect(sheet.maintenance).toBeNull();
    expect(sheet.downtime_cost).toBeNull();
  });

  it("prints no downtime cost without the plant's rate; maintenance still shows", () => {
    const sheet = caseSheet(input({ stops, money: MONEY }));
    expect(sheet.maintenance).toEqual(MONEY.maintenance);
    expect(sheet.downtime_cost).toBeNull();
  });

  it("multiplies the downtime hours (to two decimals) by the rate so that the printed figures agree", () => {
    const sheet = caseSheet(input({ stops, money: { ...MONEY, downtime_hour_cost: 1200.5 } }));
    expect(sheet.downtime_cost).toEqual({ rate: 1200.5, hours: 62.5, amount: 75031.25 });
    // an odd length rounds to the hundredth of an hour and the amount follows the rounded hours
    const odd = [stop("M1", NOW - 5 * DAY, NOW - 5 * DAY + 20 * 60_000)]; // 1/3 h
    const third = caseSheet(input({ stops: odd, money: { ...MONEY, downtime_hour_cost: 100 } }));
    expect(third.downtime_cost).toEqual({ rate: 100, hours: 0.33, amount: 33 });
  });

  it("multiplies breakdown hours only, never planned or unspecified ones", () => {
    const mixed = [
      stop("M1", NOW - 5 * DAY, NOW - 5 * DAY + 2 * HOUR),
      stop("M1", NOW - 4 * DAY, NOW - 4 * DAY + 50 * HOUR, "planned"),
      stop("M1", NOW - 3 * DAY, NOW - 3 * DAY + 7 * HOUR, "unspecified"),
    ];
    const sheet = caseSheet(input({ stops: mixed, money: { ...MONEY, downtime_hour_cost: 10 } }));
    expect(sheet.downtime_cost).toEqual({ rate: 10, hours: 2, amount: 20 });
  });
});

describe("downtime_hour_cost, the setting (contracts §155.3)", () => {
  it("reads a valid cost and nothing else", () => {
    expect(downtimeHourCostOf({ downtime_hour_cost: 1200 })).toBe(1200);
    expect(downtimeHourCostOf({ downtime_hour_cost: 0.5 })).toBe(0.5);
    expect(downtimeHourCostOf({})).toBeNull();
    expect(downtimeHourCostOf(null)).toBeNull();
    expect(downtimeHourCostOf("1200")).toBeNull();
    for (const bad of [0, -1, 1.005, Number.NaN, 2_000_000_000, "5", null]) {
      expect(downtimeHourCostOf({ downtime_hour_cost: bad })).toBeNull();
      expect(isDowntimeHourCost(bad)).toBe(false);
    }
  });

  it("is a key of the strict organization settings, valid or refused", () => {
    expect(OrgSettingsSchema.safeParse({ downtime_hour_cost: 1250.75 }).success).toBe(true);
    expect(OrgSettingsSchema.safeParse({}).success).toBe(true);
    for (const bad of [0, -5, 1.005, 2_000_000_000, "100"]) {
      expect(OrgSettingsSchema.safeParse({ downtime_hour_cost: bad }).success).toBe(false);
    }
    expect(
      OrgSettingsSchema.safeParse({ document_theme: { preset: "modern" }, downtime_hour_cost: 9 })
        .success,
    ).toBe(true);
  });
});

describe("maintenanceByAsset with a window and a grouping (contracts §155.4)", () => {
  const editable = (id: string, fields: Record<string, unknown>) => ({
    cls: "editable" as const,
    entity_id: id,
    fields,
  });
  const row = (id: string, fields: Record<string, unknown>) => ({
    cls: "row" as const,
    entity_id: id,
    fields,
    retracted_by: null,
  });
  const workOrders = [
    editable("w1", { asset_id: "M1" }),
    editable("w2", { asset_id: "S1" }),
    editable("w3", { asset_id: "M2" }),
    editable("w4", { asset_id: "M1", deleted_at: 1 }),
  ];
  const labor = [
    row("l1", { work_order_id: "w1", minutes: 60, rate_at: 50, worked_on: NOW - 5 * DAY, at: 1 }),
    row("l2", { work_order_id: "w2", minutes: 30, rate_at: 40, worked_on: NOW - 200 * DAY, at: 1 }),
    row("l3", { work_order_id: "w2", minutes: 120, rate_at: 40, worked_on: NOW - 6 * DAY, at: 1 }),
    row("l4", { work_order_id: "w3", minutes: 60, rate_at: 99, worked_on: NOW - 5 * DAY, at: 1 }),
    row("l5", { work_order_id: "w4", minutes: 60, rate_at: 99, worked_on: NOW - 5 * DAY, at: 1 }),
  ];
  const movements = [
    row("m1", {
      work_order_id: "w2",
      part_id: "p",
      delta: -2,
      reason: "consumption",
      unit_cost_at: 10.5,
      at: NOW - 7 * DAY,
    }),
    row("m2", {
      work_order_id: "w2",
      part_id: "p",
      delta: -1,
      reason: "consumption",
      unit_cost_at: 10.5,
      at: NOW - 300 * DAY,
    }),
    row("m3", {
      work_order_id: "w1",
      part_id: "p",
      delta: 1,
      reason: "receipt",
      unit_cost_at: 10.5,
      at: NOW - 5 * DAY,
    }),
  ];
  const costs = [
    row("c1", { work_order_id: "w1", amount: 25, label: "Crane", at: NOW - 4 * DAY }),
    row("c2", { work_order_id: "w1", amount: 999, label: "Old", at: NOW - 400 * DAY }),
  ];
  const machineOf = (id: string) => (id === "S1" ? "M1" : id);
  const window = { from: FROM, to: TO };

  it("sums the machine's cost with its sub-assembly's work orders, only the rows dated in the period", () => {
    const got = maintenanceByAsset(workOrders, labor, movements, costs, {
      window,
      groupBy: machineOf,
    });
    expect(got.get("M1")).toEqual({
      work_orders: 2,
      labor_cost: 50 + 80, // l1 + l3; l2 is 200 days old
      parts_cost: 21, // m1 only; m2 is old, m3 is a receipt
      other_cost: 25, // c1; c2 is old
      total: 50 + 80 + 21 + 25,
      incomplete: false,
    });
    expect(got.get("M2")?.labor_cost).toBe(99);
    expect(got.has("S1")).toBe(false);
  });

  it("without options is the all-time per-asset rollup of the card, as before", () => {
    const got = maintenanceByAsset(workOrders, labor, movements, costs);
    expect(got.get("S1")?.labor_cost).toBe(20 + 80);
    expect(got.get("S1")?.parts_cost).toBe(31.5);
    expect(got.get("M1")?.other_cost).toBe(1024);
    expect(got.get("M1")?.work_orders).toBe(1); // the deleted one never counts
  });

  it("splits cleanly: the sums of two consecutive windows are the all-time sum", () => {
    const mid = NOW - 100 * DAY;
    const whole = maintenanceByAsset(workOrders, labor, movements, costs, { groupBy: machineOf });
    const early = maintenanceByAsset(workOrders, labor, movements, costs, {
      window: { from: 0, to: mid },
      groupBy: machineOf,
    });
    const late = maintenanceByAsset(workOrders, labor, movements, costs, {
      window: { from: mid, to: NOW + DAY },
      groupBy: machineOf,
    });
    const sum = (k: "labor_cost" | "parts_cost" | "other_cost" | "total") =>
      Math.round(((early.get("M1")?.[k] ?? 0) + (late.get("M1")?.[k] ?? 0)) * 100) / 100;
    for (const k of ["labor_cost", "parts_cost", "other_cost", "total"] as const) {
      expect(sum(k)).toBe(whole.get("M1")?.[k]);
    }
  });

  it("flags an entry with no rate or no price as incomplete", () => {
    const unpriced = [
      row("l9", { work_order_id: "w1", minutes: 60, rate_at: null, worked_on: NOW - DAY, at: 1 }),
    ];
    const got = maintenanceByAsset(workOrders, unpriced, [], [], { window, groupBy: machineOf });
    expect(got.get("M1")?.incomplete).toBe(true);
  });
});
