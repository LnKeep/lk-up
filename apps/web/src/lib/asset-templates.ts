// Asset templates in the app (plan 6.1 П2; contracts §85), following §77's work order templates:
// the `asset_template` rows of the replica, where this person may keep one, the name check the
// authority repeats (`asset_template_name_taken`), what keeps a template on its site
// (`asset_template_out_of_scope`), and what using one writes — the asset with its custom values,
// one counter per meter kind its PM lines name, one `pm_schedule` per PM line (the payload
// `createPmPayload` makes for the same inputs on `/pm/new`, first due by the line's rule from
// today) and one `part_compatibility` with a quantity per BOM line (`bomAddWrite`, §80) — the
// writes of one asset go in one `writeMany`; **New assets from template…** plans many of them in
// §79's chunks. Save as template… makes a template of an asset with its schedules and BOM.

import {
  type Actor,
  ASSET_KINDS,
  ASSET_TEMPLATE_BOM_MAX,
  ASSET_TEMPLATE_PM_MAX,
  type AssetKind,
  type AssetTemplateBomLine,
  AssetTemplateBomLineSchema,
  type AssetTemplatePmLine,
  AssetTemplatePmLineSchema,
  addInterval,
  bomQtyValid,
  CRITICALITIES,
  type Criticality,
  type CustomValue,
  canWrite,
  isExpectedLife,
  PM_MODES,
  type PmIntervalUnit,
  type PmMode,
  type Priority,
  pmZone,
  valueFitsKind,
} from "@lkup/schema";
import type { EditableState, LocalWrite, Payload } from "@lkup/sync";
import { ulid } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import { bomAddWrite } from "./bom.ts";
import type { BulkPlan, SkipReason } from "./bulk.ts";
import { type CustomFieldDef, isCustomValue, valueWrite } from "./custom-fields.ts";
import type { MeterRow } from "./meters.ts";
import { createPmPayload, emptyPmForm, type PmFormValues, pmSchemaProblem } from "./pm.ts";
import { formatAmount } from "./pm-meter.ts";
import { estimateText } from "./timer.ts";
import { dateInZone } from "./wo-form.ts";

export interface AssetTemplateRow {
  id: string;
  /** Null = the whole organization (contracts §68.3). */
  site_id: string | null;
  name: string;
  kind: AssetKind | null;
  category_id: string | null;
  manufacturer: string | null;
  model: string | null;
  criticality: Criticality | null;
  /** The vendor a new asset takes (contracts §96.2). */
  vendor_id: string | null;
  /** The expected life a new asset takes, months (contracts §102.1); null = none. */
  expected_life_months?: number | null;
  /** An asset custom field's key → its value. */
  custom_values: Readonly<Record<string, CustomValue>>;
  /** The PM lines that read as the schema allows them, in order. */
  pm: AssetTemplatePmLine[];
  /** The BOM lines that read as the schema allows them, in order. */
  bom: AssetTemplateBomLine[];
  deleted: boolean;
}

function customValuesOf(value: unknown): Record<string, CustomValue> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, CustomValue> = {};
  for (const [key, v] of Object.entries(value)) if (isCustomValue(v)) out[key] = v;
  return out;
}

function pmLinesOf(value: unknown): AssetTemplatePmLine[] {
  if (!Array.isArray(value)) return [];
  const out: AssetTemplatePmLine[] = [];
  for (const line of value) {
    const parsed = AssetTemplatePmLineSchema.safeParse(line);
    if (parsed.success) out.push(parsed.data as AssetTemplatePmLine);
  }
  return out;
}

function bomLinesOf(value: unknown): AssetTemplateBomLine[] {
  if (!Array.isArray(value)) return [];
  const out: AssetTemplateBomLine[] = [];
  const seen = new Set<string>();
  for (const line of value) {
    const parsed = AssetTemplateBomLineSchema.safeParse(line);
    if (!parsed.success || seen.has(parsed.data.part_id)) continue;
    seen.add(parsed.data.part_id);
    out.push(parsed.data);
  }
  return out;
}

