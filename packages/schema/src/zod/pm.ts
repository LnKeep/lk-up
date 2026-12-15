import { z } from "zod";
import type { checklist_result, pm_schedule } from "../tables/pm.ts";
import {
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  PM_ABSORBS_MAX,
  PM_INTERVAL_MAX,
  PM_LEAD_DAYS_DEFAULT,
  PM_LEAD_DAYS_MAX,
  UNIT_MAX,
} from "../tables/pm.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  LongText,
  Sha256HexSchema,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import {
  ChecklistItemKindSchema,
  PmIntervalUnitSchema,
  PmScheduleModeSchema,
  PrioritySchema,
  ShowIfAnswerSchema,
  SignatureMeaningSchema,
} from "./enums.ts";
import { EstimateMinSchema } from "./labor.ts";
import { RequireScanSchema } from "./scan.ts";
import { RequiredSkillIdsSchema } from "./skills.ts";
import { AssetIdsSchema } from "./work-order-assets.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// checklist (contracts §24) -----------------------------------------------------------------

/** A checklist item id: short, stable, no spaces (the editor mints a ULID). */
export const ChecklistItemIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "expected an item id of letters, digits, _ or -");

/** The unit of a number item or a meter: `°C`, `bar`, `h` (contracts §38). */
export const UnitSchema = z.string().trim().min(1).max(UNIT_MAX);

/** "Show only when <item> is Fail / Pass" (contracts §53). */
export const ChecklistShowIfSchema = z
  .object({ item: ChecklistItemIdSchema, answer: ShowIfAnswerSchema })
  .strict();

/**
 * A checklist item (contracts §24, §38, §53). `required`, `unit`, `min` and `max` are the 2b
 * fields: `min ≤ max` is the authority's invariant (`checklist_limits`), so a phone that knows only
 * the shape still validates the same way. `fail_creates_wo` (contracts §48): a Fail on this
 * pass/fail item makes the server create a corrective work order. `show_if` (contracts §53): the
 * item shows only after that verdict on an earlier pass/fail item — the checklist's refine checks
 * the reference.
 */
export const ChecklistItemSchema = z
  .object({
    id: ChecklistItemIdSchema,
    label: ShortText,
    kind: ChecklistItemKindSchema,
    required: z.boolean().optional(),
    unit: UnitSchema.optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    fail_creates_wo: z.boolean().optional(),
    show_if: ChecklistShowIfSchema.optional(),
    meaning: SignatureMeaningSchema.optional(),
  })
  .strict();

type ItemShape = Pick<ChecklistItem, "id" | "kind" | "show_if">;

/**
 * Whether every `show_if` names an earlier `pass_fail` item of the same list (contracts §53): not
 * itself, not a later one, not another kind.
 */
export function showIfValid(items: readonly ItemShape[]): boolean {
  const earlierPassFail = new Set<string>();
  for (const item of items) {
    if (item.show_if && !earlierPassFail.has(item.show_if.item)) return false;
    if (item.kind === "pass_fail") earlierPassFail.add(item.id);
  }
  return true;
}

/**
 * A section is a heading (contracts §53): no `required`, unit, limits, flag or `show_if`.
 */
export function sectionsPlain(
  items: readonly Pick<
    ChecklistItem,
    "kind" | "required" | "unit" | "min" | "max" | "fail_creates_wo" | "show_if"
  >[],
): boolean {
  return items.every(
    (i) =>
      i.kind !== "section" ||
      (i.required === undefined &&
        i.unit === undefined &&
        i.min === undefined &&
        i.max === undefined &&
        i.fail_creates_wo === undefined &&
        i.show_if === undefined),
  );
}

/** A meaning only on a signature item (contracts §108.4, `meaning_invalid`). */
export function meaningsOnSignatures(
  items: readonly Pick<ChecklistItem, "kind" | "meaning">[],
): boolean {
  return items.every((i) => i.meaning === undefined || i.kind === "signature");
}

