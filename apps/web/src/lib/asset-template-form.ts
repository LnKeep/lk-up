// Settings → Asset templates, the form (contracts §85.2) as pure functions: the inputs (strings,
// `""` = none) ↔ the template's fields — the asset defaults, the custom values by key, the PM lines
// (a calendar rule or a counter by name and unit; the `PmForm` fields but the assignee and dates)
// and the BOM lines (a part and its quantity, §80's whole-number rule for count units) — the checks
// before the schema, and the patch an edit sends (only the changed fields).

import {
  ASSET_TEMPLATE_BOM_MAX,
  ASSET_TEMPLATE_NAME_MAX,
  ASSET_TEMPLATE_PM_MAX,
  type AssetKind,
  type AssetTemplatePmLine,
  type Criticality,
  type CustomValue,
  PM_INTERVAL_MAX,
  PM_LEAD_DAYS_DEFAULT,
  PM_LEAD_DAYS_MAX,
  type PmIntervalUnit,
  type PmMode,
  type Priority,
  UNIT_MAX,
} from "@lkup/schema";
import type { Payload } from "@lkup/sync";
import { type AssetTemplateRow, stableJson } from "./asset-templates.ts";
import { parseLifeMonths } from "./asset-value.ts";
import {
  type CustomDraft,
  type CustomFieldDef,
  type DraftProblem,
  draftOf,
  valueFromDraft,
} from "./custom-fields.ts";
import { parseQuantity, type QuantityProblem } from "./parts.tsx";
import { formatAmount, parseAmount } from "./pm-meter.ts";
import { estimateText, parseEstimate } from "./timer.ts";
import { type TemplateNameProblem, templateNameProblem } from "./wo-templates.ts";

/** One PM line as the inputs hold it. */
export interface PmLineDraft {
  /** Stable within the form (React keys, problems). */
  key: string;
  title: string;
  description: string;
  priority: Priority | "";
  rule: "calendar" | "meter";
  interval_count: string;
  interval_unit: PmIntervalUnit;
  mode: PmMode;
  lead_days: string;
  meter_name: string;
  meter_unit: string;
  meter_interval: string;
  meter_lead: string;
  procedure_id: string;
  team_id: string;
  /** `h:mm` or minutes. */
  estimate: string;
}

/** One BOM line as the inputs hold it. */
export interface BomLineDraft {
  part_id: string;
  qty: string;
}

export interface AssetTemplateFormValues {
  name: string;
  /** Null = all sites. */
  site_id: string | null;
  kind: AssetKind | "";
  category_id: string;
  manufacturer: string;
  model: string;
  criticality: Criticality | "";
  /** Contracts §96.2: a vendor id or empty. */
  vendor_id: string;
  /** Contracts §102.1: the expected life in whole months as typed, or empty. */
  expected_life_months?: string;
  /** Drafts of the live asset custom fields, by definition id. */
  custom: Record<string, CustomDraft>;
  pm: PmLineDraft[];
  bom: BomLineDraft[];
}

export function newPmLineDraft(key: string): PmLineDraft {
  return {
    key,
    title: "",
    description: "",
    priority: "",
    rule: "calendar",
    interval_count: "1",
    interval_unit: "month",
    mode: "fixed",
    lead_days: String(PM_LEAD_DAYS_DEFAULT),
    meter_name: "",
    meter_unit: "",
    meter_interval: "",
    meter_lead: "0",
    procedure_id: "",
    team_id: "",
    estimate: "",
  };
}

export function pmLineDraftOf(line: AssetTemplatePmLine, key: string): PmLineDraft {
  const meter = line.mode === "meter";
  return {
    ...newPmLineDraft(key),
    title: line.title,
    description: line.description ?? "",
    priority: line.priority ?? "",
    rule: meter ? "meter" : "calendar",
    interval_count: meter ? "1" : String(line.interval_count ?? 1),
    interval_unit: meter ? "month" : (line.interval_unit ?? "month"),
    mode: line.mode === "floating" ? "floating" : "fixed",
    lead_days: meter
      ? String(PM_LEAD_DAYS_DEFAULT)
      : String(line.lead_days ?? PM_LEAD_DAYS_DEFAULT),
    meter_name: line.meter_name ?? "",
    meter_unit: line.meter_unit ?? "",
    meter_interval: line.meter_interval ? formatAmount(line.meter_interval) : "",
    meter_lead: formatAmount(line.meter_lead ?? 0),
    procedure_id: line.procedure_id ?? "",
    team_id: line.team_id ?? "",
    estimate: estimateText(line.estimate_min ?? null),
  };
}

export function emptyAssetTemplateForm(
  scope: string | null,
  defs: readonly CustomFieldDef[],
): AssetTemplateFormValues {
  return {
    name: "",
    site_id: scope,
    kind: "",
    category_id: "",
    manufacturer: "",
    model: "",
    criticality: "",
    vendor_id: "",
    expected_life_months: "",
    custom: Object.fromEntries(defs.map((d) => [d.id, ""])),
    pm: [],
    bom: [],
  };
}

