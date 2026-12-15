import { z } from "zod";
import {
  CUSTOM_FIELD_KEY_RE,
  CUSTOM_FIELD_LABEL_MAX,
  CUSTOM_FIELD_OPTION_MAX,
  CUSTOM_FIELD_OPTIONS_MAX,
  CUSTOM_VALUE_TEXT_MAX,
  type custom_field_def,
  type custom_field_value,
} from "../tables/custom-fields.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";
import { CustomFieldEntitySchema, CustomFieldKindSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// custom_field_def (contracts §41) -----------------------------------------------------------

/** A key: `[a-z0-9_]{1,40}`, made from the label by `customFieldKey`. */
export const CustomFieldKeySchema = z
  .string()
  .regex(CUSTOM_FIELD_KEY_RE, "expected a key of lower-case letters, digits and _ (1–40)");

export const CustomFieldLabelSchema = z.string().trim().min(1).max(CUSTOM_FIELD_LABEL_MAX);

/** The options of a `select` field: 1–50 distinct, non-blank strings. */
export const CustomFieldOptionsSchema = z
  .array(z.string().trim().min(1).max(CUSTOM_FIELD_OPTION_MAX))
  .min(1)
  .max(CUSTOM_FIELD_OPTIONS_MAX)
  .refine((options) => new Set(options).size === options.length, {
    message: "options must be distinct",
  });

/**
 * Create payload. Whether a `select` has options, whether `required_on_close` sits on a
 * work-order field and `on_report` / `required` on a request field are the authority's
 * (`custom_field_options`, `custom_field_required_scope`, `custom_field_request_scope`): an update
 * may carry `kind` or a flag alone.
 */
export const CustomFieldDefInsertSchema = z
  .object({
    ...editableCreateBase,
    entity: CustomFieldEntitySchema,
    key: CustomFieldKeySchema,
    label: CustomFieldLabelSchema,
    kind: CustomFieldKindSchema,
    options: CustomFieldOptionsSchema.nullable().optional(),
    required_on_close: z.boolean().default(false),
    position: z.number().int().min(0).max(1_000_000).default(0),
    // Contracts §65.2: request fields only (the authority's `custom_field_request_scope`).
    on_report: z.boolean().default(false),
    required: z.boolean().default(false),
  })
  .strict();
export const CustomFieldDefUpdateSchema = updateOf(CustomFieldDefInsertSchema).strict();
export type CustomFieldDefInsert = z.infer<typeof CustomFieldDefInsertSchema>;
export type CustomFieldDefUpdate = z.infer<typeof CustomFieldDefUpdateSchema>;
type DefRow = typeof custom_field_def.$inferInsert;
type _DefOk = Assert<Extends<CustomFieldDefInsert, DefRow>>;
type _DefKeys = Assert<SameKeys<CustomFieldDefInsert, Omit<DefRow, SyncColumns>>>;

// custom_field_value ---------------------------------------------------------------------------

/** A value: a string, a finite number (a date is unix ms), a boolean, or null (empty). */
export const CustomValueSchema = z.union([
  z.string().max(CUSTOM_VALUE_TEXT_MAX),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

/**
 * Create payload. `site_id` is the parent's (`custom_value_site_mismatch`), the value fits the
 * definition's kind (`custom_value_kind`) and is the only live one of its record and definition
 * (`duplicate_value`) — all on the authority.
 */
export const CustomFieldValueInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    entity: CustomFieldEntitySchema,
    entity_id: UlidSchema,
    def_id: UlidSchema,
    value: CustomValueSchema.optional(),
  })
  .strict();
export const CustomFieldValueUpdateSchema = updateOf(CustomFieldValueInsertSchema).strict();
export type CustomFieldValueInsert = z.infer<typeof CustomFieldValueInsertSchema>;
export type CustomFieldValueUpdate = z.infer<typeof CustomFieldValueUpdateSchema>;
type ValueRow = typeof custom_field_value.$inferInsert;
type _ValueOk = Assert<Extends<CustomFieldValueInsert, ValueRow>>;
type _ValueKeys = Assert<SameKeys<CustomFieldValueInsert, Omit<ValueRow, SyncColumns>>>;
