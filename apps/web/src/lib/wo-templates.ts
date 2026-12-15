// Work order templates in the app (plan 6.1 П1; contracts §77): the `work_order_template` rows of
// the replica (a deleted one stays, so the work orders made from it keep its name), the templates
// a work order of a site may start from (live, of the whole organization or of that site), where
// this person may keep one, the name check the authority repeats (`template_name_taken`), what
// keeps a work order's template on its site (`template_out_of_scope`) and the template a work
// order card is saved as (Save as template…).

import {
  type Actor,
  type CustomValue,
  canWrite,
  PRIORITIES,
  type Priority,
  type RequireScan,
  requireScanOf,
  WO_TEMPLATE_NAME_MAX,
  WO_TYPES,
  type WoType,
} from "@lkup/schema";
import type { EditableState, Payload } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";
import {
  type CustomDraft,
  type CustomFieldDef,
  type CustomValueRow,
  type DraftProblem,
  draftOf,
  isCustomValue,
  valueFromDraft,
} from "./custom-fields.ts";
import { estimateText, parseEstimate } from "./timer.ts";

export interface TemplateRow {
  id: string;
  /** Null = the whole organization (contracts §68.3). */
  site_id: string | null;
  name: string;
  title: string | null;
  description: string | null;
  type: WoType | null;
  priority: Priority | null;
  category_id: string | null;
  procedure_id: string | null;
  estimate_min: number | null;
  team_id: string | null;
  asset_id: string | null;
  /** A work-order custom field's key → its value. */
  custom_values: Readonly<Record<string, CustomValue>>;
  /** Contracts §96.4: the label scan it asks for; null = the form's default (none). */
  require_scan: RequireScan | null;
  deleted: boolean;
}

function customValuesOf(value: unknown): Record<string, CustomValue> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, CustomValue> = {};
  for (const [key, v] of Object.entries(value)) if (isCustomValue(v)) out[key] = v;
  return out;
}

export function toTemplateRow(s: EditableState): TemplateRow {
  const f = s.fields;
  const type = f.type;
  const priority = f.priority;
  const estimate = f.estimate_min;
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    name: fieldString(s, "name") ?? "",
    title: fieldString(s, "title"),
    description: fieldString(s, "description"),
    type: (WO_TYPES as readonly unknown[]).includes(type) ? (type as WoType) : null,
    priority: (PRIORITIES as readonly unknown[]).includes(priority) ? (priority as Priority) : null,
    category_id: fieldString(s, "category_id"),
    procedure_id: fieldString(s, "procedure_id"),
    estimate_min:
      typeof estimate === "number" && Number.isInteger(estimate) && estimate > 0 ? estimate : null,
    team_id: fieldString(s, "team_id"),
    asset_id: fieldString(s, "asset_id"),
    custom_values: customValuesOf(f.custom_values),
    require_scan: scanOrNull(f.require_scan),
    deleted: f.deleted_at != null,
  };
}

/** A `require_scan` that asks for something, else null (`none` is the form's default). */
function scanOrNull(value: unknown): RequireScan | null {
  const r = requireScanOf(value);
  return r === "none" ? null : r;
}

export interface TemplateData {
  /** Every template the replica holds, deleted ones included, by name. */
  all: TemplateRow[];
  /** Live templates, by name. */
  live: TemplateRow[];
  byId: ReadonlyMap<string, TemplateRow>;
}

function byName(a: TemplateRow, b: TemplateRow): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function templateData(states: readonly EditableState[]): TemplateData {
  const all = states.map(toTemplateRow).sort(byName);
  return {
    all,
    live: all.filter((t) => !t.deleted),
    byId: new Map(all.map((t) => [t.id, t])),
  };
}

