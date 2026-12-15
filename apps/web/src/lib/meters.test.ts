// Meters and readings (contracts §38): rows from states, the latest reading, the sparkline over the
// last 30, the counter-never-goes-down check the screen warns with, patches and payloads. The
// chart with time to scale (§54) is `meter-chart.test.ts`.

import type { AppendRow, EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  checkMeterForm,
  checkNewCounter,
  latestReading,
  latestReadings,
  meterCreatePayload,
  meterPatchFor,
  metersOf,
  newCounterWrites,
  readingPayload,
  readingsOf,
  sparkline,
  toMeter,
  wouldDecrease,
} from "./meters.ts";

const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const ASSET = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const METER = "01JCCCCCCCCCCCCCCCCCCCCCCC";

function meterState(extra: Record<string, unknown> = {}): EditableState {
  return {
    cls: "editable",
    entity: "meter",
    entity_id: METER,
    fields: {
      site_id: SITE,
      asset_id: ASSET,
      name: "Run hours",
      unit: "h",
      kind: "counter",
      ...extra,
    },
    _clocks: {},
  };
}

function reading(
  id: string,
  value: number,
  readAt: number,
  extra: Record<string, unknown> = {},
  retractedBy: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity: "meter_reading",
    entity_id: id,
    op_id: id,
    hlc: id,
    actor_id: "p",
    fields: {
      site_id: SITE,
      meter_id: METER,
      value,
      read_at: readAt,
      by: "p",
      at: readAt,
      ...extra,
    },
    retracted_by: retractedBy,
  };
}