/** The form prefilled from a template; a custom value fills its key's live field of its kind. */
export function formFromAssetTemplate(
  row: AssetTemplateRow,
  defs: readonly CustomFieldDef[],
): AssetTemplateFormValues {
  const custom: Record<string, CustomDraft> = {};
  for (const def of defs) {
    const value = Object.hasOwn(row.custom_values, def.key)
      ? row.custom_values[def.key]
      : undefined;
    custom[def.id] = draftOf(def, value ?? undefined);
  }
  return {
    name: row.name,
    site_id: row.site_id,
    kind: row.kind ?? "",
    category_id: row.category_id ?? "",
    manufacturer: row.manufacturer ?? "",
    model: row.model ?? "",
    criticality: row.criticality ?? "",
    vendor_id: row.vendor_id ?? "",
    expected_life_months:
      typeof row.expected_life_months === "number" ? String(row.expected_life_months) : "",
    custom,
    pm: row.pm.map((line, i) => pmLineDraftOf(line, `pm-${i}`)),
    bom: row.bom.map((line) => ({ part_id: line.part_id, qty: formatAmount(line.qty) })),
  };
}

export type PmLineProblem =
  | "title_required"
  | "title_too_long"
  | "interval_invalid"
  | "lead_invalid"
  | "meter_name_required"
  | "meter_unit_invalid"
  | "meter_interval_invalid"
  | "meter_lead_invalid"
  | "estimate_invalid";

export type AssetTemplateFormProblem =
  | TemplateNameProblem
  | "text_too_long"
  | "too_many_pm"
  | "too_many_bom"
  // contracts §102.1: not a whole number of months 1–1200
  | "life_invalid";

export interface AssetTemplateFormCheck {
  /** The full payload (every default, null when empty) when the form passes. */
  payload: Payload | null;
  problems: Partial<
    Record<
      "name" | "manufacturer" | "model" | "pm" | "bom" | "expected_life_months",
      AssetTemplateFormProblem
    >
  >;
  custom: Record<string, DraftProblem>;
  /** By PM line key. */
  pm: Record<string, PmLineProblem>;
  /** By part id. */
  bom: Record<string, QuantityProblem>;
}

const TEXT_MAX = 200;

/** One PM line checked and turned into the template's line; a problem when it cannot be. */
export function pmLineOf(d: PmLineDraft): AssetTemplatePmLine | PmLineProblem {
  const title = d.title.trim();
  if (title === "") return "title_required";
  if (title.length > TEXT_MAX) return "title_too_long";
  const estimate = parseEstimate(d.estimate);
  if (estimate === undefined) return "estimate_invalid";
  const line: AssetTemplatePmLine = { title, mode: "fixed" };
  const description = d.description.trim();
  if (description !== "") line.description = description;
  if (d.priority !== "") line.priority = d.priority;
  if (d.procedure_id !== "") line.procedure_id = d.procedure_id;
  if (d.team_id !== "") line.team_id = d.team_id;
  if (typeof estimate === "number") line.estimate_min = estimate;
  if (d.rule === "meter") {
    const name = d.meter_name.trim();
    const unit = d.meter_unit.trim();
    if (name === "") return "meter_name_required";
    if (name.length > TEXT_MAX) return "title_too_long";
    if (unit === "" || unit.length > UNIT_MAX) return "meter_unit_invalid";
    const interval = parseAmount(d.meter_interval);
    if (interval === null || interval <= 0) return "meter_interval_invalid";
    const lead = d.meter_lead.trim() === "" ? 0 : parseAmount(d.meter_lead);
    if (lead === null || lead < 0) return "meter_lead_invalid";
    line.mode = "meter";
    line.meter_name = name;
    line.meter_unit = unit;
    line.meter_interval = interval;
    if (lead > 0) line.meter_lead = lead;
    return line;
  }
  const count = Number(d.interval_count.trim());
  if (!Number.isInteger(count) || count < 1 || count > PM_INTERVAL_MAX) return "interval_invalid";
  const lead = Number(d.lead_days.trim() === "" ? PM_LEAD_DAYS_DEFAULT : d.lead_days.trim());
  if (!Number.isInteger(lead) || lead < 0 || lead > PM_LEAD_DAYS_MAX) return "lead_invalid";
  line.mode = d.mode;
  line.interval_count = count;
  line.interval_unit = d.interval_unit;
  line.lead_days = lead;
  return line;
}

/**
 * The form checked and turned into the template's fields: every default (null when empty), the
 * custom values by key (empty ones left out; values of keys the form does not show — a definition
 * removed since — kept from `keep`), the PM lines and the BOM lines (a part's quantity by its
 * unit; null lists when empty).
 */