/** The templates of the replica (the read matrix decides which: §77.1). */
export function useTemplates(): TemplateData {
  const states = useReplica("work_order_template");
  return useMemo(
    () => templateData(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/** What scope and name checks read of a template (a work order's §77, an asset's §85). */
export type ScopedTemplate = Pick<TemplateRow, "id" | "site_id" | "name" | "deleted">;

/**
 * The live templates a new work order of `siteId` may start from (contracts §77.2; an asset's,
 * §85.2): org-wide ones and that site's, whose name holds every word of `query` (any case).
 */
export function templatesInScope<T extends ScopedTemplate>(
  templates: readonly T[],
  siteId: string,
  query = "",
): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return templates.filter((t) => {
    if (t.deleted || (t.site_id !== null && t.site_id !== siteId)) return false;
    const name = t.name.toLowerCase();
    return words.every((w) => name.includes(w));
  });
}

/** How a name compares (the authority's `templateNameKey`): trimmed, any case. */
export function templateNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type TemplateNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's `template_name_taken`; null when the name may be used. */
export function templateNameProblem(
  name: string,
  templates: readonly ScopedTemplate[],
  siteId: string | null,
  self: string | null,
): TemplateNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > WO_TEMPLATE_NAME_MAX) return "too_long";
  const key = templateNameKey(trimmed);
  const clash = templates.some(
    (t) => !t.deleted && t.id !== self && t.site_id === siteId && templateNameKey(t.name) === key,
  );
  return clash ? "taken" : null;
}

/** The scopes where this person may keep a template: null (org-wide) and site ids. */
export function templateScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "work_order_template", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "work_order_template", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person change (or delete) that template? */
export function mayEditTemplate(actor: Actor | null, template: TemplateRow): boolean {
  return (
    actor !== null &&
    canWrite(
      actor,
      "work_order_template",
      "update",
      { id: template.id, site_id: template.site_id },
      { name: template.name },
    ).ok
  );
}

/** May this person save a template of site `siteId` (Save as template… on a card)? */
export function maySaveTemplateAt(actor: Actor | null, siteId: string | null): boolean {
  return (
    actor !== null &&
    siteId !== null &&
    canWrite(actor, "work_order_template", "create", { site_id: siteId }).ok
  );
}

/** A record's site as the replica holds it: `undefined` when the record is not here or deleted. */
export type SiteOf = (
  entity: "procedure" | "team" | "asset",
  id: string,
) => string | null | undefined;

/** The fields that keep a template on its site (contracts §77.1, `template_out_of_scope`). */
export type ScopeField = "procedure_id" | "team_id" | "asset_id";

/**
 * Which of `fields`' things keep a template off scope `siteId` (null = all sites) — the web's copy
 * of the authority's `templateScopeProblem`: an org-wide template takes an org-wide procedure and
 * team and no asset; a site's template a procedure and team of the site or org-wide ones and an
 * asset of the site. A record this device does not hold is left to the authority.
 */
export function scopeBlockers(
  fields: Partial<Record<ScopeField, string | null>>,
  siteId: string | null,
  siteOf: SiteOf,
): ScopeField[] {
  const out: ScopeField[] = [];
  const pairs = [
    ["procedure_id", "procedure"],
    ["team_id", "team"],
    ["asset_id", "asset"],
  ] as const;
  for (const [column, entity] of pairs) {
    const id = fields[column];
    if (!id) continue;
    if (column === "asset_id" && siteId === null) {
      out.push(column);
      continue;
    }
    const site = siteOf(entity, id);
    if (site === undefined) continue;
    if (column === "asset_id" ? site !== siteId : site !== null && site !== siteId)
      out.push(column);
  }
  return out;
}

/** `SiteOf` over the replica's live procedures, teams and assets. */
export function useSiteOf(): SiteOf {
  const procedures = useReplica("procedure");
  const teams = useReplica("team");
  const assets = useReplica("asset");
  return useMemo(() => {
    const index = (states: readonly { cls: string }[]) => {
      const map = new Map<string, string | null>();
      for (const s of states as readonly EditableState[]) {
        if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
        map.set(s.entity_id, fieldString(s, "site_id"));
      }
      return map;
    };
    const maps = { procedure: index(procedures), team: index(teams), asset: index(assets) };
    return (entity, id) => maps[entity].get(id);
  }, [procedures, teams, assets]);
}

/** What Save as template… asks (contracts §77.3). */
export interface SaveAsTemplate {
  name: string;
  /** Null = all sites. */
  scope: string | null;
  /** «Include the asset» (a site's template only). */
  includeAsset: boolean;
}

