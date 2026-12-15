// Contracts §91.1, §91.2: a report's result as shown — the CSV's cells (hours, money to the cent,
// time keys as themselves), the table with its total, the PDF / Excel body, the file names and
// the chart's model. Properties: a chart draws what the table holds — per category the series add
// up to the rows of that category (a count or a sum), the «Other» series is the rest, a time axis
// runs without a gap from its first key to its last.

import {
  isTimeGroup,
  REPORT_FIELDS,
  REPORT_GROUPS,
  type ReportFact,
  type ReportGroup,
  type ReportMetric,
  runReport,
  timeKeysBetween,
} from "@lkup/schema";
import { printChart } from "@lkup/schema/report-data";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { builderFileName, nameSlug } from "../../components/report-builder/ReportResultView.tsx";
import {
  CHART_CATEGORIES_MAX,
  CHART_SERIES_MAX,
  chartModel,
  displayNumber,
  OTHER_SERIES,
  reportTable,
  reportTableBody,
  valueCell,
} from "./present.ts";

const zoneOf = () => "UTC";

const arbKey = fc.option(fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h"), { nil: null });
const arbFact: fc.Arbitrary<ReportFact> = fc.record({
  site_id: fc.constant("S1"),
  at: fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 5, 30) }),
  dims: fc.record({ asset: arbKey, person: arbKey, status: arbKey }),
  values: fc.record({
    minutes: fc.option(fc.integer({ min: 0, max: 600 }), { nil: null }),
    cost: fc.option(fc.integer({ min: -100, max: 900 }), { nil: null }),
  }),
});
const arbMetric: fc.Arbitrary<ReportMetric> = fc.oneof(
  fc.constant<ReportMetric>({ op: "count" }),
  fc.record({
    op: fc.constantFrom("sum" as const),
    field: fc.constantFrom("minutes" as const, "cost" as const),
  }),
);
const arbGroup: fc.Arbitrary<ReportGroup[]> = fc
  .uniqueArray(fc.constantFrom<ReportGroup>("asset", "person", "status", "month", "week"), {
    minLength: 1,
    maxLength: 2,
  })
  .filter((g) => g.filter(isTimeGroup).length <= 1);

const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

describe("the CSV's cells and the table (contracts §59.3, §67.2, §91.1)", () => {
  it("fixtures: counts, hours, money and quantities", () => {
    expect(valueCell({ op: "count" }, 12)).toBe("12");
    expect(valueCell({ op: "sum", field: "minutes" }, 90)).toBe("1.5");
    expect(valueCell({ op: "avg", field: "minutes" }, 50)).toBe("0.83");
    expect(valueCell({ op: "sum", field: "cost" }, 2.5)).toBe("2.50");
    expect(valueCell({ op: "sum", field: "downtime_hours" }, 2.25)).toBe("2.25");
    expect(valueCell({ op: "sum", field: "quantity" }, 1.125)).toBe("1.125");
    expect(valueCell({ op: "sum", field: "quantity" }, 3)).toBe("3");
    expect(valueCell({ op: "avg", field: "cost" }, null)).toBe("");
    expect(displayNumber({ op: "sum", field: "minutes" }, 120)).toBe(2);
    expect(displayNumber({ op: "count" }, 120)).toBe(120);
  });

  it("a row per group and the total; the CSV keeps a time key and plain numbers", () => {
    const facts: ReportFact[] = [
      { site_id: "S1", at: Date.UTC(2026, 8, 3), dims: { asset: "A" }, values: { minutes: 90 } },
      { site_id: "S1", at: Date.UTC(2026, 9, 3), dims: { asset: "A" }, values: { minutes: 30 } },
      { site_id: "S1", at: Date.UTC(2026, 9, 9), dims: { asset: "B" }, values: { minutes: 60 } },
    ];
    const result = runReport(facts, ["month", "asset"], { op: "sum", field: "minutes" }, zoneOf);
    const table = reportTable(result, {
      groupLabel: (g) => (g === "month" ? "Month" : "Asset"),
      metricLabel: "Labour (h)",
      total: "Total",
      keyText: (g, k) => (g === "month" ? `M ${k}` : `Asset ${k}`),
      keyCell: (g, k) => (g === "month" ? (k ?? "") : `Asset ${k}`),
      valueText: (v) => `${(v ?? 0) / 60} h`,
    });
    expect(table.columns).toEqual(["Month", "Asset", "Labour (h)"]);
    expect(table.rows).toEqual([
      ["M 2026-09", "Asset A", "1.5 h"],
      ["M 2026-10", "Asset B", "1 h"],
      ["M 2026-10", "Asset A", "0.5 h"],
      ["Total", "", "3 h"],
    ]);
    expect(table.csv?.rows).toEqual([
      ["2026-09", "Asset A", "1.5"],
      ["2026-10", "Asset B", "1"],
      ["2026-10", "Asset A", "0.5"],
      ["Total", "", "3"],
    ]);
    const pdf = reportTableBody("pdf", table, "Labour", "This month", result.metric);
    expect(pdf.columns.map((c) => c.label)).toEqual(["Month", "Asset", "Labour (h)"]);
    expect(pdf.columns[2]).toMatchObject({ align: "end", numeric: true });
    expect(pdf.rows[0]).toEqual(["M 2026-09", "Asset A", "1.5 h"]);
    const xlsx = reportTableBody("xlsx", table, "Labour", "This month", result.metric);
    expect(xlsx.rows[0]).toEqual(["2026-09", "Asset A", "1.5"]);
    expect(xlsx.list).toBe("report");
    const money = reportTableBody("xlsx", table, "x", "", { op: "sum", field: "cost" });
    expect(money.columns[2]?.format).toBe("money");
  });

  it("file names: the report's words, the period's days", () => {
    expect(nameSlug("Breakdowns by machine — Q3!")).toBe("breakdowns-by-machine-q3");
    expect(nameSlug("Pérdidas por máquina")).toBe("perdidas-por-maquina");
    expect(nameSlug("   ")).toBe("custom");
    const zone = "America/Los_Angeles";
    const range = { from: Date.UTC(2026, 8, 1, 7), to: Date.UTC(2026, 9, 1, 7) };
    expect(builderFileName("Open work", range, zone, 0, "csv")).toBe(
      "lkup-report-open-work-2026-09-01-2026-09-30.csv",
    );
    expect(builderFileName("Open work", null, zone, Date.UTC(2026, 8, 27, 17), "pdf")).toBe(
      "lkup-report-open-work-all-time-2026-09-27.pdf",
    );
  });
});

