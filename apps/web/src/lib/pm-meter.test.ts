// PM by meter in the form and on the pages (contracts §54): the trigger ↔ payload, the patch an
// edit sends (a switch either way, a moved due value), the checks, the counter meters of an
// asset, and a schedule's due value with its forecasts.

import { describe, expect, it } from "vitest";
import type { MeterRow } from "./meters.ts";
import {
  checkTrigger,
  counterMetersOf,
  emptyTrigger,
  meterChoices,
  meterDueOf,
  meterForAsset,
  nearestMeterDue,
  parseAmount,
  schedulesOfMeter,
  triggerCreateFields,
  triggerFromSchedule,
  triggerPatch,
} from "./pm-meter.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 8, 1, 7);
const METER = "01JMETER000000000000000000";
const meterTrigger = {
  trigger: "meter" as const,
  meter_id: METER,
  meter_interval: "250",
  meter_due: "12 500",
  meter_lead: "25",
};

describe("the trigger (contracts §54)", () => {
  it("reads a schedule and writes the meter fields of a create", () => {
    expect(triggerFromSchedule({ mode: "fixed" })).toEqual(emptyTrigger());
    expect(
      triggerFromSchedule({
        mode: "meter",
        meter_id: METER,
        meter_interval: 250,
        meter_due: 12_500.5,
        meter_lead: 0,
      }),
    ).toEqual({
      trigger: "meter",
      meter_id: METER,
      meter_interval: "250",
      meter_due: "12500.5",
      meter_lead: "0",
    });
    expect(triggerCreateFields(emptyTrigger())).toEqual({});
    expect(triggerCreateFields(meterTrigger)).toEqual({
      mode: "meter",
      meter_id: METER,
      meter_interval: 250,
      meter_due: 12_500,
      meter_lead: 25,
    });
    // an empty "First due at" leaves it to the server (the total + the interval)
    expect(triggerCreateFields({ ...meterTrigger, meter_due: "", meter_lead: "" })).toEqual({
      mode: "meter",
      meter_id: METER,
      meter_interval: 250,
      meter_lead: 0,
    });
    expect(parseAmount("1 204,5")).toBe(1204.5);
    expect(parseAmount("x")).toBeNull();
  });

  it("an edit sends what changed; a switch writes the mode, back to the calendar clears the meter fields", () => {
    expect(triggerPatch(emptyTrigger(), emptyTrigger(), "fixed")).toEqual({});
    expect(triggerPatch(meterTrigger, { ...meterTrigger, meter_due: "12600" }, "fixed")).toEqual({
      meter_due: 12_600,
    });
    expect(triggerPatch(meterTrigger, { ...meterTrigger, meter_lead: "" }, "fixed")).toEqual({
      meter_lead: 0,
    });
    expect(triggerPatch(meterTrigger, { ...meterTrigger, meter_due: "12500" }, "fixed")).toEqual(
      {},
    );
    expect(triggerPatch(meterTrigger, emptyTrigger(), "floating")).toEqual({
      mode: "floating",
      meter_id: null,
      meter_interval: null,
      meter_due: null,
      meter_lead: 0,
    });
    expect(triggerPatch(emptyTrigger(), { ...meterTrigger, meter_due: "" }, "fixed")).toEqual({
      mode: "meter",
      meter_id: METER,
      meter_interval: 250,
      meter_due: null,
      meter_lead: 25,
    });
  });

  it("checks: an asset and a meter, an interval above zero, numbers where typed", () => {
    expect(checkTrigger(emptyTrigger(), "")).toEqual({});
    // either order (phone test 0.13.0, finding 8a): the meter is what is missing, its pick sets
    // the asset; a meter without an asset is only left over from an edit
    expect(checkTrigger({ ...meterTrigger, meter_id: "" }, "")).toEqual({
      meter_id: "meter_required",
    });
    expect(checkTrigger({ ...meterTrigger, meter_id: "" }, "A")).toEqual({
      meter_id: "meter_required",
    });
    expect(checkTrigger(meterTrigger, "")).toEqual({ meter_id: "asset_needed" });
    expect(
      checkTrigger({ ...meterTrigger, meter_interval: "0", meter_due: "x", meter_lead: "-1" }, "A"),
    ).toEqual({
      meter_interval: "meter_interval_invalid",
      meter_due: "meter_due_invalid",
      meter_lead: "meter_lead_invalid",
    });
    expect(checkTrigger({ ...meterTrigger, meter_due: "", meter_lead: "" }, "A")).toEqual({});
  });

  it("only the asset's counters can drive a schedule", () => {
    const m = (id: string, asset: string, kind: "counter" | "gauge"): MeterRow => ({
      id,
      site_id: "S",
      asset_id: asset,
      name: id,
      unit: "h",
      kind,
      note: null,
    });
    const meters = [m("a", "A", "counter"), m("b", "A", "gauge"), m("c", "B", "counter")];
    expect(counterMetersOf(meters, "A").map((x) => x.id)).toEqual(["a"]);
  });

  it("finding 8a: with no asset every schedulable asset's counters, by asset; an asset change drops a meter of another asset", () => {
    const m = (id: string, asset: string, name: string, kind = "counter" as const): MeterRow => ({
      id,
      site_id: "S",
      asset_id: asset,
      name,
      unit: "h",
      kind,
      note: null,
    });
    const meters = [
      m("m1", "B", "Run hours"),
      m("m2", "A", "Cycles"),
      m("m3", "A", "Run hours"),
      { ...m("m4", "A", "Oil temperature"), kind: "gauge" as const },
      m("m5", "C", "Run hours"), // an asset outside the manager's pick
      m("m6", "D", "Strokes"),
    ];
    const assets = new Map([
      ["A", "A-0001 · Filler"],
      ["B", "A-0002 · Capper"],
      ["D", "A-0003 · Press"],
    ]);
    expect(meterChoices(meters, assets).map((c) => [c.asset, c.meter.name])).toEqual([
      ["A-0001 · Filler", "Cycles"],
      ["A-0001 · Filler", "Run hours"],
      ["A-0002 · Capper", "Run hours"],
      ["A-0003 · Press", "Strokes"],
    ]);
    // nothing chosen: an asset's only counter comes by itself, several wait for a pick
    expect(meterForAsset(meters, "", "B")).toEqual({ meter_id: "m1", dropped: null });
    expect(meterForAsset(meters, "", "A")).toBeNull();
    expect(meterForAsset(meters, "", "")).toBeNull();
    // a meter of this asset stays
    expect(meterForAsset(meters, "m2", "A")).toBeNull();
    // another asset: dropped, and that asset's only counter takes its place
    expect(meterForAsset(meters, "m2", "D")).toMatchObject({
      meter_id: "m6",
      dropped: { id: "m2" },
    });
    expect(meterForAsset(meters, "m1", "A")).toMatchObject({ meter_id: "", dropped: { id: "m1" } });
    // no asset any more: dropped
    expect(meterForAsset(meters, "m1", "")).toMatchObject({ meter_id: "", dropped: { id: "m1" } });
    // a meter this device does not have (just created, or gone): left alone
    expect(meterForAsset(meters, "new", "A")).toBeNull();
  });
});