/**
 * The `work_order_template` create payload a work order card is saved as (contracts §77.3): its
 * title, description, type, priority, category, procedure, estimate, team and the label scan it
 * asks for (§96.4), the asset only when
 * asked (and only on a site's template), and the values of its live custom fields by key. Things
 * this device holds as deleted are left out (a new record never points at history, §46); a site's
 * procedure or team is left out of an org-wide template (the dialog says so before).
 */
export function templateFromWorkOrder(
  fields: Readonly<Record<string, unknown>>,
  choice: SaveAsTemplate,
  ctx: {
    siteOf: SiteOf;
    /** Live work-order custom field definitions. */
    defs: readonly CustomFieldDef[];
    /** The work order's custom values by definition id. */
    values: ReadonlyMap<string, CustomValueRow>;
    /** A live category, on this device. */
    categoryLive(id: string): boolean;
  },
): Payload {
  const str = (key: string) => {
    const v = fields[key];
    return typeof v === "string" && v.trim() !== "" ? v : null;
  };
  const payload: Payload = { name: choice.name.trim().replace(/\s+/g, " "), site_id: choice.scope };
  const title = str("title");
  if (title) payload.title = title.trim();
  const description = str("description");
  if (description) payload.description = description;
  const type = fields.type;
  if ((WO_TYPES as readonly unknown[]).includes(type)) payload.type = type as WoType;
  const priority = fields.priority;
  if ((PRIORITIES as readonly unknown[]).includes(priority))
    payload.priority = priority as Priority;
  const category = str("category_id");
  if (category && ctx.categoryLive(category)) payload.category_id = category;
  const estimate = fields.estimate_min;
  if (typeof estimate === "number" && Number.isInteger(estimate) && estimate > 0) {
    payload.estimate_min = estimate;
  }
  const refs: Partial<Record<ScopeField, string | null>> = {};
  const procedure = str("procedure_id");
  if (procedure && ctx.siteOf("procedure", procedure) !== undefined) refs.procedure_id = procedure;
  const team = str("team_id");
  if (team && ctx.siteOf("team", team) !== undefined) refs.team_id = team;
  const asset = str("asset_id");
  if (asset && choice.includeAsset && choice.scope !== null) {
    if (ctx.siteOf("asset", asset) !== undefined) refs.asset_id = asset;
  }
  const blocked = new Set(scopeBlockers(refs, choice.scope, ctx.siteOf));
  for (const [key, id] of Object.entries(refs)) {
    if (id && !blocked.has(key as ScopeField)) payload[key] = id;
  }
  const custom: Record<string, CustomValue> = {};
  for (const def of ctx.defs) {
    const value = ctx.values.get(def.id)?.value;
    if (value === undefined || value === null || value === "" || value === false) continue;
    custom[def.key] = value;
  }
  if (Object.keys(custom).length > 0) payload.custom_values = custom;
  const scan = scanOrNull(fields.require_scan);
  if (scan) payload.require_scan = scan;
  return payload;
}

// ----- Settings → Templates: the form (contracts §77.3) -----

/** What the template form's inputs hold: strings, `""` = none (the form's default). */
export interface TemplateFormValues {
  name: string;
  /** Null = all sites. */
  site_id: string | null;
  title: string;
  description: string;
  type: WoType | "";
  priority: Priority | "";
  category_id: string;
  procedure_id: string;
  /** `h:mm` or minutes, as the work order form takes it. */
  estimate: string;
  team_id: string;
  asset_id: string;
  /** Contracts §96.4: the label scan it asks for (`none` = the form's default). */
  require_scan: RequireScan;
  /** Drafts of the live work-order custom fields, by definition id. */
  custom: Record<string, CustomDraft>;
}

export function emptyTemplateForm(
  scope: string | null,
  defs: readonly CustomFieldDef[],
): TemplateFormValues {
  return {
    name: "",
    site_id: scope,
    title: "",
    description: "",
    type: "",
    priority: "",
    category_id: "",
    procedure_id: "",
    estimate: "",
    team_id: "",
    asset_id: "",
    require_scan: "none",
    custom: Object.fromEntries(defs.map((d) => [d.id, ""])),
  };
}

