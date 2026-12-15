import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

// The report builder (plan 6.1 П2; contracts §91, migration `reports`): what a report reads, how
// it groups and what it measures, as constants the engine (`../reports.ts`), the zod payloads and
// the web share.

/** What a report counts (contracts §91.1): one record of the replica per fact. */
export const REPORT_DATASETS = [
  "work_orders",
  "pm",
  "downtime",
  "movements",
  "labour",
  "requests",
  "assets",
] as const;
export type ReportDataset = (typeof REPORT_DATASETS)[number];

/**
 * What a report groups by (contracts §91.1, at most two): the contract's site, asset, category,
 * type, priority, person, team and month / week / day, and two the datasets carry anyway — a work
 * order's or a request's status, a stop's or a movement's reason.
 */
export const REPORT_GROUPS = [
  "site",
  "asset",
  "category",
  "type",
  "priority",
  "status",
  "reason",
  "person",
  "team",
  "month",
  "week",
  "day",
] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

/** The groups that bucket a fact's date on its site's calendar. */
export const REPORT_TIME_GROUPS = [
  "month",
  "week",
  "day",
] as const satisfies readonly ReportGroup[];
export type ReportTimeGroup = (typeof REPORT_TIME_GROUPS)[number];

/** The numbers a report sums or averages (contracts §91.1). */
export const REPORT_FIELDS = ["minutes", "cost", "downtime_hours", "quantity"] as const;
export type ReportField = (typeof REPORT_FIELDS)[number];

export const REPORT_METRIC_OPS = ["count", "sum", "avg"] as const;
export type ReportMetricOp = (typeof REPORT_METRIC_OPS)[number];

/** How a report is shown: a table, bars, or a line over a time group (SVG, tokens only). */
export const REPORT_CHARTS = ["table", "bar", "line"] as const;
export type ReportChart = (typeof REPORT_CHARTS)[number];

/**
 * The period of a report on its site's calendar (the device's when it covers every site): this
 * week, month, quarter or year; the last N days up to today; all time; or two dates.
 */
export const REPORT_PERIODS = [
  "week",
  "month",
  "quarter",
  "year",
  "last7",
  "last30",
  "last90",
  "last365",
  "all",
  "custom",
] as const;
export type ReportPeriodKind = (typeof REPORT_PERIODS)[number];

/** Which date of a work order the period and the time groups read. */
export const REPORT_WO_DATES = ["created", "done", "closed"] as const;
export type ReportWoDate = (typeof REPORT_WO_DATES)[number];

/** Longest name of a saved report or a dashboard. */
export const REPORT_NAME_MAX = 60;

/** Longest filter query of a report (the dataset's list query, no leading `?`). */
export const REPORT_QUERY_MAX = 2000;

/** The most tiles on one dashboard. */
export const DASHBOARD_ITEMS_MAX = 24;

/** A report's measure: a count of the facts, or the sum / average of one of their numbers. */
export type ReportMetric = { op: "count" } | { op: "sum" | "avg"; field: ReportField };

/**
 * A report as saved (contracts §91.1): version 1. `query` is the filter bar's query of the
 * dataset's list (`status=open&priority=high`), `group` at most two keys, one of them at most a
 * time group; the engine's `normalizeReportSpec` keeps every saved spec in that shape.
 */
export interface ReportSpec {
  v: 1;
  dataset: ReportDataset;
  query: string;
  period: { kind: ReportPeriodKind; from?: string; to?: string };
  /** Work orders only: the date the period reads (created by default). */
  date?: ReportWoDate;
  group: ReportGroup[];
  metric: ReportMetric;
  chart: ReportChart;
}

/** The fixed blocks of `/reports` a dashboard may show beside saved reports (contracts §91.2). */
export const DASHBOARD_BLOCKS = [
  "work-orders",
  "requests",
  "pm",
  "downtime",
  "reliability",
  "parts",
  "stale-stock",
  "labour",
  "labour-by-person",
  "cost",
  "technician-load",
] as const;
export type DashboardBlock = (typeof DASHBOARD_BLOCKS)[number];

/**
 * Contracts §156.3: the fixed blocks that show a person, not a machine — hidden, and their files
 * refused, while the People reports module is off. (The technician rows of the `survey` block go
 * with it; the block itself stays.)
 */
export const PEOPLE_REPORT_BLOCKS = [
  "labour-by-person",
  "technician-load",
] as const satisfies readonly DashboardBlock[];

