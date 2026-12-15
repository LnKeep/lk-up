// Contracts §135.8: the period before a report's, the headline numbers and the change in words.
import { describe, expect, it } from "vitest";
import { changeText, reportKpis } from "../src/report-data/chart.ts";
import { previousReportPeriod, reportRange, runReport } from "../src/reports.ts";

// Wednesday 15 April 2026, noon in Los Angeles
const NOW = Date.UTC(2026, 3, 15, 19);
const LA = "America/Los_Angeles";

describe("the period before (contracts §135.8)", () => {
  it("the week, month, quarter and year before, on the site's calendar", () => {
    expect(previousReportPeriod({ kind: "week" }, NOW, LA)).toEqual({
      kind: "custom",
      from: "2026-04-06",
      to: "2026-04-12",
    });
    expect(previousReportPeriod({ kind: "month" }, NOW, LA)).toEqual({
      kind: "custom",
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(previousReportPeriod({ kind: "quarter" }, NOW, LA)).toEqual({
      kind: "custom",
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(previousReportPeriod({ kind: "year" }, NOW, LA)).toEqual({
      kind: "custom",
      from: "2025-01-01",
      to: "2025-12-31",
    });
  });

  it("the N days before the last N days; as many days before a custom period; nothing for all time", () => {
    expect(previousReportPeriod({ kind: "last7" }, NOW, LA)).toEqual({
      kind: "custom",
      from: "2026-04-02",
      to: "2026-04-08",
    });
    expect(
      previousReportPeriod({ kind: "custom", from: "2026-03-01", to: "2026-03-10" }, NOW, LA),
    ).toEqual({ kind: "custom", from: "2026-02-19", to: "2026-02-28" });
    expect(previousReportPeriod({ kind: "all" }, NOW, LA)).toBeNull();
    expect(
      previousReportPeriod({ kind: "custom", from: "2026-03-10", to: "2026-03-01" }, NOW, LA),
    ).toBeNull();
    // the period before ends where this one starts, on the calendar's own midnight (DST included)
    const month = reportRange({ kind: "month" }, NOW, LA);
    const before = reportRange(
      previousReportPeriod({ kind: "month" }, NOW, LA) ?? { kind: "all" },
      NOW,
      LA,
    );
    expect(before?.to).toBe(month?.from);
  });
});

describe("the headline numbers (contracts §135.8)", () => {
  const fact = (minutes: number | null) => ({
    site_id: "S1",
    at: Date.UTC(2026, 3, 1),
    dims: {},
    values: { minutes },
  });
  const sum = { op: "sum" as const, field: "minutes" as const };

  it("hours for minutes, the change and its percentage, the records of both periods", () => {
    const now = runReport([fact(90), fact(30)], [], sum, () => "UTC");
    const before = runReport([fact(60)], [], sum, () => "UTC");
    const k = reportKpis(now, before);
    expect(k).toEqual({
      value: 2,
      previous: 1,
      delta: 1,
      percent: 100,
      records: 2,
      previousRecords: 1,
    });
    expect(changeText(k, String)).toBe("+1 (+100%)");
    expect(changeText(reportKpis(before, now), String)).toBe("-1 (-50%)");
  });

  it("no period before, a period before of 0, no change", () => {
    const now = runReport([fact(60)], [], sum, () => "UTC");
    const empty = runReport([], [], sum, () => "UTC");
    expect(reportKpis(now, null)).toMatchObject({
      previous: null,
      delta: null,
      percent: null,
      previousRecords: null,
    });
    expect(changeText(reportKpis(now, null), String)).toBeNull();
    const fromZero = reportKpis(now, empty);
    expect(fromZero).toMatchObject({ previous: 0, delta: 1, percent: null });
    expect(changeText(fromZero, String)).toBe("+1");
    expect(changeText(reportKpis(now, now), String)).toBe("0");
  });
});