export function toAssetTemplateRow(s: EditableState): AssetTemplateRow {
  const f = s.fields;
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    name: fieldString(s, "name") ?? "",
    kind: (ASSET_KINDS as readonly unknown[]).includes(f.kind) ? (f.kind as AssetKind) : null,
    category_id: fieldString(s, "category_id"),
    manufacturer: fieldString(s, "manufacturer"),
    model: fieldString(s, "model"),
    criticality: (CRITICALITIES as readonly unknown[]).includes(f.criticality)
      ? (f.criticality as Criticality)
      : null,
    vendor_id: fieldString(s, "vendor_id"),
    expected_life_months: isExpectedLife(f.expected_life_months) ? f.expected_life_months : null,
    custom_values: customValuesOf(f.custom_values),
    pm: pmLinesOf(f.pm),
    bom: bomLinesOf(f.bom),
    deleted: f.deleted_at != null,
  };
}

export interface AssetTemplateData {
  /** Every template the replica holds, deleted ones included, by name. */
  all: AssetTemplateRow[];
  /** Live templates, by name. */
  live: AssetTemplateRow[];
  byId: ReadonlyMap<string, AssetTemplateRow>;
}

function byName(a: AssetTemplateRow, b: AssetTemplateRow): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function assetTemplateData(states: readonly EditableState[]): AssetTemplateData {
  const all = states.map(toAssetTemplateRow).sort(byName);
  return {
    all,
    live: all.filter((t) => !t.deleted),
    byId: new Map(all.map((t) => [t.id, t])),
  };
}

