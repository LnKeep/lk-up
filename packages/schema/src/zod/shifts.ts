import { z } from "zod";
import { isIsoDate, isShiftDays, isShiftTime } from "../shifts.ts";
import { SHIFT_NAME_MAX, type shift, type shift_assignment } from "../tables/shifts.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// shift (contracts §88.1) ----------------------------------------------------------------------

export const ShiftNameSchema = z.string().trim().min(1).max(SHIFT_NAME_MAX);

/** A wall-clock time of the site, `HH:MM` (00:00–23:59). */
export const ShiftTimeSchema = z.string().refine(isShiftTime, { message: "expected HH:MM" });

/** The ISO weekdays a shift starts on: 1 (Monday) … 7 (Sunday), each once, at least one. */
export const ShiftDaysSchema = z
  .array(z.number().int())
  .refine(isShiftDays, { message: "expected distinct ISO weekdays 1–7, at least one" });

/** A calendar date `YYYY-MM-DD`. */
export const IsoDateSchema = z.string().refine(isIsoDate, { message: "expected YYYY-MM-DD" });

const shiftFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    name: ShiftNameSchema,
    starts: ShiftTimeSchema,
    ends: ShiftTimeSchema,
    days: ShiftDaysSchema,
  })
  .strict();

export const ShiftInsertSchema = shiftFields;
/** A shift stays on its site: the update has no `site_id`. */
export const ShiftUpdateSchema = updateOf(shiftFields).omit({ site_id: true }).strict();
export type ShiftInsert = z.infer<typeof ShiftInsertSchema>;
export type ShiftUpdate = z.infer<typeof ShiftUpdateSchema>;
type ShiftRow = typeof shift.$inferInsert;
type _ShiftOk = Assert<Extends<ShiftInsert, ShiftRow>>;
type _ShiftKeys = Assert<SameKeys<ShiftInsert, Omit<ShiftRow, SyncColumns>>>;

// shift_assignment (contracts §88.1) -----------------------------------------------------------

const datesInOrder = (v: { from_date?: string; to_date?: string | null }) =>
  v.from_date === undefined || v.to_date == null || v.from_date <= v.to_date;
const datesInOrderMessage = { message: "the end is before the start", path: ["to_date"] };

const shiftAssignmentFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    person_id: UlidSchema,
    shift_id: UlidSchema,
    from_date: IsoDateSchema,
    /** Null = ongoing. */
    to_date: IsoDateSchema.nullable().optional(),
  })
  .strict();

export const ShiftAssignmentInsertSchema = shiftAssignmentFields.refine(
  datesInOrder,
  datesInOrderMessage,
);
/** A roster line keeps its person, shift and site: an update changes only its dates. */
export const ShiftAssignmentUpdateSchema = updateOf(shiftAssignmentFields)
  .omit({ site_id: true, person_id: true, shift_id: true })
  .strict()
  .refine(datesInOrder, datesInOrderMessage);
export type ShiftAssignmentInsert = z.infer<typeof ShiftAssignmentInsertSchema>;
export type ShiftAssignmentUpdate = z.infer<typeof ShiftAssignmentUpdateSchema>;
type ShiftAssignmentRow = typeof shift_assignment.$inferInsert;
type _ShiftAssignmentOk = Assert<Extends<ShiftAssignmentInsert, ShiftAssignmentRow>>;
type _ShiftAssignmentKeys = Assert<
  SameKeys<ShiftAssignmentInsert, Omit<ShiftAssignmentRow, SyncColumns>>
>;
