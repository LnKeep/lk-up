import { z } from "zod";
import {
  DEFAULT_DOWNTIME_REASON,
  DOWNTIME_NOTE_MAX,
  type downtime_event,
} from "../tables/downtime.ts";
import { DOWNTIME_REASON_LABEL_MAX, type downtime_reason_def } from "../tables/downtime-reasons.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, UnixMsSchema, updateOf } from "./common.ts";
import { DowntimeReasonSchema, DowntimeSourceSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// downtime_event (contracts §29) -----------------------------------------------------------

/**
 * Create payload. `ended_at >= started_at` is the authority's invariant
 * (`downtime_end_before_start`), not the schema's: an update may carry only one of the two.
 */
export const DowntimeEventInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    asset_id: UlidSchema,
    started_at: UnixMsSchema,
    ended_at: UnixMsSchema.nullable().optional(),
    reason: DowntimeReasonSchema.default(DEFAULT_DOWNTIME_REASON),
    /**
     * A configurable downtime reason (contracts §86.1): only with `reason = other`
     * (`downtime_reason_def_needs_other`), in scope (`downtime_reason_out_of_scope`).
     */
    reason_def_id: UlidSchema.nullable().optional(),
    note: z.string().trim().min(1).max(DOWNTIME_NOTE_MAX).nullable().optional(),
    request_id: UlidSchema.nullable().optional(),
    work_order_id: UlidSchema.nullable().optional(),
    reported_by: UlidSchema.nullable().optional(),
    /**
     * Contracts §147: `device` on a stop the LK On bridge made. The schema accepts it so that the
     * server's own op validates; the permission matrix refuses it from every client.
     */
    source: DowntimeSourceSchema.nullable().optional(),
  })
  .strict();
export const DowntimeEventUpdateSchema = updateOf(DowntimeEventInsertSchema).strict();
export type DowntimeEventInsert = z.infer<typeof DowntimeEventInsertSchema>;
export type DowntimeEventUpdate = z.infer<typeof DowntimeEventUpdateSchema>;
type DowntimeRow = typeof downtime_event.$inferInsert;
type _DowntimeOk = Assert<Extends<DowntimeEventInsert, DowntimeRow>>;
type _DowntimeKeys = Assert<SameKeys<DowntimeEventInsert, Omit<DowntimeRow, SyncColumns>>>;

/**
 * Fields an operator may change on a downtime event of their site, whoever recorded it
 * (permissions, contracts §173): end it and say what happened, nothing else.
 */
export const OPERATOR_DOWNTIME_FIELDS = ["ended_at", "note", "updated_at"] as const;

// downtime_reason_def (contracts §86.1) -------------------------------------------------------

export const DowntimeReasonLabelSchema = z.string().trim().min(1).max(DOWNTIME_REASON_LABEL_MAX);

export const DowntimeReasonDefInsertSchema = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    label: DowntimeReasonLabelSchema,
    /** Counts as planned downtime: availability and MTBF read it as the built-in `planned`. */
    planned: z.boolean().default(false),
  })
  .strict();
export const DowntimeReasonDefUpdateSchema = updateOf(DowntimeReasonDefInsertSchema).strict();
export type DowntimeReasonDefInsert = z.infer<typeof DowntimeReasonDefInsertSchema>;
type DowntimeReasonDefRow = typeof downtime_reason_def.$inferInsert;
type _DrOk = Assert<Extends<DowntimeReasonDefInsert, DowntimeReasonDefRow>>;
type _DrKeys = Assert<SameKeys<DowntimeReasonDefInsert, Omit<DowntimeReasonDefRow, SyncColumns>>>;
