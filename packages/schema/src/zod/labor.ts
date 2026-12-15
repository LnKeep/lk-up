import { z } from "zod";
import {
  type additional_cost,
  COST_LABEL_MAX,
  ESTIMATE_MIN_MAX,
  LABOR_MINUTES_MAX,
  LABOR_NOTE_MAX,
  type labor_entry,
  type work_timer,
} from "../tables/labor.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

/** `estimate_min` of a work order or a schedule (contracts §64): whole minutes, 1–10080. */
export const EstimateMinSchema = z.number().int().min(1).max(ESTIMATE_MIN_MAX);

const Note = z.string().trim().min(1).max(LABOR_NOTE_MAX).nullable().optional();

// labor_entry (contracts §40) ------------------------------------------------------------------

/**
 * Time worked: whole minutes (1–1440), the rate the client read off its replica (null when the
 * person has none), the day it was done (`worked_on` is required in the payload: a Zod default
 * cannot copy `at`; the app defaults it to today), a note.
 */
const laborEntryFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  work_order_id: UlidSchema,
  person_id: UlidSchema,
  minutes: z.number().int().min(1).max(LABOR_MINUTES_MAX),
  rate_at: z.number().finite().nonnegative().nullable().optional(),
  worked_on: UnixMsSchema,
  note: Note,
});
const laborEntryPair = appendPair(laborEntryFields);
export const LaborEntryAppendSchema = laborEntryPair.append;
export const LaborEntryRetractSchema = laborEntryPair.retract;
export type LaborEntryAppend = z.infer<typeof LaborEntryAppendSchema>;
type LaborEntryRow = typeof labor_entry.$inferInsert;
type _LeOk = Assert<Extends<LaborEntryAppend, LaborEntryRow>>;
type _LeKeys = Assert<SameKeys<LaborEntryAppend, LaborEntryRow>>;

// additional_cost ------------------------------------------------------------------------------

/** A cost that is neither labour nor a part: a label (1–80), an amount ≥ 0, a note. */
const additionalCostFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  work_order_id: UlidSchema,
  amount: z.number().finite().nonnegative(),
  label: z.string().trim().min(1).max(COST_LABEL_MAX),
  note: Note,
  /** Contracts §122.2: an override of the GL code; null = the work order's category's. */
  gl_code_id: UlidSchema.nullable().optional(),
});
const additionalCostPair = appendPair(additionalCostFields);
export const AdditionalCostAppendSchema = additionalCostPair.append;
export const AdditionalCostRetractSchema = additionalCostPair.retract;
export type AdditionalCostAppend = z.infer<typeof AdditionalCostAppendSchema>;
type AdditionalCostRow = typeof additional_cost.$inferInsert;
type _AcOk = Assert<Extends<AdditionalCostAppend, AdditionalCostRow>>;
type _AcKeys = Assert<SameKeys<AdditionalCostAppend, AdditionalCostRow>>;

// work_timer (contracts §64) -------------------------------------------------------------------

/**
 * A person's timer on a work order: created for the pair (work order, person) and never moved to
 * another — an update carries `started_at` only (and the usual `updated_at`).
 */
export const WorkTimerInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    work_order_id: UlidSchema,
    person_id: UlidSchema,
    started_at: UnixMsSchema.nullable().optional(),
  })
  .strict();
export const WorkTimerUpdateSchema = updateOf(
  WorkTimerInsertSchema.omit({ site_id: true, work_order_id: true, person_id: true }),
).strict();
export type WorkTimerInsert = z.infer<typeof WorkTimerInsertSchema>;
export type WorkTimerUpdate = z.infer<typeof WorkTimerUpdateSchema>;
type WorkTimerRow = typeof work_timer.$inferInsert;
type _WtOk = Assert<Extends<WorkTimerInsert, WorkTimerRow>>;
type _WtKeys = Assert<SameKeys<WorkTimerInsert, Omit<WorkTimerRow, SyncColumns>>>;
