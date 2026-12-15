// From template… on the new work order form (contracts §77.2) as a pure function: the form's
// values after picking a template. The rule is §53's «follow while nothing was typed»: a field the
// person typed or picked keeps their value; every other field takes the template's value, or the
// form's starting value when the template has none (so picking a second template leaves nothing
// of the first behind). A procedure, team, category or asset the template names that this work
// order may not take here (deleted, inactive, of another site, not on this device) is left out
// with a note; a custom value is filled only into a live work-order field of its key whose kind
// it fits, else left out with a note too. The label scan it asks for (§96.4) is the planner's: it
// fills the form of a manager at the site; anyone else's form keeps its own, with a note.

import { valueFitsKind } from "@lkup/schema";
import { type CustomDraft, type CustomFieldDef, draftOf } from "./custom-fields.ts";
import { estimateText } from "./timer.ts";
import type { WoFormValues } from "./wo-form.ts";
import type { TemplateRow } from "./wo-templates.ts";

/** The form fields a template fills. */
export const TEMPLATE_FIELDS = [
  "title",
  "description",
  "type",
  "priority",
  "category_id",
  "procedure_id",
  "estimate",
  "team_id",
  "asset_id",
] as const satisfies ReadonlyArray<keyof WoFormValues>;

export type TemplateField = (typeof TEMPLATE_FIELDS)[number];

/** Something the template names that the form left out: a field, or a custom field's label. */
export type TemplateDrop =
  | {
      kind: "field";
      field: "category_id" | "procedure_id" | "team_id" | "asset_id" | "require_scan";
    }
  | { kind: "custom"; label: string };

export interface TemplateFillInput {
  /** The form as it is now. */
  values: WoFormValues;
  /** The form as it opened (empty, or a follow-up's prefill). */
  initial: WoFormValues;
  /** The fields the person typed or picked since the form opened. */
  typed: ReadonlySet<keyof WoFormValues>;
  /** The custom drafts now and as they opened, by definition id, and the ones the person typed. */
  custom: Readonly<Record<string, CustomDraft>>;
  customInitial: Readonly<Record<string, CustomDraft>>;
  customTyped: ReadonlySet<string>;
}

export interface TemplateFillContext {
  /** The live work-order custom field definitions the form shows. */
  defs: readonly CustomFieldDef[];
  /** Whether a work order of the form's site may take these here. */
  procedureFits(id: string): boolean;
  teamFits(id: string): boolean;
  categoryFits(id: string): boolean;
  assetFits(id: string): boolean;
  /**
   * Contracts §96.4, §89: may this person ask for a label scan here (a manager and up at the
   * site)? The authority refuses `require_scan` on anyone else's create.
   */
  mayAskScan: boolean;
}

export interface TemplateFill {
  values: WoFormValues;
  custom: Record<string, CustomDraft>;
  dropped: TemplateDrop[];
}

/** The template's value for a form field as the input holds it; null = the template has none. */
function templateValue(t: TemplateRow, field: TemplateField): string | null {
  switch (field) {
    case "estimate":
      return t.estimate_min === null ? null : estimateText(t.estimate_min);
    case "title":
    case "description":
      return t[field] === null || t[field] === "" ? null : t[field];
    default:
      return t[field];
  }
}

/** The form after picking `template` (contracts §77.2). */
export function fillFromTemplate(
  template: TemplateRow,
  input: TemplateFillInput,
  ctx: TemplateFillContext,
): TemplateFill {
  const values: WoFormValues = { ...input.values };
  // Every filled field is a string input; `type` and `priority` take the template's enum values.
  const out = values as unknown as Record<TemplateField, string>;
  const dropped: TemplateDrop[] = [];
  const fits: Partial<Record<TemplateField, (id: string) => boolean>> = {
    category_id: ctx.categoryFits,
    procedure_id: ctx.procedureFits,
    team_id: ctx.teamFits,
    asset_id: ctx.assetFits,
  };
  for (const field of TEMPLATE_FIELDS) {
    if (input.typed.has(field)) continue;
    const value = templateValue(template, field);
    const fit = fits[field];
    if (value !== null && fit && !fit(value)) {
      dropped.push({
        kind: "field",
        field: field as Extract<TemplateDrop, { kind: "field" }>["field"],
      });
      out[field] = input.initial[field];
      continue;
    }
    out[field] = value ?? input.initial[field];
  }
  if (!input.typed.has("require_scan")) {
    const scan = template.require_scan;
    if (scan !== null && !ctx.mayAskScan) {
      dropped.push({ kind: "field", field: "require_scan" });
      values.require_scan = input.initial.require_scan;
    } else {
      values.require_scan = scan ?? input.initial.require_scan;
    }
  }
  const custom: Record<string, CustomDraft> = { ...input.custom };
  for (const def of ctx.defs) {
    if (input.customTyped.has(def.id)) continue;
    const hasValue = Object.hasOwn(template.custom_values, def.key);
    const value = hasValue ? template.custom_values[def.key] : undefined;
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
