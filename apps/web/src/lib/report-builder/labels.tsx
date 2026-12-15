// The report builder's words (contracts §91.1): datasets, groups, measures, periods and charts in
// the reader's language. One hook so the builder, the dashboard and the saved list read alike.

import { useLingui } from "@lingui/react/macro";
import type {
  ReportChart,
  ReportDataset,
  ReportField,
  ReportGroup,
  ReportMetric,
  ReportPeriodKind,
  ReportWoDate,
} from "@lkup/schema";
import { useMemo } from "react";

export interface ReportWords {
  dataset: Record<ReportDataset, string>;
  /** What one fact of the dataset is, counted: «Work orders», «Stops». */
  counted: Record<ReportDataset, string>;
  group(dataset: ReportDataset, group: ReportGroup): string;
  field(dataset: ReportDataset, field: ReportField): string;
  metric(dataset: ReportDataset, metric: ReportMetric): string;
  period: Record<ReportPeriodKind, string>;
  chart: Record<ReportChart, string>;
  woDate: Record<ReportWoDate, string>;
  /** Which moment the period reads, as a sentence. */
  dateNote(dataset: ReportDataset, date: ReportWoDate | undefined): string;
}

export function useReportWords(): ReportWords {
  const { t } = useLingui();
  return useMemo(() => {
    const dataset: Record<ReportDataset, string> = {
      work_orders: t`Work orders`,
      pm: t`PM schedules`,
      downtime: t`Downtime`,
      movements: t`Parts movements`,
      labour: t`Labour`,
      requests: t`Requests`,
      assets: t`Assets`,
    };
    const counted: Record<ReportDataset, string> = {
      work_orders: t`Work orders`,
      pm: t`PM schedules`,
      downtime: t`Stops`,
      movements: t`Movements`,
      labour: t`Time entries`,
      requests: t`Requests`,
      assets: t`Assets`,
    };
    const group = (ds: ReportDataset, g: ReportGroup): string => {
      switch (g) {
        case "site":
          return t`Site`;
        case "asset":
          return ds === "movements" || ds === "labour" ? t`Work order's asset` : t`Asset`;
        case "category":
          return ds === "downtime"
            ? t`Asset category`
            : ds === "movements"
              ? t`Part category`
              : t`Category`;
        case "type":
          return ds === "assets" ? t`Kind` : t`Type`;
        case "priority":
          return t`Priority`;
        case "status":
          return t`Status`;
        case "reason":
          return t`Reason`;
        case "person":
          return ds === "work_orders" || ds === "pm"
            ? t`Assignee`
            : ds === "requests"
              ? t`Reporter`
              : ds === "downtime"
                ? t`Reported by`
                : ds === "movements"
                  ? t`Recorded by`
                  : t`Person`;
        case "team":
          return t`Team`;
        case "month":
          return t`Month`;
        case "week":
          return t`Week`;
        default:
          return t`Day`;
      }
    };
    const field = (ds: ReportDataset, f: ReportField): string => {
      switch (f) {
        case "minutes":
          return ds === "pm" ? t`Estimate (h)` : t`Labour (h)`;
        case "cost":
          return ds === "labour" ? t`Labour cost` : ds === "movements" ? t`Cost` : t`Total cost`;
        case "downtime_hours":
          return t`Downtime (h)`;
        default:
          return t`Quantity`;
      }
    };
    const metric = (ds: ReportDataset, m: ReportMetric): string => {
      if (m.op === "count") return counted[ds];
      const label = field(ds, m.field);
      return m.op === "sum" ? label : t`Average ${label}`;
    };
    return {
      dataset,
      counted,
      group,
      field,
      metric,
      period: {
        week: t`This week`,
        month: t`This month`,
        quarter: t`This quarter`,
        year: t`This year`,
        last7: t`Last 7 days`,
        last30: t`Last 30 days`,
        last90: t`Last 90 days`,
        last365: t`Last 12 months`,
        all: t`All time`,
        custom: t`Custom range`,
      },
      chart: { table: t`Table`, bar: t`Bar chart`, line: t`Line chart` },
      woDate: { created: t`Reported`, done: t`Done`, closed: t`Closed` },
      dateNote: (ds, date) => {
        switch (ds) {
          case "work_orders":
            return date === "done"
              ? t`Work orders done in the period.`
              : date === "closed"
                ? t`Work orders closed in the period.`
                : t`Work orders reported in the period.`;
          case "pm":
            return t`PM schedules whose next due date falls in the period.`;
          case "downtime":
            return t`Stops that overlap the period; the hours inside it.`;
          case "movements":
            return t`Movements in the period; the quantity counts units moved either way.`;
          case "labour":
            return t`Time entries worked in the period.`;
          case "requests":
            return t`Requests reported in the period.`;
          default:
            return t`Assets added in the period.`;
        }
      },
    };
  }, [t]);
}
