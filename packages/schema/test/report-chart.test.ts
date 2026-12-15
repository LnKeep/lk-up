// Contracts §135.7: the printed chart — the model in words, the extent a stacked or side-by-side
// chart needs, round ticks for the value axis.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ChartModel,
  chartTicks,
  OTHER_SERIES,
  printChart,
  printChartExtent,
} from "../src/report-data/chart.ts";

const model: ChartModel = {
  axis: "type",
  categories: ["corrective", "preventive", null],
  seriesGroup: "site",
  series: [
    { key: "a", values: [2, 1, null] },
    { key: OTHER_SERIES, values: [1, -1, 3] },
  ],
  hidden: 4,
  stacked: true,
  stackExtent: [-1, 3],
  eachExtent: [-1, 3],
};

describe("the printed chart (contracts §135.7)", () => {
  it("words the categories and series, keeps nulls, cuts long labels, stacks only bars", () => {
    const words = {
      category: (k: string | null) => (k === null ? "None" : k.toUpperCase()),
      series: (k: string | null) => (k === OTHER_SERIES ? "Others" : `Site ${k}`.repeat(20)),
      valueLabel: "Work orders",
    };
    const bar = printChart(model, "bar", words);
    expect(bar.categories).toEqual(["CORRECTIVE", "PREVENTIVE", "None"]);
    expect(bar.series[0]?.values).toEqual([2, 1, null]);
    expect(bar.series[0]?.label.length).toBe(80);
    expect(bar.series[0]?.label.endsWith("…")).toBe(true);
    expect(bar.series[1]?.label).toBe("Others");
    expect(bar.stacked).toBe(true);
    expect(bar.hidden).toBe(4);
    expect(printChart(model, "line", words).stacked).toBe(false);
    expect(printChart({ ...model, stacked: false }, "bar", words).stacked).toBe(false);
  });

  it("the extent: stacked sums positives and negatives apart; side by side takes each value", () => {
    const chart = printChart(model, "bar", {
      category: String,
      series: String,
      valueLabel: "n",
    });
    expect(printChartExtent(chart)).toEqual([-1, 3]);
    expect(printChartExtent({ ...chart, stacked: false })).toEqual([-1, 3]);
    expect(
      printChartExtent({
        ...chart,
        stacked: true,
        series: [
          { label: "a", values: [2, 2, 0] },
          { label: "b", values: [3, 1, 0] },
        ],
      }),
    ).toEqual([0, 5]);
  });

  it("ticks: round steps, 0 among them, the first at or below the low end, the last at or above the high", () => {
    expect(chartTicks(0, 0)).toEqual([0, 1]);
    expect(chartTicks(0, 10)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(chartTicks(0, 3)).toEqual([0, 1, 2, 3]);
    expect(chartTicks(-1, 3)).toEqual([-1, 0, 1, 2, 3]);
    fc.assert(
      fc.property(
        fc.double({ min: -1e6, max: 0, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        (lo, hi) => {
          const ticks = chartTicks(lo, hi);
          expect(ticks.length).toBeGreaterThanOrEqual(2);
          if (hi - lo <= 1e-9) return; // the axis of nothing: [0, 1]
          expect(ticks.length).toBeLessThanOrEqual(12);
          // within a millionth of a step: the floating-point slack of a round axis
          const slack = ((ticks[1] as number) - (ticks[0] as number)) * 1e-6;
          expect(ticks[0]).toBeLessThanOrEqual(lo + slack);
          expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(hi - slack);
          expect(ticks).toContain(0);
          for (let i = 1; i < ticks.length; i++)
            expect(ticks[i] as number).toBeGreaterThan(ticks[i - 1] as number);
        },
      ),
      { numRuns: 2000 },
    );
  });
});
