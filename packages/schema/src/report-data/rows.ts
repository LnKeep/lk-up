// A replica's records as the reports read them (contracts §42, §91.1, §91.3): work orders, their
// status transitions, requests, stock movements, labour entries and other costs, stops, a PM
// schedule's current due date and the asset / location / site rows of the trees. Pure; moved here
// from the web (`lib/reports.ts`, `lib/downtime.ts`, `lib/pm.ts`, `lib/assets.tsx`) unchanged so
// the server reads a scheduled report's records the same way (the web re-exports them).

import {
  ASSET_KINDS,
  ASSET_STATUSES,
  type AssetKind,
  type AssetStatus,
  CRITICALITIES,
  type Criticality,
  DOWNTIME_REASONS,
  type DowntimeReason,
  type DowntimeSource,
  downtimeReasonOf,
  downtimeSourceOf,
  type MovementReason,
  type Priority,
  pmCurrentDue,
  pmPlanOf,
  type RequestStatus,
  type WoStatus,
  type WoType,
} from "../index.ts";
import type { AssetRow, LocationRow, SiteRow } from "./asset-tree.ts";
import { isMovementReason, isPriority, isRequestStatus, isWoStatus, isWoType } from "./lists.ts";
import { type EditableLike, fieldString, type RowLike, type StateLike } from "./state.ts";

// ----- work orders, requests, movements, labour, costs -----

export interface WoRow {
  id: string;
  site_id: string;
  number: string | null;
  title: string;
  type: WoType;
  status: WoStatus;
  priority: Priority;
  asset_id: string | null;
  created_at: number | null;
  due_at: number | null;
  /** Done's time (the field), a fallback when the transitions are gone. */
  closed_at: number | null;
  source_pm_id: string | null;
  /** Contracts §89: the label scan it asks for; absent = none (kept off the goldens). */
  require_scan?: string;
  /** Contracts §82: its id in the CMMS it was imported from; absent = made here (kept off the goldens). */
  external_ref?: string;
  /** Contracts §166, §169.5: a quick fix; absent = not one (kept off the goldens). */
  quick_fix?: true;
}

export interface TransitionRow {
  work_order_id: string;
  to_status: WoStatus;
  at: number;
}

export interface RequestRow {
  id: string;
  site_id: string;
  status: RequestStatus;
  asset_id: string | null;
  created_at: number | null;
}

export interface MovementInput {
  id: string;
  site_id: string;
  part_id: string;
  delta: number;
  reason: MovementReason;
  work_order_id: string | null;
  unit_cost_at: number | null;
  at: number;
  /** A retract row or a retracted one: not counted. */
  live: boolean;
}

/** `labor_entry` (contracts §40), when the schema has it. */
export interface LaborRow {
  id: string;
  work_order_id: string;
  person_id: string;
  minutes: number;
  rate_at: number | null;
  /** The day worked, else the moment written. */
  worked_on: number;
  live: boolean;
}

/** `additional_cost` (contracts §40), when the schema has it. */
export interface CostRow {
  id: string;
  work_order_id: string;
  amount: number;
  label: string;
  at: number;
  live: boolean;
}