describe("the chart (contracts §91.1)", () => {
  it("per category the series add up to the table's rows of it; the rest is «Other»", () => {
    fc.assert(
      fc.property(
        fc.array(arbFact, { maxLength: 80 }),
        arbGroup,
        arbMetric,
        (facts, group, metric) => {
          const result = runReport(facts, group, metric, zoneOf);
          const model = chartModel(result);
          expect(model).not.toBeNull();
          if (!model) return;
          const axisIndex = group.findIndex(isTimeGroup) >= 0 ? group.findIndex(isTimeGroup) : 0;
          expect(model.axis).toBe(group[axisIndex]);
          expect(model.series.length).toBeLessThanOrEqual(CHART_SERIES_MAX + 1);
          expect(model.categories.length).toBeLessThanOrEqual(CHART_CATEGORIES_MAX);
          model.categories.forEach((category, i) => {
            const rows = result.rows.filter((r) => (r.keys[axisIndex] ?? null) === category);
            const expected = rows.reduce((s, r) => s + displayNumber(metric, r.value ?? 0), 0);
            const drawn = model.series.reduce((s, ser) => s + (ser.values[i] ?? 0), 0);
            expect(close(drawn, expected)).toBe(true);
          });
          // «Other» only when there were more series than drawn, and never a key of its own
          const other = model.series.find((s) => s.key === OTHER_SERIES);
          if (model.seriesGroup === null) expect(model.series).toHaveLength(1);
          else if (other) expect(model.series).toHaveLength(CHART_SERIES_MAX + 1);
          // a time axis without gaps
          if (isTimeGroup(model.axis) && model.categories.length > 1) {
            const keys = model.categories as string[];
            const full = timeKeysBetween(
              model.axis,
              keys[0] as string,
              keys[keys.length - 1] as string,
            );
            expect(keys).toEqual(full.slice(0, keys.length));
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("an average: per series the value of its rows; the extents hold every value", () => {
    const facts: ReportFact[] = [
      { site_id: "S1", at: Date.UTC(2026, 0, 5), dims: { asset: "a" }, values: { minutes: 60 } },
      { site_id: "S1", at: Date.UTC(2026, 0, 6), dims: { asset: "a" }, values: { minutes: 120 } },
      { site_id: "S1", at: Date.UTC(2026, 2, 6), dims: { asset: "b" }, values: { minutes: 30 } },
    ];
    const result = runReport(facts, ["month", "asset"], { op: "avg", field: "minutes" }, zoneOf);
    const model = chartModel(result);
    expect(model?.categories).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(model?.stacked).toBe(false);
    expect(model?.series).toEqual([
      { key: "a", values: [1.5, null, null] },
      { key: "b", values: [null, null, 0.5] },
    ]);
    expect(model?.eachExtent).toEqual([0, 1.5]);
    expect(chartModel(runReport(facts, [], { op: "count" }, zoneOf))).toBeNull();
  });

  it("every group and field still makes a chart model", () => {
    for (const g of REPORT_GROUPS) {
      for (const f of REPORT_FIELDS) {
        const r = runReport([], [g], { op: "sum", field: f }, zoneOf);
        expect(chartModel(r)?.categories).toEqual([]);
      }
    }
  });
});

describe("the chart in the PDF (contracts §135.7)", () => {
  it("the PDF's body carries the printed chart of the same model; the Excel file never", () => {
    const facts: ReportFact[] = [
      {
        site_id: "S1",
        at: Date.UTC(2026, 0, 5),
        dims: { asset: "a", person: null, status: null },
        values: { minutes: 60, cost: null },
      },
      {
        site_id: "S1",
        at: Date.UTC(2026, 1, 5),
        dims: { asset: "b", person: null, status: null },
        values: { minutes: 30, cost: null },
      },
    ];
    const metric: ReportMetric = { op: "sum", field: "minutes" };
    const result = runReport(facts, ["month"], metric, zoneOf);
    const model = chartModel(result);
    if (!model) throw new Error("no model");
    const chart = printChart(model, "bar", {
      category: (k) => String(k),
      series: () => "Labour (h)",
      valueLabel: "Labour (h)",
    });
    expect(chart.categories).toEqual(["2026-01", "2026-02"]);
    expect(chart.series).toEqual([{ label: "Labour (h)", values: [1, 0.5] }]);
    const table = reportTable(result, {
      groupLabel: () => "Month",
      metricLabel: "Labour (h)",
      total: "Total",
      keyText: (_g, k) => String(k),
      keyCell: (_g, k) => String(k),
      valueText: (v) => String(v),
    });
    expect(reportTableBody("pdf", table, "Labour", "", metric, chart).chart).toEqual(chart);
    expect(reportTableBody("xlsx", table, "Labour", "", metric, chart).chart).toBeUndefined();
    expect(reportTableBody("pdf", table, "Labour", "", metric, null).chart).toBeUndefined();
  });
});
