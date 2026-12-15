import { z } from "zod";
import { reportSpecProblem } from "../reports.ts";
import {
  DASHBOARD_BLOCKS,
  DASHBOARD_ITEMS_MAX,
  DASHBOARD_PERIODS,
  type dashboard,
  REPORT_CHARTS,
  REPORT_DATASETS,
  REPORT_FIELDS,
  REPORT_GROUPS,
  REPORT_NAME_MAX,
  REPORT_PERIODS,
  REPORT_QUERY_MAX,
  REPORT_WO_DATES,
  type saved_report,
} from "../tables/reports.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// saved_report and dashboard (contracts §91.2) ------------------------------------------------

export const ReportNameSchema = z.string().trim().min(1).max(REPORT_NAME_MAX);

const ReportDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * A report's definition (contracts §91.1), version 1. Beside the shape, the spec must be in its
 * saved shape (`normalizeReportSpec` leaves it unchanged): groups and fields the dataset has, a
 * line only over a time group, a custom period with two dates in order.
 */
export const ReportSpecSchema = z
  .object({
    v: z.literal(1),
    dataset: z.enum(REPORT_DATASETS),
    query: z
      .string()
      .max(REPORT_QUERY_MAX)
      .refine((v) => !v.startsWith("?"), { message: "the query has no leading ?" }),
    period: z
      .object({
        kind: z.enum(REPORT_PERIODS),
        from: ReportDateSchema.optional(),
        to: ReportDateSchema.optional(),
      })
      .strict(),
    date: z.enum(REPORT_WO_DATES).optional(),
    group: z.array(z.enum(REPORT_GROUPS)).max(2),
    metric: z.discriminatedUnion("op", [
      z.object({ op: z.literal("count") }).strict(),
      z.object({ op: z.enum(["sum", "avg"]), field: z.enum(REPORT_FIELDS) }).strict(),
    ]),
    chart: z.enum(REPORT_CHARTS),
  })
  .strict()
  .refine((spec) => reportSpecProblem(spec) === null, {
    message: "the report spec is not in its saved shape (normalizeReportSpec)",
  });

export const DashboardItemSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("report"), report_id: UlidSchema, wide: z.boolean().optional() })
    .strict(),
  z
    .object({
      kind: z.literal("block"),
      block: z.enum(DASHBOARD_BLOCKS),
      wide: z.boolean().optional(),
    })
    .strict(),
]);

export const DashboardItemsSchema = z.array(DashboardItemSchema).max(DASHBOARD_ITEMS_MAX);

export const SavedReportInsertSchema = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    /** Null = all of the reader's sites (and shared with every manager). */
    site_id: UlidSchema.nullable().optional(),
    shared: z.boolean().default(false),
    name: ReportNameSchema,
    spec: ReportSpecSchema,
  })
  .strict();
export const SavedReportUpdateSchema = updateOf(SavedReportInsertSchema).strict();
export type SavedReportInsert = z.infer<typeof SavedReportInsertSchema>;
type SavedReportRow = typeof saved_report.$inferInsert;
type _SrOk = Assert<Extends<SavedReportInsert, SavedReportRow>>;
type _SrKeys = Assert<SameKeys<SavedReportInsert, Omit<SavedReportRow, SyncColumns>>>;

export const DashboardInsertSchema = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    site_id: UlidSchema.nullable().optional(),
    shared: z.boolean().default(false),
    name: ReportNameSchema,
    items: DashboardItemsSchema,
    period: z.enum(DASHBOARD_PERIODS).default("month"),
  })
  .strict();
export const DashboardUpdateSchema = updateOf(DashboardInsertSchema).strict();
export type DashboardInsert = z.infer<typeof DashboardInsertSchema>;
type DashboardRow = typeof dashboard.$inferInsert;
type _DbOk = Assert<Extends<DashboardInsert, DashboardRow>>;
type _DbKeys = Assert<SameKeys<DashboardInsert, Omit<DashboardRow, SyncColumns>>>;