/** The asset templates of the replica (the read matrix decides which: §85.1). */
export function useAssetTemplates(): AssetTemplateData {
  const states = useReplica("asset_template");
  return useMemo(
    () => assetTemplateData(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

// ----- who may keep one where -----

/** The scopes where this person may keep an asset template: null (org-wide) and site ids. */
export function assetTemplateScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "asset_template", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "asset_template", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person change (or delete) that template? */
export function mayEditAssetTemplate(actor: Actor | null, template: AssetTemplateRow): boolean {
  return (
    actor !== null &&
    canWrite(
      actor,
      "asset_template",
      "update",
      { id: template.id, site_id: template.site_id },
      { name: template.name },
    ).ok
  );
}

/** May this person save an asset template of site `siteId` (Save as template… on an asset)? */
export function maySaveAssetTemplateAt(actor: Actor | null, siteId: string | null): boolean {
  return (
    actor !== null &&
    siteId !== null &&
    canWrite(actor, "asset_template", "create", { site_id: siteId }).ok
  );
}

// ----- scope (`asset_template_out_of_scope`) -----

/** The things a template's lines name. */
export type TemplateRef = "procedure" | "team" | "part" | "vendor";

/**
 * A live record's site as the replica holds it: `undefined` when the record is not here or
 * deleted, null for an org-wide one.
 */
export type RefSiteOf = (entity: TemplateRef, id: string) => string | null | undefined;

/** `RefSiteOf` over the replica's live procedures, teams, parts and vendors. */
export function useRefSiteOf(): RefSiteOf {
  const procedures = useReplica("procedure");
  const teams = useReplica("team");
  const parts = useReplica("part");
  const vendors = useReplica("vendor");
  return useMemo(() => {
    const index = (states: readonly { cls: string }[]) => {
      const map = new Map<string, string | null>();
      for (const s of states as readonly EditableState[]) {
        if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
        map.set(s.entity_id, fieldString(s, "site_id"));
      }
      return map;
    };
    const maps = {
      procedure: index(procedures),
      team: index(teams),
      part: index(parts),
      vendor: index(vendors),
    };
    return (entity, id) => maps[entity].get(id);
  }, [procedures, teams, parts, vendors]);
}

/** What a template's vendor (§96.2), PM and BOM lines name, entity and id, in order. */
export function templateRefs(
  t: Pick<AssetTemplateRow, "pm" | "bom"> & { vendor_id?: string | null },
): Array<{ entity: TemplateRef; id: string }> {
  const out: Array<{ entity: TemplateRef; id: string }> = [];
  if (t.vendor_id) out.push({ entity: "vendor", id: t.vendor_id });
  for (const line of t.pm) {
    if (line.procedure_id) out.push({ entity: "procedure", id: line.procedure_id });
    if (line.team_id) out.push({ entity: "team", id: line.team_id });
  }
  for (const line of t.bom) out.push({ entity: "part", id: line.part_id });
  return out;
}

/**
 * Which kinds of things keep a template off scope `siteId` (null = all sites) — the web's copy of
 * the authority's `assetTemplateScopeProblem`: an org-wide template names org-wide procedures,
 * teams, parts and vendors only; a site's those of the site or org-wide ones. A record this device does
 * not hold is left to the authority.
 */
export function assetTemplateBlockers(
  t: Pick<AssetTemplateRow, "pm" | "bom"> & { vendor_id?: string | null },
  siteId: string | null,
  siteOf: RefSiteOf,
): TemplateRef[] {
  const out = new Set<TemplateRef>();
  for (const ref of templateRefs(t)) {
    const site = siteOf(ref.entity, ref.id);
    if (site === undefined || site === null) continue;
    if (site !== siteId) out.add(ref.entity);
  }
  return (["procedure", "team", "part", "vendor"] as const).filter((e) => out.has(e));
}

// ----- using a template (contracts §85.2) -----

/**
 * What using a template here reads from the replica: the live procedures', teams' and parts'
 * sites, the live parts' units and the sites' zones; `contextAt(siteId)` is the context for one
 * site with «now» and fresh ids.
 */
export function useTemplateUse(): { contextAt(siteId: string): TemplateUseContext } {
  const siteOf = useRefSiteOf();
  const parts = useLive("part");
  const sites = useLive("site");
  return useMemo(() => {
    const units = new Map<string, string>();
    for (const p of parts) units.set(p.entity_id, fieldString(p, "unit") ?? "pc");
    const zones = new Map<string, string>();
    for (const site of sites) zones.set(site.entity_id, pmZone(site.fields.timezone));
    return {
      contextAt: (siteId) => ({
        siteOf,
        partUnit: (id) => units.get(id),
        zone: zones.get(siteId) ?? "UTC",
        now: Date.now(),
        newId: () => ulid(Date.now()),
      }),
    };
  }, [siteOf, parts, sites]);
}

/** Something of a template a new asset here does not take, named in a note. */
export type TemplateUseDrop =
  /** A PM line's procedure or team that is not live here (the schedule is made without it). */
  | { kind: "procedure" | "team"; line: string }
  /** A BOM line whose part is not live here (the line is left out). */
  | { kind: "part"; partId: string }
  /** A BOM line whose quantity does not fit the part's unit (a fraction of pieces). */
  | { kind: "qty"; partId: string };

export interface TemplateUseContext {
  siteOf: RefSiteOf;
  /** A live part's unit on this device; undefined: not here or deleted. */
  partUnit(partId: string): string | undefined;
  /** The site's time zone (the first due dates are days there). */
  zone: string;
  /** «Today» (unix ms): the first due dates count from it. */
  now: number;
  /** A fresh id for the records the next ones point at (the asset's counters). */
  newId(): string;
}

export interface TemplateUse {
  /** The counters, schedules and BOM rows, in that order (after the asset and its values). */
  writes: LocalWrite[];
  /** Schedules and BOM lines written. */
  pm: number;
  bom: number;
  dropped: TemplateUseDrop[];
}

/** How a PM line's counter is matched: its name and unit, any case and spacing (§79's rule). */
export function meterKindKey(name: string, unit: string): string {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  return `${norm(name)}|${norm(unit)}`;
}

/** Whether a procedure, team or part may be named by a record of `siteId`: live, of it or org-wide. */
function fitsSite(siteOf: RefSiteOf, entity: TemplateRef, id: string, siteId: string): boolean {
  const site = siteOf(entity, id);
  return site !== undefined && (site === null || site === siteId);
}

/**
 * The schedule form's values for a PM line on a new asset (contracts §85.2): its title,
 * description, priority, procedure, team and estimate; a calendar line repeats from the day its
 * interval after `now` (that date is the first due date), a meter line follows `meterId` — the
 * asset's counter of the line's kind — from the server's default first due (the total + the
 * interval). The payload is `createPmPayload` of these values: what `/pm/new` writes.
 */
export function pmLineValues(
  line: AssetTemplatePmLine,
  asset: { id: string; site_id: string },
  meterId: string | null,
  zone: string,
  now: number,
): PmFormValues {
  const v = emptyPmForm(asset.site_id);
  v.title = line.title;
  v.description = line.description ?? "";
  if (line.priority) v.priority = line.priority;
  v.asset_id = asset.id;
  v.procedure_id = line.procedure_id ?? "";
  v.team_id = line.team_id ?? "";
  v.estimate = line.estimate_min ? estimateText(line.estimate_min) : "";
  v.start_date = dateInZone(now, zone);
  if (line.mode === "meter") {
    v.trigger = {
      trigger: "meter",
      meter_id: meterId ?? "",
      meter_interval: formatAmount(line.meter_interval ?? 0),
      meter_due: "",
      meter_lead: formatAmount(line.meter_lead ?? 0),
    };
    return v;
  }
  const count = line.interval_count ?? 1;
  const unit: PmIntervalUnit = line.interval_unit ?? "month";
  v.interval_count = String(count);
  v.interval_unit = unit;
  v.mode = (PM_MODES as readonly string[]).includes(line.mode) ? (line.mode as PmMode) : "fixed";
  v.lead_days = String(line.lead_days ?? v.lead_days);
  v.start_date = dateInZone(addInterval(now, count, unit, zone), zone);
  return v;
}

/**
 * What a template makes with a new asset (contracts §85.2) besides the asset and its values: one
 * counter per meter kind its PM lines name (the asset is new: it has none), one schedule per PM
 * line — a procedure or team not live here is left out of that schedule with a note — and one BOM
 * row per line whose part is live here (its site's or org-wide) and whose quantity fits the part's
 * unit, each `bomAddWrite` of a new row (§80.2).
 */
export function templateUseWrites(
  template: Pick<AssetTemplateRow, "pm" | "bom">,
  asset: { id: string; site_id: string },
  ctx: TemplateUseContext,
): TemplateUse {
  const writes: LocalWrite[] = [];
  const dropped: TemplateUseDrop[] = [];
  const meters = new Map<string, string>();
  for (const line of template.pm) {
    if (line.mode !== "meter" || !line.meter_name || !line.meter_unit) continue;
    const key = meterKindKey(line.meter_name, line.meter_unit);
    if (meters.has(key)) continue;
    const id = ctx.newId();
    meters.set(key, id);
    writes.push({
      entity: "meter",
      entity_id: id,
      kind: "create",
      payload: {
        site_id: asset.site_id,
        asset_id: asset.id,
        name: line.meter_name.trim(),
        unit: line.meter_unit.trim(),
        kind: "counter",
      },
    });
  }
  let pm = 0;
  for (const line of template.pm) {
    const fitted: AssetTemplatePmLine = { ...line };
    for (const entity of ["procedure", "team"] as const) {
      const key = entity === "procedure" ? "procedure_id" : "team_id";
      const id = line[key];
      if (id && !fitsSite(ctx.siteOf, entity, id, asset.site_id)) {
        fitted[key] = null;
        dropped.push({ kind: entity, line: line.title });
      }
    }
    const meterId =
      line.mode === "meter" && line.meter_name && line.meter_unit
        ? (meters.get(meterKindKey(line.meter_name, line.meter_unit)) ?? null)
        : null;
    const payload = createPmPayload(
      pmLineValues(fitted, asset, meterId, ctx.zone, ctx.now),
      ctx.zone,
    );
    if (pmSchemaProblem("create", payload) !== null) continue;
    writes.push({ entity: "pm_schedule", kind: "create", payload });
    pm += 1;
  }
  let bom = 0;
  for (const line of template.bom) {
    if (!fitsSite(ctx.siteOf, "part", line.part_id, asset.site_id)) {
      dropped.push({ kind: "part", partId: line.part_id });
      continue;
    }
    if (!bomQtyValid(line.qty, ctx.partUnit(line.part_id))) {
      dropped.push({ kind: "qty", partId: line.part_id });
      continue;
    }
    writes.push(bomAddWrite(undefined, asset.site_id, line.part_id, asset.id, line.qty));
    bom += 1;
  }
  return { writes, pm, bom, dropped };
}

/**
 * The custom values a template gives a new asset: a live asset field of each key whose value fits
 * its kind, one `custom_field_value` create each (§41's `valueWrite`).
 */
export function templateCustomWrites(
  values: Readonly<Record<string, CustomValue>>,
  defs: readonly CustomFieldDef[],
  asset: { id: string; site_id: string },
): LocalWrite[] {
  const out: LocalWrite[] = [];
  for (const def of defs) {
    if (def.entity !== "asset" || !Object.hasOwn(values, def.key)) continue;
    const value = values[def.key];
    if (value === undefined || !valueFitsKind(def.kind, def.options, value)) continue;
    const write = valueWrite({ entity: "asset", ...asset }, def, undefined, value);
    if (write) out.push(write);
  }
  return out;
}

// ----- New assets from template… (contracts §85.2, §79's chunks) -----

/** One pasted line: a name, and a code when the line had two columns (`code<TAB>name`). */
export interface NewAssetLine {
  /** The line's position (the plan's row id). */
  id: string;
  name: string;
  code: string | null;
}

/** Longest asset name and code (the asset form's limits). */
const NAME_MAX = 200;
const CODE_MAX = 64;

/**
 * A pasted column of names (one per line), or two columns from a spreadsheet — code, a tab, name;
 * blank lines are skipped.
 */
export function parseAssetLines(text: string): NewAssetLine[] {
  const out: NewAssetLine[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (raw.trim() === "") continue;
    const tab = raw.indexOf("\t");
    const code = tab >= 0 ? raw.slice(0, tab).trim() : "";
    const name = (tab >= 0 ? raw.slice(tab + 1) : raw).replace(/\t/g, " ").trim();
    out.push({ id: `line-${index + 1}`, name, code: code === "" ? null : code });
  }
  return out;
}

/** How asset codes compare (the form's rule: trimmed, any case). */
function codeKey(code: string): string {
  return code.trim().toUpperCase();
}

export interface AssetsFromTemplateContext extends TemplateUseContext {
  /** The live asset custom field definitions. */
  defs: readonly CustomFieldDef[];
  /** Codes already held at the site, removed assets included (codes stay taken). */
  takenCodes: ReadonlySet<string>;
  /** A live asset category. */
  categoryLive(id: string): boolean;
}

/**
 * The `asset` create payload a template gives a new asset of `siteId` named `name`; the vendor
 * (§96.2) only when it is live here and of the site or org-wide (`siteOf`).
 */
export function templateAssetPayload(
  template: Pick<
    AssetTemplateRow,
    "kind" | "category_id" | "manufacturer" | "model" | "criticality" | "vendor_id"
  > & { expected_life_months?: number | null },
  line: Pick<NewAssetLine, "name" | "code">,
  siteId: string,
  categoryLive: (id: string) => boolean,
  siteOf?: RefSiteOf,
): Payload {
  const payload: Payload = {
    site_id: siteId,
    name: line.name,
    kind: template.kind ?? "machine",
    status: "operational",
  };
  if (line.code) payload.code = line.code;
  if (template.category_id && categoryLive(template.category_id)) {
    payload.category_id = template.category_id;
  }
  if (template.manufacturer) payload.manufacturer = template.manufacturer;
  if (template.model) payload.model = template.model;
  if (template.criticality) payload.criticality = template.criticality;
  if (template.vendor_id && siteOf && fitsSite(siteOf, "vendor", template.vendor_id, siteId)) {
    payload.vendor_id = template.vendor_id;
  }
  // Contracts §102.1: the template's expected life.
  if (isExpectedLife(template.expected_life_months)) {
    payload.expected_life_months = template.expected_life_months;
  }
  return payload;
}

/**
 * New assets from template… (contracts §85.2): one change per pasted line — the asset, its
 * custom values and what the template makes with it (`templateUseWrites`), all of one asset in
 * one chunk — or a skip: not allowed at the site (`roleAt`, the matrix), no name or one too long,
 * a code too long, or a code the site already holds (or an earlier line took).
 */
export function planAssetsFromTemplate(
  lines: readonly NewAssetLine[],
  template: AssetTemplateRow,
  siteId: string,
  actor: Actor | null,
  ctx: AssetsFromTemplateContext,
): BulkPlan {
  const plan: BulkPlan = { changes: [], skips: [] };
  const allowed = actor !== null && canWrite(actor, "asset", "create", { site_id: siteId }).ok;
  const codes = new Set(ctx.takenCodes);
  for (const line of lines) {
    const skip = (reason: SkipReason) => plan.skips.push({ id: line.id, reason });
    if (!allowed) {
      skip("not_allowed");
      continue;
    }
    if (line.name === "" || line.name.length > NAME_MAX) {
      skip("name_invalid");
      continue;
    }
    if (line.code !== null) {
      if (line.code.length > CODE_MAX) {
        skip("invalid");
        continue;
      }
      if (codes.has(codeKey(line.code))) {
        skip("code_taken");
        continue;
      }
      codes.add(codeKey(line.code));
    }
    const asset = { id: ctx.newId(), site_id: siteId };
    const create: LocalWrite = {
      entity: "asset",
      entity_id: asset.id,
      kind: "create",
      payload: templateAssetPayload(template, line, siteId, ctx.categoryLive, ctx.siteOf),
    };
    const use = templateUseWrites(template, asset, ctx);
    plan.changes.push({
      id: line.id,
      writes: [
        create,
        ...templateCustomWrites(template.custom_values, ctx.defs, asset),
        ...use.writes,
      ],
    });
  }
  return plan;
}

// ----- Save as template… on an asset (contracts §85.2) -----

/** What Save as template… asks. */
export interface SaveAssetAsTemplate {
  name: string;
  /** Null = all sites. */
  scope: string | null;
  includePm: boolean;
  includeBom: boolean;
}

/**
 * A schedule as a PM line (its title, description, priority, rule, procedure, estimate and team);
 * a meter schedule by its counter's name and unit — null when the counter is not on this device.
 */
export function pmLineFromSchedule(
  fields: Readonly<Record<string, unknown>>,
  meterById: ReadonlyMap<string, Pick<MeterRow, "name" | "unit">>,
): AssetTemplatePmLine | null {
  const str = (key: string) => {
    const v = fields[key];
    return typeof v === "string" && v.trim() !== "" ? v : null;
  };
  const num = (key: string) => {
    const v = fields[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const title = str("title");
  if (!title) return null;
  const line: AssetTemplatePmLine = { title: title.trim(), mode: "fixed" };
  const description = str("description");
  if (description) line.description = description;
  const priority = str("priority");
  if (priority) line.priority = priority as Priority;
  const procedure = str("procedure_id");
  if (procedure) line.procedure_id = procedure;
  const team = str("team_id");
  if (team) line.team_id = team;
  const estimate = num("estimate_min");
  if (estimate !== null && Number.isInteger(estimate) && estimate > 0) line.estimate_min = estimate;
  if (fields.mode === "meter") {
    const meter = meterById.get(str("meter_id") ?? "");
    const interval = num("meter_interval");
    if (!meter || interval === null || interval <= 0) return null;
    line.mode = "meter";
    line.meter_name = meter.name;
    line.meter_unit = meter.unit;
    line.meter_interval = interval;
    const lead = num("meter_lead");
    if (lead !== null && lead > 0) line.meter_lead = lead;
  } else {
    line.mode = fields.mode === "floating" ? "floating" : "fixed";
    line.interval_count = num("interval_count") ?? 1;
    line.interval_unit = (str("interval_unit") ?? "month") as PmIntervalUnit;
    const lead = num("lead_days");
    if (lead !== null) line.lead_days = lead;
  }
  const parsed = AssetTemplatePmLineSchema.safeParse(line);
  return parsed.success ? line : null;
}

/**
 * The `asset_template` create payload an asset is saved as (contracts §85.2): its kind, category,
 * manufacturer, model, criticality and vendor (§96.2; left out of an org-wide template when it is
 * the site's), its non-empty custom values by key, and — when ticked — its
 * live, active PM schedules (`pmLineFromSchedule`; at most 20) and its BOM lines (at most 200).
 * Things this device holds as deleted are left out of the lines (a new record never points at
 * history, §46); a schedule's procedure or team of the site is left out of an org-wide template,
 * and a site's part leaves its line out (the dialog says so before).
 */
export function assetTemplateFromAsset(
  asset: {
    kind: string;
    category_id?: string | null;
    manufacturer?: string | null;
    model?: string | null;
    criticality?: string | null;
    vendor_id?: string | null;
    expected_life_months?: number | null;
  },
  choice: SaveAssetAsTemplate,
  ctx: {
    siteOf: RefSiteOf;
    /** Live asset custom field definitions and the asset's values by definition id. */
    defs: readonly CustomFieldDef[];
    values: ReadonlyMap<string, { value: CustomValue }>;
    categoryLive(id: string): boolean;
    /** The asset's live, active schedules (its own: `asset_id` = the asset). */
    schedules: ReadonlyArray<Readonly<Record<string, unknown>>>;
    meterById: ReadonlyMap<string, Pick<MeterRow, "name" | "unit">>;
    /** The asset's BOM lines (§80: live rows with a quantity). */
    bom: ReadonlyArray<AssetTemplateBomLine>;
  },
): Payload {
  const payload: Payload = { name: choice.name.trim().replace(/\s+/g, " "), site_id: choice.scope };
  if ((ASSET_KINDS as readonly string[]).includes(asset.kind)) payload.kind = asset.kind;
  if (asset.category_id && ctx.categoryLive(asset.category_id)) {
    payload.category_id = asset.category_id;
  }
  if (asset.manufacturer) payload.manufacturer = asset.manufacturer;
  if (asset.model) payload.model = asset.model;
  if (asset.criticality && (CRITICALITIES as readonly string[]).includes(asset.criticality)) {
    payload.criticality = asset.criticality;
  }
  const custom: Record<string, CustomValue> = {};
  for (const def of ctx.defs) {
    const value = ctx.values.get(def.id)?.value;
    if (value === undefined || value === null || value === "" || value === false) continue;
    custom[def.key] = value;
  }
  if (Object.keys(custom).length > 0) payload.custom_values = custom;
  const fits = (entity: TemplateRef, id: string) => {
    const site = ctx.siteOf(entity, id);
    return site !== undefined && (site === null || site === choice.scope);
  };
  if (asset.vendor_id && fits("vendor", asset.vendor_id)) payload.vendor_id = asset.vendor_id;
  // Contracts §102.1: the asset's expected life goes with it (its cost and day stay the asset's).
  if (isExpectedLife(asset.expected_life_months)) {
    payload.expected_life_months = asset.expected_life_months;
  }
  if (choice.includePm) {
    const lines: AssetTemplatePmLine[] = [];
    for (const fields of ctx.schedules) {
      const line = pmLineFromSchedule(fields, ctx.meterById);
      if (!line) continue;
      if (line.procedure_id && !fits("procedure", line.procedure_id)) line.procedure_id = null;
      if (line.team_id && !fits("team", line.team_id)) line.team_id = null;
      lines.push(line);
      if (lines.length === ASSET_TEMPLATE_PM_MAX) break;
    }
    if (lines.length > 0) payload.pm = lines;
  }
  if (choice.includeBom) {
    const lines = ctx.bom
      .filter((l) => fits("part", l.part_id))
      .slice(0, ASSET_TEMPLATE_BOM_MAX)
      .map((l) => ({ part_id: l.part_id, qty: l.qty }));
    if (lines.length > 0) payload.bom = lines;
  }
  return payload;
}

/** A value as text with object keys in order, so equal JSON compares equal whatever the order. */
export function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}
