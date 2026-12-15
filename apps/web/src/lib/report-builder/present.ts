// A report's result as people read it (contracts §91.1, §91.2): its numbers in the unit the
// screen shows (labour and estimates in hours, money to the cent), its table as shown and as the
// CSV writes it (§59.3: plain numbers, a time key as `2026-09`), the body of the table PDF / Excel
// file of §70, and the model of its chart — bars or a line over a time group, at most a few
// series, the rest summed as «Other». Pure; the page and the dashboard draw it.

import type { ReportMetric } from "@lkup/schema";
import {
  displayNumber,
  displayText,
  type PrintChart,
  type ReportTable,
  reportTable,
  type TableWords,
  valueCell,
  valueText,
} from "@lkup/schema/report-data";
import type { TableBody, TableKind } from "../list-export.ts";
import { TABLE_CELL_MAX, TABLE_TITLE_MAX } from "../list-export.ts";

export type { TableWords };
// The table and its cells live in @lkup/schema (contracts §91.3: the server writes a scheduled
// report's table with the same code); kept here by name.
// How the screen words a number lives in @lkup/schema too (contracts §91.3); kept here by name.
export { displayNumber, displayText, reportTable, valueCell, valueText };

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The body of the table PDF or the Excel file (contracts §70.2): the PDF takes the shown cells,
 * the Excel file the CSV's, the measure a number column (money formatted as money).
 */
export function reportTableBody(
  kind: TableKind,
  table: ReportTable,
  title: string,
  filters: string,
  metric: ReportMetric,
  chart?: PrintChart | null,
): TableBody {
  const source = kind === "pdf" ? table : (table.csv ?? table);
  const last = source.columns.length - 1;
  const money = metric.op !== "count" && metric.field === "cost";
  return {
    list: "report",
    title: clip(title, TABLE_TITLE_MAX),
    filters: clip(filters, 2000),
    columns: source.columns.map((label, i) =>
      i === last
        ? {
            label: clip(label, TABLE_CELL_MAX),
            align: "end",
            numeric: true,
            ...(money ? { format: "money" as const } : {}),
          }
        : { label: clip(label, TABLE_CELL_MAX) },
    ),
    rows: source.rows.map((row) => row.map((cell) => clip(cell, TABLE_CELL_MAX))),
    // Contracts §135.7: the chart rides with the PDF only.
    ...(kind === "pdf" && chart ? { chart } : {}),
  };
}

// The chart model lives in @lkup/schema (contracts §135.7: the server's PDFs draw the same one);
// kept here by name.
export {
  CHART_CATEGORIES_MAX,
  CHART_SERIES_MAX,
  type ChartModel,
  type ChartSeries,
  chartModel,
  OTHER_SERIES,
} from "@lkup/schema/report-data";