function str(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Record<string, unknown>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * A work order as the reports read it. Contracts §82.2: the reported time is `reported_at` when
 * the work order carries one (imported history: when the old CMMS had it reported), else
 * `created_at` — the one place the reports read it (`coalesce(reported_at, created_at)`).
 */
export function woFromState(s: EditableLike): WoRow {
  const f = s.fields;
  return {
    id: s.entity_id,
    site_id: str(f, "site_id") ?? "",
    number: str(f, "number"),
    title: str(f, "title") ?? "",
    type: isWoType(f.type) ? f.type : "corrective",
    status: isWoStatus(f.status) ? f.status : "open",
    priority: isPriority(f.priority) ? f.priority : "medium",
    asset_id: str(f, "asset_id"),
    created_at: num(f, "reported_at") ?? num(f, "created_at"),
    due_at: num(f, "due_at"),
    closed_at: num(f, "closed_at"),
    source_pm_id: str(f, "source_pm_id"),
    ...(f.require_scan === "close" || f.require_scan === "both" || f.require_scan === "start"
      ? { require_scan: f.require_scan }
      : {}),
    ...(str(f, "external_ref") ? { external_ref: str(f, "external_ref") as string } : {}),
    ...(f.quick_fix === true || f.quick_fix === 1 ? { quick_fix: true as const } : {}),
  };
}

/** Live transitions (a retracted one is left out). */
export function transitionsOf(states: Iterable<StateLike>): TransitionRow[] {
  const out: TransitionRow[] = [];
  for (const s of states) {
    if (s.cls !== "row" || s.retracted_by !== null) continue;
    const f = s.fields;
    const wo = str(f, "work_order_id");
    const at = num(f, "at");
    if (wo && at !== null && isWoStatus(f.to_status) && !str(f, "retracts")) {
      out.push({ work_order_id: wo, to_status: f.to_status, at });
    }
  }
  return out;
}

export function requestFromState(s: EditableLike): RequestRow {
  const f = s.fields;
  return {
    id: s.entity_id,
    site_id: str(f, "site_id") ?? "",
    status: isRequestStatus(f.status) ? f.status : "new",
    asset_id: str(f, "asset_id"),
    created_at: num(f, "created_at"),
  };
}

export function movementFromRow(r: RowLike): MovementInput | null {
  const f = r.fields;
  const part = str(f, "part_id");
  const delta = num(f, "delta");
  const at = num(f, "at");
  if (!part || delta === null || at === null || !isMovementReason(f.reason)) return null;
  return {
    id: r.entity_id,
    site_id: str(f, "site_id") ?? "",
    part_id: part,
    delta,
    reason: f.reason,
    work_order_id: str(f, "work_order_id"),
    unit_cost_at: num(f, "unit_cost_at"),
    at,
    live: r.retracted_by === null && !str(f, "retracts"),
  };
}

export function laborFromRow(r: RowLike): LaborRow | null {
  const f = r.fields;
  const wo = str(f, "work_order_id");
  const minutes = num(f, "minutes");
  const at = num(f, "at");
  if (!wo || minutes === null || at === null) return null;
  return {
    id: r.entity_id,
    work_order_id: wo,
    person_id: str(f, "person_id") ?? "",
    minutes,
    rate_at: num(f, "rate_at"),
    worked_on: num(f, "worked_on") ?? at,
    live: r.retracted_by === null && !str(f, "retracts"),
  };
}

/**
 * Whether the plant has at least one live labour entry (contracts §156.2): a `labor_entry` row that
 * is neither retracted nor a retract itself. Stops at the first one.
 */
export function hasLiveLabour(states: Iterable<StateLike>): boolean {
  for (const s of states) {
    if (s.cls === "row" && laborFromRow(s)?.live) return true;
  }
  return false;
}

export function costFromRow(r: RowLike): CostRow | null {
  const f = r.fields;
  const wo = str(f, "work_order_id");
  const amount = num(f, "amount");
  const at = num(f, "at");
  if (!wo || amount === null || at === null) return null;
  return {
    id: r.entity_id,
    work_order_id: wo,
    amount,
    label: str(f, "label") ?? "",
    at,
    live: r.retracted_by === null && !str(f, "retracts"),
  };
}

/** When a work order reached a status: its newest live transition to it, else Done's field. */
export function reachedAt(
  wo: WoRow,
  status: "done" | "closed",
  byWo: Map<string, TransitionRow[]>,
): { at: number | null; fromTransition: boolean } {
  const list = byWo.get(wo.id) ?? [];
  let latest: number | null = null;
  for (const t of list)
    if (t.to_status === status && (latest === null || t.at > latest)) latest = t.at;
  if (latest !== null) return { at: latest, fromTransition: true };
  // No transitions kept (retention, or a record made before them): Done's time stands for both
  // when the status agrees.
  const finished =
    status === "done" ? wo.status === "done" || wo.status === "closed" : wo.status === "closed";
  if (list.length === 0 && finished && wo.closed_at !== null)
    return { at: wo.closed_at, fromTransition: false };
  return { at: null, fromTransition: false };
}

export function transitionsByWo(
  transitions: readonly TransitionRow[],
): Map<string, TransitionRow[]> {
  const out = new Map<string, TransitionRow[]>();
  for (const t of transitions) {
    const list = out.get(t.work_order_id) ?? [];
    list.push(t);
    out.set(t.work_order_id, list);
  }
  return out;
}

// ----- stops (contracts §29) -----

export interface DowntimeEvent {
  id: string;
  site_id: string;
  asset_id: string;
  started_at: number;
  /** Null while the machine is still down. */
  ended_at: number | null;
  reason: DowntimeReason;
  /** A configurable reason (contracts §86.1), meaningful only with `reason = other`. */
  reason_def_id: string | null;
  note: string | null;
  request_id: string | null;
  work_order_id: string | null;
  reported_by: string | null;
  /** `device` on a stop a LineKeeper On device recorded (contracts §147), else null. */
  source: DowntimeSource | null;
  deleted: boolean;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isDowntimeReason(value: unknown): value is DowntimeReason {
  return typeof value === "string" && (DOWNTIME_REASONS as readonly string[]).includes(value);
}

/**
 * An event from a replica record's fields. The replica keeps what the ops carried (no column
 * defaults): a missing reason reads as `unspecified` (`downtimeReasonOf`, contracts §144), a
 * missing start as 0.
 */
export function downtimeFromFields(
  id: string,
  fields: Readonly<Record<string, unknown>>,
): DowntimeEvent {
  return {
    id,
    site_id: text(fields.site_id) ?? "",
    asset_id: text(fields.asset_id) ?? "",
    started_at: time(fields.started_at) ?? 0,
    ended_at: time(fields.ended_at),
    reason: downtimeReasonOf(fields.reason),
    reason_def_id: text(fields.reason_def_id),
    note: text(fields.note),
    request_id: text(fields.request_id),
    work_order_id: text(fields.work_order_id),
    reported_by: text(fields.reported_by),
    source: downtimeSourceOf(fields.source),
    deleted: fields.deleted_at != null,
  };
}

/** Where the event ends for the arithmetic: its end, or `now` while it is ongoing. */
function endOf(e: Pick<DowntimeEvent, "ended_at">, now: number): number {
  return e.ended_at ?? now;
}

/** How long the machine stood still: the end (or `now`) minus the start, never negative. */
export function durationMs(e: Pick<DowntimeEvent, "started_at" | "ended_at">, now: number): number {
  return Math.max(0, endOf(e, now) - e.started_at);
}

/**
 * The part of the event inside `[from, to)`: an ongoing event counts up to `now`; never
 * negative, never more than the range or the event. Summed over ranges that split one range,
 * it gives the overlap with the whole.
 */
export function overlapMs(
  e: Pick<DowntimeEvent, "started_at" | "ended_at">,
  from: number,
  to: number,
  now: number,
): number {
  const start = Math.max(e.started_at, from);
  const end = Math.min(endOf(e, now), to);
  return Math.max(0, end - start);
}

// ----- PM (contracts §24) -----

/** Due date of a schedule's last generated work order (`last_work_order_id`), when known. */
export function lastDueOf(
  get: ((entity: string, id: string) => StateLike | undefined) | null,
  fields: Readonly<Record<string, unknown>>,
): number | null {
  const lastId = fields.last_work_order_id;
  if (!get || typeof lastId !== "string") return null;
  const due = get("work_order", lastId)?.fields.due_at;
  return typeof due === "number" ? due : null;
}

/** The date a schedule waits for now, from its fields and its last work order's due date. */
export function currentDueOf(
  fields: Readonly<Record<string, unknown>>,
  lastDue: number | null,
  zone: string,
): number | null {
  const plan = pmPlanOf(fields);
  return plan ? pmCurrentDue(plan, lastDue, zone) : null;
}

// ----- assets, locations, sites (contracts §21) -----

export function isAssetStatus(value: unknown): value is AssetStatus {
  return typeof value === "string" && (ASSET_STATUSES as readonly string[]).includes(value);
}

export function isAssetKind(value: unknown): value is AssetKind {
  return typeof value === "string" && (ASSET_KINDS as readonly string[]).includes(value);
}

export function isCriticality(value: unknown): value is Criticality {
  return typeof value === "string" && (CRITICALITIES as readonly string[]).includes(value);
}

export function toAssetRow(s: EditableLike): AssetRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    location_id: fieldString(s, "location_id"),
    parent_id: fieldString(s, "parent_id"),
    name: fieldString(s, "name") ?? "",
    code: fieldString(s, "code"),
    kind: isAssetKind(s.fields.kind) ? s.fields.kind : "machine",
    status: isAssetStatus(s.fields.status) ? s.fields.status : "operational",
    criticality: isCriticality(s.fields.criticality) ? s.fields.criticality : null,
    manufacturer: fieldString(s, "manufacturer"),
    model: fieldString(s, "model"),
    serial: fieldString(s, "serial"),
    photo_blob_sha: fieldString(s, "photo_blob_sha"),
    category_id: fieldString(s, "category_id"),
    vendor_id: fieldString(s, "vendor_id"),
    warranty_until:
      typeof s.fields.warranty_until === "number" && Number.isFinite(s.fields.warranty_until)
        ? s.fields.warranty_until
        : null,
    service_contract: fieldString(s, "service_contract"),
    purchase_date: fieldString(s, "purchase_date"),
    purchase_cost: finiteOrNull(s.fields.purchase_cost),
    expected_life_months: finiteOrNull(s.fields.expected_life_months),
  };
}

/** A finite number, else null (contracts §102.1). */
function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function toLocationRow(s: EditableLike): LocationRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    parent_id: fieldString(s, "parent_id"),
    name: fieldString(s, "name") ?? "",
    code: fieldString(s, "code"),
    plan_blob_sha: fieldString(s, "plan_blob_sha"),
  };
}

export function toSiteRow(s: EditableLike): SiteRow {
  return { id: s.entity_id, name: fieldString(s, "name") ?? "", code: fieldString(s, "code") };
}
