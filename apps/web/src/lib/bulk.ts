// Bulk edits and bulk PM (contracts §79) as pure functions: what one Apply writes for the picked
// rows and which rows it skips, and why. Every change is the op the single edit of that row
// writes — the same builders, never a copy: `woStatusWrites` (the status and its transition, the
// card's action bar), `reassignPatch` (the assignee and the helpers rule of the Team week drop),
// `patchFor` (the work order form: team, priority, due, category), `pmPatchFor` and
// `pmActivePatch` (the schedule's form and its Pause / Resume), `createPmPayload` (New schedule).
// The authority still judges each op (an approval, a required close field): a refusal lands in
// Needs attention like a single edit's.

import {
  type Actor,
  canWrite,
  type HoldReason,
  type PmIntervalUnit,
  type Priority,
  type ScanFact,
  WO_TRANSITIONS,
  type WoStatus,
} from "@lkup/schema";
import { type LocalWrite, type Payload, woStatusWrites } from "@lkup/sync";
import { reassignPatch } from "./calendar.ts";
import type { MeterRow } from "./meters.ts";
import {
  checklistOf,
  createPmPayload,
  formFromSchedule,
  type PmFormValues,
  pmActivePatch,
  pmPatchFor,
  pmSchemaProblem,
} from "./pm.ts";
import { counterMetersOf } from "./pm-meter.ts";
import { closeNeedsScan, startNeedsScan } from "./scan-confirm.ts";
import { formFromRecord, patchFor, schemaProblem, type WoFormValues } from "./wo-form.ts";

/** At most this many rows change in one Apply (contracts §79.4). */
export const BULK_MAX = 500;
/** Rows per `writeMany`: the import's chunk (contracts §71.3, `IMPORT_CHUNK`). */
export const BULK_CHUNK = 25;

/** Why a picked row is left as it is. */
export type SkipReason =
  /** The matrix refuses the change at the row's site (`roleAt`). */
  | "not_allowed"
  /** The status machine has no such move from the row's status. */
  | "transition"
  /** The row has that value already. */
  | "same"
  /** A closed work order. */
  | "closed"
  /** The person is not a member of the row's site. */
  | "not_member"
  /** The team belongs to another site. */
  | "team_site"
  /** The interval of a meter schedule is its meter's (not a calendar interval). */
  | "meter_schedule"
  /** Bulk PM by meter: the asset has no counter like the chosen one. */
  | "no_meter"
  /** Bulk PM: the procedure belongs to another site. */
  | "procedure_site"
  /** Bulk hold (contracts §96.3): the configurable hold reason is not one of the row's site. */
  | "hold_reason_site"
  /** New assets from template (contracts §85.2): the line has no name, or one too long. */
  | "name_invalid"
  /** New assets from template: the site already holds the code (or an earlier line took it). */
  | "code_taken"
  /** The schema refuses the result (should not happen from these pickers). */
  | "invalid";

export interface PlannedChange {
  id: string;
  /** The single edit's writes: one update, plus its transition for a status. */
  writes: LocalWrite[];
  /**
   * Contracts §89: a status move past a label scan the work order asks for and does not have
   * (Start without the start scan, Done without the close scan). Applied all the same — the card
   * and the export then read «Started / Done without scan»; the summary counts them beforehand.
   */
  withoutScan?: true;
}

export interface PlannedSkip {
  id: string;
  reason: SkipReason;
}

export interface BulkPlan {
  changes: PlannedChange[];
  skips: PlannedSkip[];
}

/** The site checks of a person and a team, as the pickers know them. */
export interface SiteChecks {
  /** Is the person a member of the site? Absent: anyone is. */
  isMember?(personId: string, siteId: string): boolean;
  /** May a record of the site name the team (org-wide or that site's)? Absent: any team may. */
  teamFits?(teamId: string, siteId: string): boolean;
}

type Fields = Readonly<Record<string, unknown>>;

