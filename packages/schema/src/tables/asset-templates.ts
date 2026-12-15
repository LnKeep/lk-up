import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { category } from "./categories.ts";
import { editableColumns, id } from "./common.ts";
import { ASSET_KINDS, CRITICALITIES, site, vendor } from "./core.ts";
import type { CustomValue } from "./custom-fields.ts";
import type { PM_INTERVAL_UNITS, PM_SCHEDULE_MODES } from "./pm.ts";
import type { PRIORITIES } from "./work.ts";

/** Longest asset template name (contracts §85.1; the same as a work order template's). */
export const ASSET_TEMPLATE_NAME_MAX = 80;
/** Most PM lines an asset template carries (contracts §85.1). */
export const ASSET_TEMPLATE_PM_MAX = 20;
/** Most bill-of-materials lines an asset template carries (contracts §85.1). */
export const ASSET_TEMPLATE_BOM_MAX = 200;
/** Most custom values an asset template carries (one per asset field definition). */
export const ASSET_TEMPLATE_CUSTOM_VALUES_MAX = 100;

/**
 * One PM line of an asset template (contracts §85.1): the `PmForm` fields a new asset's schedule
 * takes — title, description, priority, the rule, procedure, estimate, team. The rule is a
 * calendar (`mode` fixed or floating: every `interval_count` `interval_unit`, the work order
 * `lead_days` early) or a meter (`mode: "meter"`): by the meter's *kind* — a counter of
 * `meter_name` and `meter_unit` on the new asset (made with it when it has none), every
 * `meter_interval`, the work order `meter_lead` early. No assignee (people are a site's) and no
 * dates: the first due date is the line's rule counted from the day the asset is created.
 */
export interface AssetTemplatePmLine {
  title: string;
  description?: string | null;
  priority?: (typeof PRIORITIES)[number] | null;
  mode: (typeof PM_SCHEDULE_MODES)[number];
  interval_count?: number | null;
  interval_unit?: (typeof PM_INTERVAL_UNITS)[number] | null;
  lead_days?: number | null;
  meter_name?: string | null;
  meter_unit?: string | null;
  meter_interval?: number | null;
  meter_lead?: number | null;
  procedure_id?: string | null;
  estimate_min?: number | null;
  team_id?: string | null;
}

/** One bill-of-materials line of an asset template (contracts §85.1, §80): a part and its quantity. */
export interface AssetTemplateBomLine {
  part_id: string;
  qty: number;
}

/**
 * An asset template (plan 6.1 П2; contracts §85, migration `0035_asset_templates`): the defaults a
 * new asset is filled with — kind, category, manufacturer, model, criticality, vendor (§96.2) and
 * custom values —
 * and what is made with it: one `pm_schedule` per PM line and one `part_compatibility` with a
 * quantity per BOM line. Reference data under §68.3: `site_id` null = the whole organization. Read
 * and written like a work order template (§77): a viewer or technician and up at the template's
 * site, an org-wide one everywhere, operators never; written by a manager at the site, an org-wide
 * one by a manager of any site. `name` is unique among the live asset templates of one scope, any
 * case (`asset_template_name_taken`); an org-wide template names only org-wide procedures, teams
 * and parts, a site's one things of its site or org-wide ones (`asset_template_out_of_scope`).
 * Nothing links an asset to its template: editing the template never changes assets made from it.
 * Every default is nullable (null = the form keeps its own).
 */
export const asset_template = sqliteTable(
  "asset_template",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    name: text("name").notNull(),
    kind: text("kind", { enum: ASSET_KINDS }),
    category_id: text("category_id").references(() => category.id),
    manufacturer: text("manufacturer"),
    model: text("model"),
    criticality: text("criticality", { enum: CRITICALITIES }),
    /**
     * The vendor a new asset takes (contracts §96.2, §84; migration `0042_tails`): a vendor of the
     * template's site or an org-wide one, an org-wide template only an org-wide vendor
     * (`asset_template_out_of_scope`).
     */
    vendor_id: text("vendor_id").references(() => vendor.id),
    /**
     * The expected life a new asset takes, whole months 1–1200 (contracts §102.1; migration
     * `asset_value_floor_plans`); copied by the fill rule like the other defaults.
     */
    expected_life_months: integer("expected_life_months"),
    /** An asset custom field's key → its value. */
    custom_values: text("custom_values", { mode: "json" }).$type<Record<string, CustomValue>>(),
    /** At most 20 PM lines, in order. */
    pm: text("pm", { mode: "json" }).$type<AssetTemplatePmLine[]>(),
    /** At most 200 BOM lines, one per part. */
    bom: text("bom", { mode: "json" }).$type<AssetTemplateBomLine[]>(),
    ...editableColumns(),
  },
  (t) => [index("asset_template_site_idx").on(t.site_id)],
);
