import { z } from "zod";
import {
  INSPECTION_ANSWER_KINDS,
  INSPECTION_ANSWERS_MAX,
  INSPECTION_KINDS,
  type inspection,
} from "../tables/inspections.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { appendBase, appendPair, ShortText, UlidSchema } from "./common.ts";
import { ChecklistItemIdSchema, UnitSchema } from "./pm.ts";

// inspection (contracts §170) -----------------------------------------------------------------

/** One answer of a check (contracts §170.2): the item's id and words then, Yes / No or a number. */
export const InspectionAnswerSchema = z
  .object({
    item_id: ChecklistItemIdSchema,
    label: ShortText,
    kind: z.enum(INSPECTION_ANSWER_KINDS),
    /** A number: within its limits (none → true). A No is `pass === false` of either kind. */
    pass: z.boolean(),
    value: z.number().finite().optional(),
    unit: UnitSchema.optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    /** The remark a No made (part 7b); a No only. */
    remark_id: UlidSchema.optional(),
  })
  .strict();
export type InspectionAnswerInput = z.infer<typeof InspectionAnswerSchema>;

/** Whether a number answer's `pass` is what its limits say (none → true). */
export function numberPass(value: number, min?: number, max?: number): boolean {
  return (min === undefined || value >= min) && (max === undefined || value <= max);
}

/**
 * The refines within one answer (contracts §170.2): `value` on a number only (and there always),
 * a number's `pass` equal to its limits, `remark_id` on a No only.
 */
function answerIssue(a: InspectionAnswerInput): string | null {
  if (a.kind === "pass_fail") {
    if (a.value !== undefined || a.unit !== undefined || a.min !== undefined || a.max !== undefined)
      return "a Yes / No answer holds no value, unit or limits";
  } else {
    if (a.value === undefined) return "a number answer holds a value";
    if (a.pass !== numberPass(a.value, a.min, a.max))
      return "a number's pass is whether it is within its limits";
  }
  if (a.remark_id !== undefined && a.pass) return "a remark belongs to a No only";
  return null;
}

const inspectionFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  asset_id: UlidSchema,
  /** No foreign key: a procedure deleted while a phone was offline refuses no check. */
  procedure_id: UlidSchema.nullable().optional(),
  /** The procedure's title and checklist version then. */
  title: ShortText,
  version: z.number().int().min(1),
  answers: z.array(InspectionAnswerSchema).max(INSPECTION_ANSWERS_MAX),
  /** The runner's own name then (operators read no colleague's person row, §68.2). */
  by_name: ShortText.nullable().optional(),
  /** Contracts §172.2: `washdown` for a run of a washdown checklist; a check writes none. */
  kind: z.enum(INSPECTION_KINDS).nullable().optional(),
});
const inspectionPair = appendPair(inspectionFields);

/** Within the row (contracts §170.2): distinct item ids, and each answer's own refines. */
export const InspectionAppendSchema = inspectionPair.append.superRefine((v, ctx) => {
  const seen = new Set<string>();
  v.answers.forEach((a, i) => {
    if (seen.has(a.item_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["answers", i, "item_id"],
        message: "an item is answered once",
      });
    }
    seen.add(a.item_id);
    const issue = answerIssue(a);
    if (issue) ctx.addIssue({ code: "custom", path: ["answers", i], message: issue });
  });
});
export const InspectionRetractSchema = inspectionPair.retract;
export type InspectionAppend = z.infer<typeof InspectionAppendSchema>;
type InspectionRow = typeof inspection.$inferInsert;
type _InspectionOk = Assert<Extends<InspectionAppend, InspectionRow>>;
type _InspectionKeys = Assert<SameKeys<InspectionAppend, InspectionRow>>;