function str(fields: Fields, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function siteCheck(
  checks: SiteChecks,
  siteId: string,
  person: string | null | undefined,
  team: string | null | undefined,
): SkipReason | null {
  if (person && checks.isMember && !checks.isMember(person, siteId)) return "not_member";
  if (team && checks.teamFits && !checks.teamFits(team, siteId)) return "team_site";
  return null;
}

// ----- work orders (§79.2) -----

export type WoBulkChange =
  | {
      field: "status";
      to: WoStatus;
      reason: HoldReason | null;
      /**
       * Contracts §96.3: a configurable hold reason (§78.5) of a hold; the hold is then `other`
       * with this def, as the single Hold sheet writes it.
       */
      reasonDefId?: string | null;
    }
  | { field: "assignee"; person: string | null }
  | { field: "team"; team: string | null }
  | { field: "priority"; priority: Priority }
  /** `YYYY-MM-DD` in the row's site zone; `""` = no due date. */
  | { field: "due"; date: string }
  | { field: "category"; category: string | null };

export type WoBulkField = WoBulkChange["field"];

export interface BulkWoRow {
  id: string;
  fields: Fields;
  /** The zone of the row's site (the due date is the end of that day there). */
  zone: string;
}

export interface BulkWoContext extends SiteChecks {
  now: number;
  /** The person applying (`closed_by` of a Done). */
  personId: string | null;
  /** Contracts §89: a work order's live scan confirmations; absent = none known. */
  scanFacts?(workOrderId: string): readonly ScanFact[];
  /**
   * Contracts §96.3: may a work order of the site be held with the configurable hold reason (a
   * live def of that site or an org-wide one)? Absent: any def may.
   */
  holdReasonFits?(defId: string, siteId: string): boolean;
}

/**
 * Whether a status move passes a label scan the work order asks for and has not got (contracts
 * §89): Start without its start scan, Done without its close scan.
 */
export function movesWithoutScan(
  fields: Fields,
  to: WoStatus,
  facts: readonly ScanFact[],
): boolean {
  const subject = {
    status: woStatus(fields),
    require_scan: fields.require_scan,
    asset_id: str(fields, "asset_id"),
  };
  if (to === "in_progress") return startNeedsScan(subject, facts);
  if (to === "done") return closeNeedsScan(subject, facts);
  return false;
}

function woStatus(fields: Fields): WoStatus {
  const s = fields.status;
  return typeof s === "string" && s in WO_TRANSITIONS ? (s as WoStatus) : "open";
}

/** The form edit of one field (`patchFor`), as `/work-orders/:id/edit` would write it. */
function formPatch(row: BulkWoRow, edit: Partial<WoFormValues>): Payload {
  const before = formFromRecord(row.fields, row.zone);
  return patchFor(before, { ...before, ...edit }, row.zone);
}

/**
 * The writes of the single edit `change` on one work order, or why there are none. Exported for
 * the property test, which compares them with the builders called directly.
 */
export function planWoRow(
  row: BulkWoRow,
  change: WoBulkChange,
  actor: Actor | null,
  ctx: BulkWoContext,
): LocalWrite[] | SkipReason {
  const status = woStatus(row.fields);
  if (status === "closed") return "closed";
  const record = { ...row.fields, id: row.id };
  const siteId = str(row.fields, "site_id") ?? "";
  let writes: LocalWrite[];
  if (change.field === "status") {
    if (status === change.to) return "same";
    if (!WO_TRANSITIONS[status].includes(change.to)) return "transition";
    const defId = change.to === "on_hold" ? (change.reasonDefId ?? null) : null;
    if (defId !== null && ctx.holdReasonFits && !ctx.holdReasonFits(defId, siteId)) {
      return "hold_reason_site";
    }
    writes = woStatusWrites({
      workOrderId: row.id,
      from: status,
      to: change.to,
      reason: change.to === "on_hold" ? (defId !== null ? "other" : change.reason) : null,
      // Contracts §78.5 as the card writes it: a def rides with `other`; leaving a hold (or a
      // hold with a built-in reason) clears the def the work order names.
      reasonDefId: defId,
      clearReasonDef: row.fields.hold_reason_def_id != null,
      personId: ctx.personId,
      now: ctx.now,
    });
  } else {
    let patch: Payload;
    switch (change.field) {
      case "assignee":
        patch = reassignPatch(
          {
            assigneeId: str(row.fields, "assignee_id"),
            helperIds: ids(row.fields.helper_ids),
          },
          change.person,
        );
        break;
      case "team":
        patch = formPatch(row, { team_id: change.team ?? "" });
        break;
      case "priority":
        patch = formPatch(row, { priority: change.priority });
        break;
      case "due":
        patch = formPatch(row, { due_date: change.date });
        break;
      case "category":
        patch = formPatch(row, { category_id: change.category ?? "" });
        break;
    }
    if (Object.keys(patch).length === 0) return "same";
    writes = [{ entity: "work_order", entity_id: row.id, kind: "update", payload: patch }];
  }
  const update = writes[0]?.payload ?? {};
  if (actor === null || !canWrite(actor, "work_order", "update", record, update).ok) {
    return "not_allowed";
  }
  const site = siteCheck(
    ctx,
    siteId,
    change.field === "assignee" ? change.person : undefined,
    change.field === "team" ? change.team : undefined,
  );
  if (site) return site;
  if (schemaProblem("update", update) !== null) return "invalid";
  return writes;
}

/**
 * One bulk change of the picked work orders (contracts §79.2): the writes of each row that
 * changes, in the rows' order, and each skipped row with its reason. Nothing is written here.
 */
export function planBulk(
  rows: readonly BulkWoRow[],
  change: WoBulkChange,
  actor: Actor | null,
  ctx: BulkWoContext,
): BulkPlan {
  const plan: BulkPlan = { changes: [], skips: [] };
  for (const row of rows) {
    const out = planWoRow(row, change, actor, ctx);
    if (typeof out === "string") plan.skips.push({ id: row.id, reason: out });
    else if (
      change.field === "status" &&
      movesWithoutScan(row.fields, change.to, ctx.scanFacts?.(row.id) ?? [])
    )
      plan.changes.push({ id: row.id, writes: out, withoutScan: true });
    else plan.changes.push({ id: row.id, writes: out });
  }
  return plan;
}

/** The moves the status machine allows from any of these statuses (the Status pick). */
export function reachableStatuses(statuses: Iterable<WoStatus>): WoStatus[] {
  const out = new Set<WoStatus>();
  for (const s of statuses) {
    if (s === "closed") continue;
    for (const to of WO_TRANSITIONS[s]) out.add(to);
  }
  const order: WoStatus[] = ["in_progress", "on_hold", "done", "closed", "open"];
  return order.filter((s) => out.has(s));
}

// ----- PM schedules (§79.3, the list's Change…) -----

export type PmBulkChange =
  | { field: "assignee"; person: string | null }
  | { field: "team"; team: string | null }
  | { field: "active"; active: boolean }
  | { field: "interval"; count: number; unit: PmIntervalUnit };

export type PmBulkField = PmBulkChange["field"];

export interface BulkPmRow {
  id: string;
  fields: Fields;
  zone: string;
  /** The due date of its last generated work order (the form's "Next due date"). */
  lastDue: number | null;
}

function pmFormPatch(row: BulkPmRow, edit: Partial<PmFormValues>): Payload {
  const before = formFromSchedule(row.fields, row.lastDue, row.zone);
  const version = checklistOf(row.fields.checklist)?.version ?? 0;
  return pmPatchFor(before, { ...before, ...edit }, row.zone, version);
}

/** The update of the single edit `change` on one schedule, or why there is none. */
export function planPmRow(
  row: BulkPmRow,
  change: PmBulkChange,
  actor: Actor | null,
  checks: SiteChecks = {},
): Payload | SkipReason {
  let patch: Payload;
  switch (change.field) {
    case "active":
      patch = pmActivePatch(row.fields, change.active);
      break;
    case "assignee":
      patch = pmFormPatch(row, { assignee_id: change.person ?? "" });
      break;
    case "team":
      patch = pmFormPatch(row, { team_id: change.team ?? "" });
      break;
    case "interval":
      if (row.fields.mode === "meter") return "meter_schedule";
      patch = pmFormPatch(row, {
        interval_count: String(change.count),
        interval_unit: change.unit,
      });
      break;
  }
  if (Object.keys(patch).length === 0) return "same";
  if (
    actor === null ||
    !canWrite(actor, "pm_schedule", "update", { ...row.fields, id: row.id }, patch).ok
  ) {
    return "not_allowed";
  }
  const site = siteCheck(
    checks,
    str(row.fields, "site_id") ?? "",
    change.field === "assignee" ? change.person : undefined,
    change.field === "team" ? change.team : undefined,
  );
  if (site) return site;
  if (pmSchemaProblem("update", patch) !== null) return "invalid";
  return patch;
}

/** One bulk change of the picked schedules: an update per changed row. */
export function planPmBulk(
  rows: readonly BulkPmRow[],
  change: PmBulkChange,
  actor: Actor | null,
  checks: SiteChecks = {},
): BulkPlan {
  const plan: BulkPlan = { changes: [], skips: [] };
  for (const row of rows) {
    const out = planPmRow(row, change, actor, checks);
    if (typeof out === "string") plan.skips.push({ id: row.id, reason: out });
    else {
      plan.changes.push({
        id: row.id,
        writes: [{ entity: "pm_schedule", entity_id: row.id, kind: "update", payload: out }],
      });
    }
  }
  return plan;
}

// ----- PM for many assets (§79.3, the Assets list) -----

export interface BulkPmAsset {
  id: string;
  siteId: string;
}

export interface PmCreateContext extends SiteChecks {
  zoneOf(siteId: string): string;
  /** The live meters on the device. */
  meters: readonly MeterRow[];
  /** The site of a procedure (null: the organization's); absent or undefined: unknown. */
  procedureSite?(procedureId: string): string | null | undefined;
}

/** How a counter is matched on another asset: the same name (any case or spacing) and unit. */
function meterKey(m: Pick<MeterRow, "name" | "unit">): string {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  return `${norm(m.name)}|${norm(m.unit)}`;
}

/** The counter of `assetId` like `template` (the one picked in the form), if it has one. */
export function matchingCounter(
  meters: readonly MeterRow[],
  assetId: string,
  template: Pick<MeterRow, "name" | "unit">,
): MeterRow | undefined {
  const key = meterKey(template);
  return counterMetersOf(meters, assetId).find((m) => meterKey(m) === key);
}

/**
 * The form's values for one asset: its own asset, site and counter (the one like the form's),
 * never a round. The schedule `/pm/new` would make for that asset with the same inputs.
 */
export function pmValuesFor(
  values: PmFormValues,
  asset: BulkPmAsset,
  meterId: string | null,
): PmFormValues {
  return {
    ...values,
    asset_id: asset.id,
    site_id: asset.siteId,
    asset_ids: [],
    trigger:
      values.trigger.trigger === "meter" && meterId !== null
        ? { ...values.trigger, meter_id: meterId }
        : values.trigger,
  };
}

/**
 * One `pm_schedule` per asset from one form (contracts §79.3): its site, its asset and — for a
 * meter rule — its own counter like the one chosen; assets without one are skipped and named.
 */
export function planPmCreate(
  assets: readonly BulkPmAsset[],
  values: PmFormValues,
  actor: Actor | null,
  ctx: PmCreateContext,
): BulkPlan {
  const plan: BulkPlan = { changes: [], skips: [] };
  const meterRule = values.trigger.trigger === "meter";
  const template = meterRule ? ctx.meters.find((m) => m.id === values.trigger.meter_id) : undefined;
  for (const asset of assets) {
    const skip = (reason: SkipReason) => plan.skips.push({ id: asset.id, reason });
    if (actor === null || !canWrite(actor, "pm_schedule", "create", { site_id: asset.siteId }).ok) {
      skip("not_allowed");
      continue;
    }
    let meterId: string | null = null;
    if (meterRule) {
      const own = template ? matchingCounter(ctx.meters, asset.id, template) : undefined;
      if (!own) {
        skip("no_meter");
        continue;
      }
      meterId = own.id;
    }
    const site = siteCheck(ctx, asset.siteId, values.assignee_id, values.team_id);
    if (site) {
      skip(site);
      continue;
    }
    if (values.procedure_id !== "" && ctx.procedureSite) {
      const procSite = ctx.procedureSite(values.procedure_id);
      if (procSite !== undefined && procSite !== null && procSite !== asset.siteId) {
        skip("procedure_site");
        continue;
      }
    }
    const payload = createPmPayload(pmValuesFor(values, asset, meterId), ctx.zoneOf(asset.siteId));
    if (pmSchemaProblem("create", payload) !== null) {
      skip("invalid");
      continue;
    }
    plan.changes.push({
      id: asset.id,
      writes: [{ entity: "pm_schedule", kind: "create", payload }],
    });
  }
  return plan;
}

// ----- writing -----

/** The changes in `writeMany` chunks of `BULK_CHUNK` rows; a row's writes never split. */
export function chunkChanges(changes: readonly PlannedChange[], size = BULK_CHUNK): LocalWrite[][] {
  const out: LocalWrite[][] = [];
  for (let i = 0; i < changes.length; i += size) {
    out.push(changes.slice(i, i + size).flatMap((c) => c.writes));
  }
  return out;
}