export function checkAssetTemplateForm(
  values: AssetTemplateFormValues,
  ctx: {
    defs: readonly CustomFieldDef[];
    templates: readonly AssetTemplateRow[];
    self: string | null;
    keep?: Readonly<Record<string, CustomValue>>;
    /** A part's unit (`pc` when the part is not on this device). */
    partUnit(partId: string): string;
  },
): AssetTemplateFormCheck {
  const problems: AssetTemplateFormCheck["problems"] = {};
  const name = values.name.trim().replace(/\s+/g, " ");
  const nameProblem = templateNameProblem(name, ctx.templates, values.site_id, ctx.self);
  if (nameProblem) problems.name = nameProblem;
  const manufacturer = values.manufacturer.trim();
  if (manufacturer.length > TEXT_MAX) problems.manufacturer = "text_too_long";
  const model = values.model.trim();
  if (model.length > TEXT_MAX) problems.model = "text_too_long";
  const life = parseLifeMonths(values.expected_life_months ?? "");
  if ("problem" in life) problems.expected_life_months = "life_invalid";
  if (values.pm.length > ASSET_TEMPLATE_PM_MAX) problems.pm = "too_many_pm";
  if (values.bom.length > ASSET_TEMPLATE_BOM_MAX) problems.bom = "too_many_bom";
  const customProblems: Record<string, DraftProblem> = {};
  const shown = new Set(ctx.defs.map((d) => d.key));
  const custom: Record<string, CustomValue> = {};
  for (const [key, value] of Object.entries(ctx.keep ?? {})) {
    if (!shown.has(key)) custom[key] = value;
  }
  for (const def of ctx.defs) {
    const parsed = valueFromDraft(def, values.custom[def.id] ?? "");
    if (!parsed.ok) {
      customProblems[def.id] = parsed.problem;
      continue;
    }
    if (parsed.value === null || parsed.value === "" || parsed.value === false) continue;
    custom[def.key] = parsed.value;
  }
  const pmProblems: Record<string, PmLineProblem> = {};
  const pm: AssetTemplatePmLine[] = [];
  for (const draft of values.pm) {
    const line = pmLineOf(draft);
    if (typeof line === "string") pmProblems[draft.key] = line;
    else pm.push(line);
  }
  const bomProblems: Record<string, QuantityProblem> = {};
  const bom: Array<{ part_id: string; qty: number }> = [];
  for (const draft of values.bom) {
    const parsed = parseQuantity(draft.qty, ctx.partUnit(draft.part_id));
    if ("problem" in parsed) bomProblems[draft.part_id] = parsed.problem;
    else bom.push({ part_id: draft.part_id, qty: parsed.qty });
  }
  const failed =
    Object.keys(problems).length > 0 ||
    Object.keys(customProblems).length > 0 ||
    Object.keys(pmProblems).length > 0 ||
    Object.keys(bomProblems).length > 0;
  const check = { problems, custom: customProblems, pm: pmProblems, bom: bomProblems };
  if (failed) return { payload: null, ...check };
  const orNull = (v: string) => (v.trim() === "" ? null : v.trim());
  const payload: Payload = {
    name,
    site_id: values.site_id,
    kind: values.kind === "" ? null : values.kind,
    category_id: orNull(values.category_id),
    manufacturer: orNull(manufacturer),
    model: orNull(model),
    criticality: values.criticality === "" ? null : values.criticality,
    vendor_id: orNull(values.vendor_id),
    expected_life_months: "value" in life ? life.value : null,
    custom_values: Object.keys(custom).length > 0 ? custom : null,
    pm: pm.length > 0 ? pm : null,
    bom: bom.length > 0 ? bom : null,
  };
  return { payload, ...check };
}

/** A template row as the payload the form makes of it (what `assetTemplatePatch` compares with). */
export function assetTemplatePayloadOf(row: AssetTemplateRow): Payload {
  return {
    name: row.name,
    site_id: row.site_id,
    kind: row.kind,
    category_id: row.category_id,
    manufacturer: row.manufacturer,
    model: row.model,
    criticality: row.criticality,
    vendor_id: row.vendor_id,
    expected_life_months: row.expected_life_months ?? null,
    custom_values: Object.keys(row.custom_values).length > 0 ? row.custom_values : null,
    pm: row.pm.length > 0 ? row.pm : null,
    bom: row.bom.length > 0 ? row.bom : null,
  };
}

/** The update an edit sends: only the fields whose value changed (lists compared as JSON). */
export function assetTemplatePatch(before: Payload, after: Payload): Payload {
  const patch: Payload = {};
  for (const [key, value] of Object.entries(after)) {
    if (stableJson(before[key]) !== stableJson(value)) patch[key] = value;
  }
  return patch;
}

export { ASSET_TEMPLATE_NAME_MAX };
