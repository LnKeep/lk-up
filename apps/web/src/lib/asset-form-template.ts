// From template… on the new asset form (contracts §85.2) as a pure function: the form's values
// after picking an asset template — §77's fill rule (`wo-form-template.ts`), «follow while nothing
// was typed»: a field the person typed or picked since the form opened keeps their value; every
// other field takes the template's value, or the form's starting value when the template has none
// (so picking a second template leaves nothing of the first). A category that is not a live asset
// category here, or a vendor (§96.2) that is not a live vendor of the form's site or org-wide, is
// left out with a note; a custom value fills only a live asset field of its key
// whose kind it fits, else it is left out with a note too. The expected life (contracts §102.1)
// follows the same rule. The name, code, site, location, parent, status, serial and the purchase
// cost and day are never a template's.

import { type AssetKind, type Criticality, valueFitsKind } from "@lkup/schema";
import type { AssetTemplateRow } from "./asset-templates.ts";
import { type CustomDraft, type CustomFieldDef, draftOf } from "./custom-fields.ts";

/** The asset form fields a template fills. */
export const ASSET_TEMPLATE_FIELDS = [
  "kind",
  "category_id",
  "manufacturer",
  "model",
  "criticality",
  "vendor_id",
] as const;

export type AssetTemplateField = (typeof ASSET_TEMPLATE_FIELDS)[number];

/** The part of the asset form a template fills, as the inputs hold it. */
export interface AssetTemplateFillable {
  kind: AssetKind;
  category_id: string;
  manufacturer: string;
  model: string;
  criticality: Criticality | "";
  /** Contracts §96.2: a vendor id or empty. */
  vendor_id: string;
}

/** Contracts §102.1: a form that also holds the expected life in months as typed, or empty. */
type WithLife = { expected_life_months?: string };

/** Something the template names that the form left out: the category, the vendor or a custom field. */
export type AssetTemplateDrop =
  | { kind: "category" }
  | { kind: "vendor" }
  | { kind: "custom"; label: string };

export interface AssetFillInput<V extends AssetTemplateFillable> {
  /** The form as it is now. */
  values: V;
  /** The form as it opened. */
  initial: V;
  /** The fields the person typed or picked since the form opened. */
  typed: ReadonlySet<string>;
  /** The custom drafts now and as they opened, by definition id, and the ones the person typed. */
  custom: Readonly<Record<string, CustomDraft>>;
  customInitial: Readonly<Record<string, CustomDraft>>;
  customTyped: ReadonlySet<string>;
}

export interface AssetFillContext {
  /** The live asset custom field definitions the form shows. */
  defs: readonly CustomFieldDef[];
  /** Whether the category is a live asset category here. */
  categoryFits(id: string): boolean;
  /** Whether the vendor is a live vendor of the form's site or an org-wide one (§96.2). */
  vendorFits(id: string): boolean;
}

export interface AssetFill<V extends AssetTemplateFillable> {
  values: V;
  custom: Record<string, CustomDraft>;
  dropped: AssetTemplateDrop[];
}

/** The template's value for a form field as the input holds it; null = the template has none. */
function templateValue(t: AssetTemplateRow, field: AssetTemplateField): string | null {
  const v = t[field];
  return v === null || v === "" ? null : v;
}

/** The form after picking `template` (contracts §85.2). */
export function fillAssetFromTemplate<V extends AssetTemplateFillable>(
  template: AssetTemplateRow,
  input: AssetFillInput<V>,
  ctx: AssetFillContext,
): AssetFill<V> {
  const values: V = { ...input.values };
  const out = values as unknown as Record<AssetTemplateField, string>;
  const start = input.initial as unknown as Record<AssetTemplateField, string>;
  const dropped: AssetTemplateDrop[] = [];
  for (const field of ASSET_TEMPLATE_FIELDS) {
    if (input.typed.has(field)) continue;
    const value = templateValue(template, field);
    if (field === "category_id" && value !== null && !ctx.categoryFits(value)) {
      dropped.push({ kind: "category" });
      out[field] = start[field];
      continue;
    }
    if (field === "vendor_id" && value !== null && !ctx.vendorFits(value)) {
      dropped.push({ kind: "vendor" });
      out[field] = start[field];
      continue;
    }
    out[field] = value ?? start[field];
  }
  // Contracts §102.1: the expected life, by the same rule, on a form that has the field.
  if ("expected_life_months" in values && !input.typed.has("expected_life_months")) {
    (values as WithLife).expected_life_months =
      typeof template.expected_life_months === "number"
        ? String(template.expected_life_months)
        : ((input.initial as WithLife).expected_life_months ?? "");
  }
  const custom: Record<string, CustomDraft> = { ...input.custom };
  for (const def of ctx.defs) {
    if (input.customTyped.has(def.id)) continue;
    const value = Object.hasOwn(template.custom_values, def.key)
      ? template.custom_values[def.key]
      : undefined;
    if (value === undefined || value === null) {
      custom[def.id] = input.customInitial[def.id] ?? "";
      continue;
    }
    if (!valueFitsKind(def.kind, def.options, value)) {
      dropped.push({ kind: "custom", label: def.label });
      custom[def.id] = input.customInitial[def.id] ?? "";
      continue;
    }
    custom[def.id] = draftOf(def, value);
  }
  return { values, custom, dropped };
}