/** The `list` names of those blocks' PDF / Excel tables (`report_<block>`, contracts §156.3). */
export const PEOPLE_REPORT_LISTS: readonly string[] = PEOPLE_REPORT_BLOCKS.map(
  (block) => `report_${block.replaceAll("-", "_")}`,
);

/** The period the fixed blocks of a dashboard read. */
export const DASHBOARD_PERIODS = ["week", "month", "quarter"] as const;
export type DashboardPeriod = (typeof DASHBOARD_PERIODS)[number];

/** One tile of a dashboard: a saved report or a fixed block; `wide` spans the grid's two columns. */
export type DashboardItem =
  | { kind: "report"; report_id: string; wide?: boolean }
  | { kind: "block"; block: DashboardBlock; wide?: boolean };

/**
 * A saved report (contracts §91.2): its owner's, editable by them only; `shared` lets the
 * managers of `site_id` read it (every manager when `site_id` is null — a report over all of
 * one's sites). Each reader runs it on their own replica, so a shared report shows what the reader
 * may see. Soft delete; a dashboard naming a deleted or unreadable report shows that it is gone.
 */
export const saved_report = sqliteTable(
  "saved_report",
  {
    id: id(),
    /** The owner. */
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    /** The site the report reads (and is shared in); null = all of the reader's sites. */
    site_id: text("site_id").references(() => site.id),
    shared: integer("shared", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    spec: text("spec", { mode: "json" }).$type<ReportSpec>().notNull(),
    ...editableColumns(),
  },
  (t) => [
    index("saved_report_person_idx").on(t.person_id),
    index("saved_report_site_idx").on(t.site_id),
  ],
);

/**
 * A dashboard (contracts §91.2): a grid of saved reports and fixed blocks, owned and shared like a
 * saved report. `period` is what its fixed blocks read; a saved report keeps its own period.
 */
export const dashboard = sqliteTable(
  "dashboard",
  {
    id: id(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    site_id: text("site_id").references(() => site.id),
    shared: integer("shared", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    items: text("items", { mode: "json" }).$type<DashboardItem[]>().notNull(),
    period: text("period", { enum: DASHBOARD_PERIODS }).notNull().default("month"),
    ...editableColumns(),
  },
  (t) => [index("dashboard_person_idx").on(t.person_id), index("dashboard_site_idx").on(t.site_id)],
);

// ----- scheduled sending (contracts §91.3; migration `report_schedules`) -----

/** How often a schedule mails its report. */
export const REPORT_SCHEDULE_FREQUENCIES = ["weekly", "monthly"] as const;
export type ReportScheduleFrequency = (typeof REPORT_SCHEDULE_FREQUENCIES)[number];

/** The most people one schedule mails. */
export const REPORT_SCHEDULE_RECIPIENTS_MAX = 20;

/** The last day of the month a monthly schedule may name (every month has it). */
export const REPORT_SCHEDULE_MONTH_DAY_MAX = 28;

/**
 * A saved report mailed on a schedule (contracts §91.3). Server-only: written and read through
 * `/api/report-schedules` by managers and admins, never synced. Weekly on `weekday` (1 = Monday …
 * 7 = Sunday) or monthly on `month_day` (1–28), at `minute` (0–1439) of the local day in
 * `timezone` — the report's site's zone, the creator's device's for a report over every site.
 * `recipients` are person ids (managers and admins); each gets the report in their own language.
 */
export const report_schedule = sqliteTable(
  "report_schedule",
  {
    id: id(),
    report_id: text("report_id")
      .notNull()
      .references(() => saved_report.id),
    frequency: text("frequency", { enum: REPORT_SCHEDULE_FREQUENCIES }).notNull(),
    weekday: integer("weekday"),
    month_day: integer("month_day"),
    minute: integer("minute").notNull(),
    timezone: text("timezone").notNull(),
    recipients: text("recipients", { mode: "json" }).$type<string[]>().notNull(),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [index("report_schedule_report_idx").on(t.report_id)],
);

/**
 * One sending of a schedule (contracts §91.3): its id derives from the schedule and the moment it
 * was due, so a second sweep, a restart or a second runner inserts nothing and mails nothing again.
 * `recipients` is how many messages were queued.
 */
export const report_sending = sqliteTable(
  "report_sending",
  {
    id: id(),
    schedule_id: text("schedule_id").notNull(),
    due_at: integer("due_at").notNull(),
    sent_at: integer("sent_at").notNull(),
    recipients: integer("recipients").notNull(),
  },
  (t) => [index("report_sending_schedule_idx").on(t.schedule_id)],
);