/**
 * `{ version, items }`: at most 50 items (sections included) with distinct ids; every `show_if`
 * names an earlier pass/fail item (`show_if_invalid`); a section carries nothing but its label
 * (`section_invalid`).
 */
export const ChecklistSchema = z
  .object({
    version: z.number().int().min(1).max(1_000_000),
    items: z.array(ChecklistItemSchema).max(CHECKLIST_ITEMS_MAX),
  })
  .strict()
  .refine((c) => new Set(c.items.map((i) => i.id)).size === c.items.length, {
    message: "checklist item ids must be distinct",
    path: ["items"],
  })
  .refine((c) => showIfValid(c.items), {
    message: "show_if_invalid: show_if must name an earlier pass/fail item",
    path: ["items"],
  })
  .refine((c) => sectionsPlain(c.items), {
    message: "section_invalid: a section carries no required, unit, limits, flag or show_if",
    path: ["items"],
  })
  .refine((c) => meaningsOnSignatures(c.items), {
    message: "meaning_invalid: only a signature item has a meaning",
    path: ["items"],
  });
export type ChecklistValue = z.infer<typeof ChecklistSchema>;

// pm_schedule -------------------------------------------------------------------------------

/**
 * The schedules a calendar schedule absorbs (contracts §98): distinct ids, at most
 * `PM_ABSORBS_MAX`; which ones may be absorbed is the authority's (`pm_absorb_invalid`,
 * `pm_absorb_cycle`).
 */
export const PmAbsorbsIdsSchema = z
  .array(UlidSchema)
  .max(PM_ABSORBS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "absorbed ids must be distinct" });

const pmScheduleFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    asset_id: UlidSchema.nullable().optional(),
    title: ShortText,
    description: LongText.nullable().optional(),
    priority: PrioritySchema.default("medium"),
    assignee_id: UlidSchema.nullable().optional(),
    interval_count: z.number().int().min(1).max(PM_INTERVAL_MAX),
    interval_unit: PmIntervalUnitSchema,
    mode: PmScheduleModeSchema.default("fixed"),
    start_at: UnixMsSchema,
    lead_days: z.number().int().min(0).max(PM_LEAD_DAYS_MAX).default(PM_LEAD_DAYS_DEFAULT),
    checklist: ChecklistSchema.nullable().optional(),
    /** A procedure of the library (contracts §53): each generation copies its checklist. */
    procedure_id: UlidSchema.nullable().optional(),
    active: z.boolean().default(true),
    next_due_at: UnixMsSchema.nullable().optional(),
    last_work_order_id: UlidSchema.nullable().optional(),
    /** Contracts §54: the counter meter of a `mode: "meter"` schedule. */
    meter_id: UlidSchema.nullable().optional(),
    /** "Every 250 h", in the meter's unit. */
    meter_interval: z.number().finite().positive().nullable().optional(),
    /** The meter value the next work order answers (the generator's bookkeeping after it). */
    meter_due: z.number().finite().nullable().optional(),
    /** The work order appears this much before `meter_due`. */
    meter_lead: z.number().finite().min(0).default(0),
    /** Minutes the work should take (contracts §64), copied to each generated work order. */
    estimate_min: EstimateMinSchema.nullable().optional(),
    /** Contracts §62: a round's extra assets, beside `asset_id`; one work order for all of them. */
    asset_ids: AssetIdsSchema.nullable().optional(),
    /** Contracts §69.2: the team each generated work order gets. */
    team_id: UlidSchema.nullable().optional(),
    /** Contracts §87.1: the skills each generated work order needs. */
    required_skill_ids: RequiredSkillIdsSchema.nullable().optional(),
    /** Contracts §89.2: the label scan each generated work order asks for; unset = `none`. */
    require_scan: RequireScanSchema.optional(),
    /** Contracts §98: the shorter calendar schedules of the same asset this one absorbs. */
    absorbs_ids: PmAbsorbsIdsSchema.nullable().optional(),
  })
  .strict();

