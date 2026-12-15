import { z } from "zod";
import {
  CERTIFICATION_NOTE_MAX,
  type person_certification,
  REQUIRED_SKILLS_MAX,
  SKILL_NAME_MAX,
  type skill,
} from "../tables/skills.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// skill (contracts §87) ------------------------------------------------------------------------

export const SkillNameSchema = z.string().trim().min(1).max(SKILL_NAME_MAX);

export const SkillInsertSchema = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    name: SkillNameSchema,
  })
  .strict();
export const SkillUpdateSchema = updateOf(SkillInsertSchema).strict();
export type SkillInsert = z.infer<typeof SkillInsertSchema>;
export type SkillUpdate = z.infer<typeof SkillUpdateSchema>;
type SkillRow = typeof skill.$inferInsert;
type _SkillOk = Assert<Extends<SkillInsert, SkillRow>>;
type _SkillKeys = Assert<SameKeys<SkillInsert, Omit<SkillRow, SyncColumns>>>;

// person_certification (contracts §87) ---------------------------------------------------------

/** A real calendar date `YYYY-MM-DD` (`2027-02-30` is refused). */
export const CalendarDateSchema = z.string().refine(isCalendarDate, "expected a date YYYY-MM-DD");

/** Whether `v` is a real calendar date written `YYYY-MM-DD`. */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === v;
}

export const CertificationInsertSchema = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    skill_id: UlidSchema,
    /** Valid through this date (inclusive); null = does not expire. */
    valid_until: CalendarDateSchema.nullable().optional(),
    note: z.string().max(CERTIFICATION_NOTE_MAX).nullable().optional(),
  })
  .strict();
/** A certification never changes owner (the matrix refuses a `person_id` that differs). */
export const CertificationUpdateSchema = updateOf(CertificationInsertSchema).strict();
export type CertificationInsert = z.infer<typeof CertificationInsertSchema>;
export type CertificationUpdate = z.infer<typeof CertificationUpdateSchema>;
type CertificationRow = typeof person_certification.$inferInsert;
type _CertOk = Assert<Extends<CertificationInsert, CertificationRow>>;
type _CertKeys = Assert<SameKeys<CertificationInsert, Omit<CertificationRow, SyncColumns>>>;

/** The skills a work order or a schedule needs (contracts §87.1): skill ids, ≤ 20, each once. */
export const RequiredSkillIdsSchema = z
  .array(UlidSchema)
  .max(REQUIRED_SKILLS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "skill ids must be distinct" });
