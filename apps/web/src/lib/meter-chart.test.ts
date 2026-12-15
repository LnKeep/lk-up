// The meter page's chart as geometry (contracts §54; phone test 0.13.0, finding 9): time to scale,
// a counter's total across resets, round y ticks, whole days or months in the site's zone, the
// next due value as a threshold and the forecast segment — to its day, or clipped at the edge.

import type { AppendRow } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { dateTicks, meterChartModel, niceStep, niceTicks } from "./meter-chart.ts";
import { readingsOf } from "./meters.ts";

const DAY = 86_400_000;
const METER = "01JCCCCCCCCCCCCCCCCCCCCCCC";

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
      site_id: "S",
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

const box = { width: 400, height: 200, axisWidth: 40, zone: "UTC" } as const;

describe("the meter chart (contracts §54)", () => {
  it("puts time to scale: a counter draws its total across resets, the last 90 days, round ticks", () => {
    const list = readingsOf(
      [
        reading("r0", 5, 0), // more than 90 days before the latest: not drawn
        reading("r1", 100, 100 * DAY),
        reading("r2", 150, 110 * DAY),
        reading("r3", 10, 190 * DAY, { reset: true }),
        reading("x", 999, 150 * DAY, {}, "y"), // retracted
      ],
      METER,
    );
    const chart = meterChartModel({ readings: list, kind: "counter", ...box });
    expect(chart).toMatchObject({
      count: 3,
      series: "total",
      from: 100 * DAY,
      to: 190 * DAY,
      end: 190 * DAY,
      min: 100,
      max: 160,
      plot: { left: 40, top: 14, right: 386, bottom: 174 },
      threshold: null,
      forecast: null,
    });
    // ten days of ninety across the plot; the reset adds to the total, no cliff, and is marked
    expect(chart.points.map((p) => [p.id, p.x, p.y, p.reset])).toEqual([
      ["r1", 40, 174, false],
      ["r2", 78.4, 40.7, false],
      ["r3", 386, 14, true],
    ]);
    expect(chart.line).toBe("40,174 78.4,40.7 386,14");
    expect(chart.yTicks.map((t) => t.value)).toEqual([100, 120, 140, 160]);
    // ninety days in 346 px: month starts, not 90 day labels
    expect(chart.xFormat).toBe("month");
    expect(chart.xTicks.map((t) => new Date(t.at).toISOString().slice(0, 10))).toEqual([
      "1970-05-01",
      "1970-06-01",
      "1970-07-01",
    ]);

    const gauge = meterChartModel({ readings: list, kind: "gauge", ...box, due: 500 });
    expect(gauge.series).toBe("value");
    expect([gauge.min, gauge.max]).toEqual([10, 150]);
    expect(gauge.threshold).toBeNull(); // a gauge has no total to be due at

    expect(meterChartModel({ readings: [], kind: "counter", ...box })).toMatchObject({
      count: 0,
      line: "",
    });
    const one = meterChartModel({
      readings: readingsOf([reading("a", 5, 1)], METER),
      kind: "counter",
      ...box,
    });
    expect(one).toMatchObject({ count: 1, line: "", points: [{ id: "a", x: 213, y: 94 }] });
  });

  it("draws the next due value as a threshold and the forecast to its day", () => {
    const T = Date.UTC(2026, 8, 9, 10);
    const list = readingsOf(
      [reading("a", 1000, T), reading("b", 1160, T + 10 * DAY), reading("c", 1320, T + 20 * DAY)],
      METER,
    );
    const at = T + 20 * DAY + (250 / 16) * DAY; // 16 h a day: 250 h more in 15.6 days
    const chart = meterChartModel({
      readings: list,
      kind: "counter",
      ...box,
      due: 1570,
      forecast: at,
    });
    expect(chart.end).toBe(at);
    expect(chart.yTicks.map((t) => t.value)).toEqual([1000, 1200, 1400, 1600]);
    expect(chart.threshold).toEqual({ value: 1570, y: 22 });
    expect(chart.forecast).toEqual({ x1: 234.2, y1: 88.7, x2: 386, y2: 22, at, clipped: false });

    // a forecast far ahead: the axis reaches as far ahead as the history goes back, the segment
    // stops at the edge on its way
    const far = T + 20 * DAY + (3680 / 16) * DAY;
    const clipped = meterChartModel({
      readings: list,
      kind: "counter",
      ...box,
      due: 5000,
      forecast: far,
    });
    expect(clipped.end).toBe(T + 40 * DAY);
    expect(clipped.forecast).toMatchObject({ x2: 386, clipped: true, at: far });
    expect(clipped.yTicks.map((t) => t.value)).toEqual([1000, 2000, 3000, 4000, 5000]);
    // 1320 + 3680 × 20 / 230 = 1640 at the edge
    expect(clipped.forecast?.y2).toBe(Math.round((174 - (160 * 640) / 4000) * 10) / 10);

    // reached (no forecast): the threshold alone
    const reached = meterChartModel({ readings: list, kind: "counter", ...box, due: 1300 });
    expect(reached.threshold?.value).toBe(1300);
    expect(reached.forecast).toBeNull();
    expect(reached.end).toBe(T + 20 * DAY);
  });

  it("round steps and ticks; days, fortnights from a Monday in the site's zone, or a time", () => {
    expect([0.3, 1.5, 2.2, 4, 7, 142.5].map(niceStep)).toEqual([0.5, 2, 2.5, 5, 10, 200]);
    expect(niceTicks(5, 5, 4)).toEqual([4, 4.5, 5, 5.5, 6]);
    expect(niceTicks(1000, 1570, 4)).toEqual([1000, 1200, 1400, 1600]);

    // five weeks in 250 px: Mondays two weeks apart, at midnight in Chicago (05:00 UTC)
    const from = Date.UTC(2026, 8, 1, 12);
    const end = Date.UTC(2026, 9, 6, 12);
    expect(dateTicks(from, end, "America/Chicago", 346).ticks).toHaveLength(5); // weekly
    expect(dateTicks(from, end, "America/Chicago", 250)).toEqual({
      ticks: [Date.UTC(2026, 8, 7, 5), Date.UTC(2026, 8, 21, 5), Date.UTC(2026, 9, 5, 5)],
      format: "day",
    });
    // a week in a wide chart: every day
    expect(dateTicks(from, from + 6 * DAY, "UTC", 900).ticks).toHaveLength(6);
    // readings minutes apart: the two ends, with their times
    expect(dateTicks(from, from + 60_000, "UTC", 346)).toEqual({
      ticks: [from, from + 60_000],
      format: "time",
    });
  });
});