/** The form prefilled from a template; a custom value fills its key's live field of its kind. */
export function formFromTemplate(
  row: TemplateRow,
  defs: readonly CustomFieldDef[],
): TemplateFormValues {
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
    title: row.title ?? "",
    description: row.description ?? "",
    type: row.type ?? "",
    priority: row.priority ?? "",
    category_id: row.category_id ?? "",
    procedure_id: row.procedure_id ?? "",
    estimate: estimateText(row.estimate_min),
    team_id: row.team_id ?? "",
    asset_id: row.asset_id ?? "",
    require_scan: row.require_scan ?? "none",
    custom,
  };
}

export type TemplateFormProblem = TemplateNameProblem | "title_too_long" | "estimate_invalid";

export interface TemplateFormCheck {
  /** The full payload (every default, null when empty) when the form passes. */
  payload: Payload | null;
  problems: Partial<Record<"name" | "title" | "estimate", TemplateFormProblem>>;
  custom: Record<string, DraftProblem>;
}

/**
 * The form checked and turned into the template's fields: every default (null when empty), the
 * asset only on a site's template, the custom values by key (empty ones left out). Custom values
 * of keys the form does not show (a definition removed since) are kept from `keep`.
 */
export function checkTemplateForm(
  values: TemplateFormValues,
  ctx: {
    defs: readonly CustomFieldDef[];
    templates: readonly TemplateRow[];
    self: string | null;
    keep?: Readonly<Record<string, CustomValue>>;
  },
): TemplateFormCheck {
  const problems: TemplateFormCheck["problems"] = {};
  const name = values.name.trim().replace(/\s+/g, " ");
  const nameProblem = templateNameProblem(name, ctx.templates, values.site_id, ctx.self);
  if (nameProblem) problems.name = nameProblem;
  const title = values.title.trim();
  if (title.length > 200) problems.title = "title_too_long";
  const estimate = parseEstimate(values.estimate);
  if (estimate === undefined) problems.estimate = "estimate_invalid";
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
  if (Object.keys(problems).length > 0 || Object.keys(customProblems).length > 0) {
    return { payload: null, problems, custom: customProblems };
  }
  const orNull = (v: string) => (v.trim() === "" ? null : v);
  const payload: Payload = {
    name,
    site_id: values.site_id,
    title: title === "" ? null : title,
    description: values.description.trim() === "" ? null : values.description,
    type: values.type === "" ? null : values.type,
    priority: values.priority === "" ? null : values.priority,
    category_id: orNull(values.category_id),
    procedure_id: orNull(values.procedure_id),
    estimate_min: estimate ?? null,
    team_id: orNull(values.team_id),
    asset_id: values.site_id === null ? null : orNull(values.asset_id),
    custom_values: Object.keys(custom).length > 0 ? custom : null,
    require_scan: values.require_scan === "none" ? null : values.require_scan,
  };
  return { payload, problems, custom: customProblems };
}

/** A value as text with object keys in order, so `{ a, b }` and `{ b, a }` compare equal. */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return JSON.stringify(value ?? null);
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

/** The update an edit sends: only the fields whose value changed (never whole forms). */
export function templatePatch(before: Payload, after: Payload): Payload {
  const patch: Payload = {};
  for (const [key, value] of Object.entries(after)) {
    if (stable(before[key]) !== stable(value)) patch[key] = value;
  }
  return patch;
}

/** A template row as the payload the form makes of it (what `templatePatch` compares with). */
export function templatePayloadOf(row: TemplateRow): Payload {
  return {
    name: row.name,
    site_id: row.site_id,
    title: row.title,
    description: row.description,
    type: row.type,
    priority: row.priority,
    category_id: row.category_id,
    procedure_id: row.procedure_id,
    estimate_min: row.estimate_min,
    team_id: row.team_id,
    asset_id: row.asset_id,
    custom_values: Object.keys(row.custom_values).length > 0 ? row.custom_values : null,
    require_scan: row.require_scan,
  };
}

export { WO_TEMPLATE_NAME_MAX };
