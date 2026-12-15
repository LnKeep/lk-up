import { z } from "zod";
import {
  ASSET_TEMPLATE_BOM_MAX,
  ASSET_TEMPLATE_CUSTOM_VALUES_MAX,
  ASSET_TEMPLATE_NAME_MAX,
  ASSET_TEMPLATE_PM_MAX,
  type asset_template,
} from "../tables/asset-templates.ts";
import { PM_INTERVAL_MAX, PM_LEAD_DAYS_MAX } from "../tables/pm.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, LongText, ShortText, UlidSchema, updateOf } from "./common.ts";
import { ExpectedLifeSchema } from "./core.ts";
import { CustomFieldKeySchema, CustomValueSchema } from "./custom-fields.ts";
import {
  AssetKindSchema,
  CriticalitySchema,
  PmIntervalUnitSchema,
  PmScheduleModeSchema,
  PrioritySchema,
} from "./enums.ts";
import { EstimateMinSchema } from "./labor.ts";
import { UnitSchema } from "./pm.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// asset_template (contracts §85) --------------------------------------------------------------

export const AssetTemplateNameSchema = z.string().trim().min(1).max(ASSET_TEMPLATE_NAME_MAX);

const isSet = (v: unknown) => v !== undefined && v !== null;

/**
 * One PM line (contracts §85.1): a calendar rule (`fixed` / `floating`: an interval of 1–365 units
 * and no meter fields) or a meter rule (`meter`: a counter's name and unit, an interval > 0 and no
 * calendar fields).
 */
export const AssetTemplatePmLineSchema = z
  .object({
    title: ShortText,
    description: LongText.nullable().optional(),
    priority: PrioritySchema.nullable().optional(),
    mode: PmScheduleModeSchema,
    interval_count: z.number().int().min(1).max(PM_INTERVAL_MAX).nullable().optional(),
    interval_unit: PmIntervalUnitSchema.nullable().optional(),
    lead_days: z.number().int().min(0).max(PM_LEAD_DAYS_MAX).nullable().optional(),
    meter_name: ShortText.nullable().optional(),
    meter_unit: UnitSchema.nullable().optional(),
    meter_interval: z.number().finite().positive().nullable().optional(),
    meter_lead: z.number().finite().min(0).nullable().optional(),
    procedure_id: UlidSchema.nullable().optional(),
    estimate_min: EstimateMinSchema.nullable().optional(),
    team_id: UlidSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (l) =>
      l.mode === "meter"
        ? isSet(l.meter_name) &&
          isSet(l.meter_unit) &&
          isSet(l.meter_interval) &&
          !isSet(l.interval_count) &&
          !isSet(l.interval_unit) &&
          !isSet(l.lead_days)
        : isSet(l.interval_count) &&
          isSet(l.interval_unit) &&
          !isSet(l.meter_name) &&
          !isSet(l.meter_unit) &&
          !isSet(l.meter_interval) &&
          !isSet(l.meter_lead),
    { message: "pm_line_invalid: a calendar line has an interval, a meter line a counter" },
  );

/** One BOM line (contracts §85.1, §80.1): a part and a positive quantity. */
export const AssetTemplateBomLineSchema = z
  .object({ part_id: UlidSchema, qty: z.number().finite().positive() })
  .strict();

export const AssetTemplatePmSchema = z.array(AssetTemplatePmLineSchema).max(ASSET_TEMPLATE_PM_MAX);

/** The BOM lines: one per part (a second line of the same part would be `bom_duplicate`). */
export const AssetTemplateBomSchema = z
  .array(AssetTemplateBomLineSchema)
  .max(ASSET_TEMPLATE_BOM_MAX)
  .refine((lines) => new Set(lines.map((l) => l.part_id)).size === lines.length, {
    message: "bom_duplicate: one line per part",
  });

/** A template's custom values: an asset field key → its value, at most 100 keys. */
export const AssetTemplateCustomValuesSchema = z
  .record(CustomFieldKeySchema, CustomValueSchema)
  .refine((v) => Object.keys(v).length <= ASSET_TEMPLATE_CUSTOM_VALUES_MAX, {
    message: `at most ${ASSET_TEMPLATE_CUSTOM_VALUES_MAX} custom values`,
  });

/**
 * Create payload of an asset template. Every default is optional (null = the form keeps its own);
 * the scope rules (`asset_template_out_of_scope`) and the unique name (`asset_template_name_taken`)
 * are the authority's.
 */
export const AssetTemplateInsertSchema = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    name: AssetTemplateNameSchema,
    kind: AssetKindSchema.nullable().optional(),
    category_id: UlidSchema.nullable().optional(),
    manufacturer: ShortText.nullable().optional(),
    model: ShortText.nullable().optional(),
    criticality: CriticalitySchema.nullable().optional(),
    /** Contracts §96.2: in scope like the template's other references. */
    vendor_id: UlidSchema.nullable().optional(),
    /** Contracts §102.1: the expected life a new asset takes, whole months 1–1200. */
    expected_life_months: ExpectedLifeSchema.nullable().optional(),
    custom_values: AssetTemplateCustomValuesSchema.nullable().optional(),
    pm: AssetTemplatePmSchema.nullable().optional(),
    bom: AssetTemplateBomSchema.nullable().optional(),
  })
  .strict();
export const AssetTemplateUpdateSchema = updateOf(AssetTemplateInsertSchema).strict();
export type AssetTemplateInsert = z.infer<typeof AssetTemplateInsertSchema>;
export type AssetTemplateUpdate = z.infer<typeof AssetTemplateUpdateSchema>;
type AssetTemplateRow = typeof asset_template.$inferInsert;
type _AssetTemplateOk = Assert<Extends<AssetTemplateInsert, AssetTemplateRow>>;
type _AssetTemplateKeys = Assert<
  SameKeys<AssetTemplateInsert, Omit<AssetTemplateRow, SyncColumns>>
>;