describe("meters from the replica", () => {
  it("reads a meter, skips deleted ones, lists an asset's by name", () => {
    expect(toMeter(meterState())).toEqual({
      id: METER,
      site_id: SITE,
      asset_id: ASSET,
      name: "Run hours",
      unit: "h",
      kind: "counter",
      note: null,
    });
    expect(toMeter(meterState({ deleted_at: 1 }))).toBeNull();
    expect(toMeter(meterState({ kind: "odometer" }))?.kind).toBe("counter");
    const other = { ...meterState({ name: "Cycles" }), entity_id: "01JDDDDDDDDDDDDDDDDDDDDDDD" };
    expect(metersOf([meterState(), other], ASSET).map((m) => m.name)).toEqual([
      "Cycles",
      "Run hours",
    ]);
    expect(metersOf([meterState()], "elsewhere")).toEqual([]);
  });

  it("readings newest first with retracted ones marked; the latest live one wins", () => {
    const rows = [
      reading("r1", 100, 1000),
      reading("r2", 110, 2000, {}, "r3"),
      reading("r3", 112, 2000, { retracts: "r2" }),
      reading("r4", 0, 3000, { reset: true, note: "Overhaul" }),
      { ...reading("x", 5, 9000), fields: { ...reading("x", 5, 9000).fields, meter_id: "other" } },
    ];
    const list = readingsOf(rows, METER);
    expect(list.map((r) => [r.id, r.value, r.retracted, r.reset])).toEqual([
      ["r4", 0, false, true],
      ["r3", 112, false, false],
      ["r2", 110, true, false],
      ["r1", 100, false, false],
    ]);
    expect(latestReading(list)?.id).toBe("r4");
    expect(latestReadings(rows).get(METER)?.id).toBe("r4");
    expect(latestReading([])).toBeUndefined();
  });

  it("the sparkline scales the last 30 live readings, oldest to newest; a flat line sits mid-height", () => {
    const rows = Array.from({ length: 40 }, (_, i) => reading(`r${i}`, 100 + i, 1000 + i));
    const list = readingsOf(rows, METER);
    const spark = sparkline(list, 100, 20);
    expect(spark.count).toBe(30);
    expect(spark.min).toBe(110);
    expect(spark.max).toBe(139);
    const points = spark.points.split(" ").map((p) => p.split(",").map(Number));
    expect(points).toHaveLength(30);
    expect(points[0]).toEqual([1, 19]);
    expect(points[29]).toEqual([99, 1]);
    expect(
      sparkline(readingsOf([reading("a", 5, 1), reading("b", 5, 2)], METER), 100, 20).points,
    ).toBe("1,10 99,10");
    expect(sparkline(readingsOf([reading("a", 5, 1)], METER), 100, 20).points).toBe("");
    // retracted readings are not drawn
    expect(
      sparkline(readingsOf([reading("a", 5, 1, {}, "b"), reading("b", 5, 1)], METER), 100, 20)
        .count,
    ).toBe(1);
  });

  it("warns about a counter going down unless it resets; gauges never", () => {
    const meter = toMeter(meterState());
    if (!meter) throw new Error("meter");
    const list = readingsOf([reading("r1", 100, 1000), reading("r2", 120, 3000)], METER);
    expect(wouldDecrease(meter, list, 130, 4000, false)).toBe(false);
    expect(wouldDecrease(meter, list, 110, 4000, false)).toBe(true);
    expect(wouldDecrease(meter, list, 0, 4000, true)).toBe(false);
    // a backdated reading between its neighbours
    expect(wouldDecrease(meter, list, 110, 2000, false)).toBe(false);
    expect(wouldDecrease(meter, list, 125, 2000, false)).toBe(true);
    const gauge = { ...meter, kind: "gauge" as const };
    expect(wouldDecrease(gauge, list, 10, 4000, false)).toBe(false);
  });

  it("form checks, the create payload and a patch of what changed", () => {
    expect(checkMeterForm({ name: "", unit: "h", kind: "counter", note: "" })).toBe(
      "name_required",
    );
    expect(checkMeterForm({ name: "Hours", unit: " ", kind: "counter", note: "" })).toBe(
      "unit_required",
    );
    expect(checkMeterForm({ name: "Hours", unit: "u".repeat(21), kind: "counter", note: "" })).toBe(
      "unit_too_long",
    );
    expect(
      meterCreatePayload({ name: " Hours ", unit: "h", kind: "gauge", note: " " }, SITE, ASSET),
    ).toEqual({ site_id: SITE, asset_id: ASSET, name: "Hours", unit: "h", kind: "gauge" });
    const before = { name: "Hours", unit: "h", kind: "counter" as const, note: "Old" };
    expect(meterPatchFor(before, { ...before, note: "" })).toEqual({ note: null });
    expect(meterPatchFor(before, { ...before, unit: "km", kind: "gauge" })).toEqual({
      unit: "km",
      kind: "gauge",
    });
    expect(meterPatchFor(before, before)).toEqual({});
    const meter = toMeter(meterState());
    if (!meter) throw new Error("meter");
    expect(
      readingPayload(
        { value: "1 204,5", read_at: "", note: " Morning ", reset: true },
        meter,
        5000,
      ),
    ).toEqual({
      site_id: SITE,
      meter_id: METER,
      value: 1204.5,
      read_at: 5000,
      reset: true,
      note: "Morning",
    });
    expect(
      readingPayload(
        { value: "7", read_at: "", note: "", reset: true },
        { ...meter, kind: "gauge" },
        1,
      ),
    ).toEqual({ site_id: SITE, meter_id: METER, value: 7, read_at: 1 });
  });

  it("New meter… in the PM form: a counter on the asset and its first reading, one batch (finding 8c)", () => {
    const values = { name: " Run hours ", unit: " h ", reading: "1 204,5" };
    expect(checkNewCounter(values, "")).toBe("asset_required");
    expect(checkNewCounter({ ...values, name: "" }, ASSET)).toBe("name_required");
    expect(checkNewCounter({ ...values, unit: "" }, ASSET)).toBe("unit_required");
    expect(checkNewCounter({ ...values, reading: "x" }, ASSET)).toBe("reading_invalid");
    expect(checkNewCounter({ ...values, reading: "" }, ASSET)).toBeNull();
    expect(newCounterWrites(values, SITE, ASSET, METER, 1000)).toEqual([
      {
        entity: "meter",
        entity_id: METER,
        kind: "create",
        payload: { site_id: SITE, asset_id: ASSET, name: "Run hours", unit: "h", kind: "counter" },
      },
      {
        entity: "meter_reading",
        kind: "append",
        payload: { site_id: SITE, meter_id: METER, value: 1204.5, read_at: 1000 },
      },
    ]);
    // no reading typed: the meter alone
    expect(newCounterWrites({ ...values, reading: "" }, SITE, ASSET, METER, 1000)).toHaveLength(1);
  });
});