/** The meter fields as a payload or a row carries them (contracts §54). */
export interface PmMeterFields {
  mode?: unknown;
  meter_id?: unknown;
  meter_interval?: unknown;
  meter_due?: unknown;
  meter_lead?: unknown;
}

const isSet = (v: unknown) => v !== undefined && v !== null;

/**
 * The shape of a schedule's trigger (contracts §54): `mode: "meter"` has a meter and an interval;
 * the calendar modes carry no meter, interval or due value and no lead. With `partial` (an update
 * patch) only what the patch itself says is judged: a switch to `meter` that clears the meter or
 * the interval, or a calendar mode sent with meter values; the merged record is the authority's
 * `pm_meter_invalid` invariant.
 */
export function pmMeterShapeOk(v: PmMeterFields, partial = false): boolean {
  const mode = v.mode ?? (partial ? undefined : "fixed");
  if (mode === undefined) return true;
  if (mode === "meter") {
    if (partial) return v.meter_id !== null && v.meter_interval !== null;
    return isSet(v.meter_id) && isSet(v.meter_interval);
  }
  return (
    !isSet(v.meter_id) &&
    !isSet(v.meter_interval) &&
    !isSet(v.meter_due) &&
    (v.meter_lead === undefined || v.meter_lead === null || v.meter_lead === 0)
  );
}

const pmMeterMessage = { message: "pm_meter_invalid", path: ["meter_id"] };

export const PmScheduleInsertSchema = pmScheduleFields.refine(
  (v) => pmMeterShapeOk(v),
  pmMeterMessage,
);
export const PmScheduleUpdateSchema = updateOf(pmScheduleFields)
  .strict()
  .refine((v) => pmMeterShapeOk(v, true), pmMeterMessage);
export type PmScheduleInsert = z.infer<typeof PmScheduleInsertSchema>;
export type PmScheduleUpdate = z.infer<typeof PmScheduleUpdateSchema>;
type PmScheduleRow = typeof pm_schedule.$inferInsert;
type _PmOk = Assert<Extends<PmScheduleInsert, PmScheduleRow>>;
type _PmKeys = Assert<SameKeys<PmScheduleInsert, Omit<PmScheduleRow, SyncColumns>>>;

// checklist_result --------------------------------------------------------------------------

const checklistResultFields = z.object({
  ...appendBase,
  work_order_id: UlidSchema,
  item_id: ChecklistItemIdSchema,
  pass: z.boolean().nullable().optional(),
  text: z.string().trim().min(1).max(2_000).nullable().optional(),
  /** A `number` item's reading (contracts §38). */
  value: z.number().finite().nullable().optional(),
  /** A `photo` item's picture: the hash of the `attachment_link` on the work order (§38). */
  blob_sha: Sha256HexSchema.nullable().optional(),
  /** Contracts §62: the asset of a round this answer is for; null = the main asset. */
  asset_id: UlidSchema.nullable().optional(),
  /** Contracts §108.4: the server's password confirmation a signature answer names. */
  proof_id: UlidSchema.nullable().optional(),
});
const checklistResultPair = appendPair(checklistResultFields);
const answered = (v: {
  pass?: boolean | null;
  text?: string | null;
  value?: number | null;
  blob_sha?: string | null;
}) => v.pass != null || v.text != null || v.value != null || v.blob_sha != null;
const answeredMessage = {
  message: "an answer needs pass, text, value or blob_sha",
  path: ["pass"],
};
export const ChecklistResultAppendSchema = checklistResultPair.append.refine(
  answered,
  answeredMessage,
);
export const ChecklistResultRetractSchema = checklistResultPair.retract.refine(
  answered,
  answeredMessage,
);
export type ChecklistResultAppend = z.infer<typeof ChecklistResultAppendSchema>;
type ChecklistResultRow = typeof checklist_result.$inferInsert;
type _CrOk = Assert<Extends<ChecklistResultAppend, ChecklistResultRow>>;
type _CrKeys = Assert<SameKeys<ChecklistResultAppend, ChecklistResultRow>>;