describe("a meter schedule's due value (contracts §54)", () => {
  const fields = {
    mode: "meter",
    meter_id: METER,
    meter_interval: 100,
    meter_due: 300,
    meter_lead: 10,
  };
  const readings = [
    { id: "a", value: 100, read_at: T0 },
    { id: "b", value: 150, read_at: T0 + 5 * DAY },
    { id: "c", value: 200, read_at: T0 + 10 * DAY },
  ];

  it("the due value, the total, the forecast of each of the next five", () => {
    const due = meterDueOf(fields, readings);
    expect(due).toMatchObject({ due: 300, total: 200, reached: false, interval: 100, lead: 10 });
    expect(due?.forecast).toBe(T0 + 20 * DAY);
    expect(due?.upcoming.map((u) => [u.value, u.forecast])).toEqual([
      [300, T0 + 20 * DAY],
      [400, T0 + 30 * DAY],
      [500, T0 + 40 * DAY],
      [600, T0 + 50 * DAY],
      [700, T0 + 60 * DAY],
    ]);
  });

  it("reached; no rate yet; no due value before the first reading; a calendar schedule has none", () => {
    expect(meterDueOf({ ...fields, meter_due: 150 }, readings)).toMatchObject({
      reached: true,
      forecast: null,
    });
    expect(meterDueOf(fields, readings.slice(0, 1))).toMatchObject({ due: 300, forecast: null });
    expect(meterDueOf({ ...fields, meter_due: null }, [])).toMatchObject({
      due: null,
      upcoming: [],
    });
    expect(meterDueOf({ ...fields, meter_due: null }, readings)?.due).toBe(300);
    expect(meterDueOf({ mode: "fixed" }, readings)).toBeNull();
  });

  it("the schedules that follow a meter, deleted ones left out", () => {
    const s = (id: string, extra: Record<string, unknown>) => ({
      id,
      fields: { ...fields, ...extra },
    });
    const list = [
      s("a", {}),
      s("b", { deleted_at: 1 }),
      s("c", { meter_id: "other" }),
      s("d", { mode: "fixed" }),
    ];
    expect(schedulesOfMeter(list, METER).map((x) => x.id)).toEqual(["a"]);
  });

  it("the meter page's next due: the lowest of the active schedules, with its forecast", () => {
    const s = (id: string, extra: Record<string, unknown>) => ({
      entity_id: id,
      fields: { ...fields, ...extra },
    });
    const list = [
      s("later", { meter_due: 500 }),
      s("paused", { meter_due: 250, active: false }),
      s("next", {}),
      s("other", { meter_id: "other", meter_due: 210 }),
    ];
    const next = nearestMeterDue(list, METER, readings);
    expect(next?.schedule.entity_id).toBe("next");
    expect(next).toMatchObject({ due: 300, forecast: T0 + 20 * DAY, reached: false });
    expect(nearestMeterDue([s("paused", { active: false })], METER, readings)).toBeNull();
    expect(nearestMeterDue([], METER, readings)).toBeNull();
  });
});
