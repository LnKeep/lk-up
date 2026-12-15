import { z } from "zod";
import { CHECK_MISSED_MIN_MAX, CHECK_MISSED_MIN_MIN, CHECK_MOMENTS } from "../check-due.ts";
import {
  PROCEDURE_CHECK_KINDS,
  PROCEDURE_TITLE_MAX,
  type procedure,
} from "../tables/procedures.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, LongText, UlidSchema, UnixMsSchema, updateOf } from "./common.ts";
import { ChecklistSchema } from "./pm.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// procedure (contracts §53) ------------------------------------------------------------------

/**
 * Contracts §171.2: `procedure.check_when` — 1–4 distinct moments, `since` (unix ms) when the set last
 * changed, and N (`missed_min`, 5–480; absent = 60). A strict object: an unknown key is refused.
 */
export const CheckWhenSchema = z
  .object({
    moments: z
      .array(z.enum(CHECK_MOMENTS))
      .min(1)
      .max(CHECK_MOMENTS.length)
      .refine((m) => new Set(m).size === m.length, "moments must be distinct"),
    since: UnixMsSchema,
    missed_min: z.number().int().min(CHECK_MISSED_MIN_MIN).max(CHECK_MISSED_MIN_MAX).optional(),
  })
  .strict();

export const ProcedureTitleSchema = z.string().trim().min(1).max(PROCEDURE_TITLE_MAX);

const procedureFields = z
  .object({
    ...editableCreateBase,
    /** Null = org-wide: every site reads it (contracts §53, decision 1 of part X). */
    site_id: UlidSchema.nullable().optional(),
    title: ProcedureTitleSchema,
    description: LongText.nullable().optional(),
    checklist: ChecklistSchema,
    active: z.boolean().default(true),
    /** Contracts §170.2: the site's operators read it and answer it from the scan (the manager's switch). */
    operator_check: z.boolean().default(false),
    /** Contracts §171.2: when the check is asked besides by hand; null = by hand only. */
    check_when: CheckWhenSchema.nullable().optional(),
    /** Contracts §172.2: `washdown` = a washdown checklist (with the switch); null = the machine's check. */
    check_kind: z.enum(PROCEDURE_CHECK_KINDS).nullable().optional(),
    created_by: UlidSchema.nullable().optional(),
  })
  .strict();

export const ProcedureInsertSchema = procedureFields;
export const ProcedureUpdateSchema = updateOf(procedureFields).strict();
export type ProcedureInsert = z.infer<typeof ProcedureInsertSchema>;
export type ProcedureUpdate = z.infer<typeof ProcedureUpdateSchema>;
type ProcedureRow = typeof procedure.$inferInsert;
type _ProcedureOk = Assert<Extends<ProcedureInsert, ProcedureRow>>;
type _ProcedureKeys = Assert<SameKeys<ProcedureInsert, Omit<ProcedureRow, SyncColumns>>>;
