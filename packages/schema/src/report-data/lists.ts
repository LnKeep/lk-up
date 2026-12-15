// The lists' rows and filters (contracts §56) that a report reads (contracts §91.1, §91.3): the
// work orders, the PM schedules, the requests and the assets — each list's `QuerySpec`, its row
// read from a replica state and its filter function, exactly as the list filters (the builder's
// filters by contract). Pure; moved here from the web's `lib/lists/*.tsx` unchanged so the server
// runs a scheduled report with the same code (the web re-exports them; the filter bars' words,
// the columns and the sorts stay in the web).

import {
  ASSET_STATUSES,
  MOVEMENT_REASONS,
  type MovementReason,
  PM_SCHEDULE_MODES,
  type PmIntervalUnit,
  type PmScheduleMode,
  PRIORITIES,
  type Priority,
  REQUEST_STATUSES,
  type RequestStatus,
  WO_STATUSES,
  WO_TYPES,
  type WoStatus,
  type WoType,
} from "../index.ts";
import { type AssetRow, fold } from "./asset-tree.ts";
import { boundsCache, parsePeriod, periodMatcher } from "./dates.ts";
import { type ListQuery, type QuerySpec, resolveMe } from "./list-query.ts";
import type { PlaceIndex } from "./places.ts";
import { type EditableLike, fieldString } from "./state.ts";

// ----- the enums as read from a record -----

export function isWoStatus(value: unknown): value is WoStatus {
  return typeof value === "string" && (WO_STATUSES as readonly string[]).includes(value);
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === "string" && (PRIORITIES as readonly string[]).includes(value);
}

export function isWoType(value: unknown): value is WoType {
  return typeof value === "string" && (WO_TYPES as readonly string[]).includes(value);
}

export function isRequestStatus(value: unknown): value is RequestStatus {
  return typeof value === "string" && (REQUEST_STATUSES as readonly string[]).includes(value);
}

export function isMovementReason(value: unknown): value is MovementReason {
  return typeof value === "string" && (MOVEMENT_REASONS as readonly string[]).includes(value);
}

/** Open work: neither done nor closed. */
export function isOpenWork(status: WoStatus): boolean {
  return status !== "done" && status !== "closed";
}

// ----- work orders -----
export const WO_DUE_BUCKETS = ["overdue", "today", "week", "none"] as const;
/** Contracts §78.4: the approval filter's one value. */
export const WO_APPROVAL_VALUES = ["waiting"] as const;
/** Contracts §97.3: the links filter — a parent with children, a duplicate of another. */
export const WO_LINK_VALUES = ["has_children", "duplicate"] as const;
/** Contracts §169.5: the fix filter's one value — the quick fixes of §166. */
export const WO_FIX_VALUES = ["quick"] as const;

export const WO_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "status", values: WO_STATUSES },
    { key: "priority", values: PRIORITIES },
    { key: "type", values: WO_TYPES },
    { key: "assignee" },
    { key: "asset" },
    { key: "location" },
    { key: "category" },
    // Contracts §69.4: `mine` (the person's teams), `none` or a team id.
    { key: "team" },
    // Contracts §77.4: `none` or a template id.
    { key: "template" },
    // Contracts §78.4: `waiting` — held for an approval nobody has decided yet.
    { key: "approval", values: WO_APPROVAL_VALUES, single: true },
    // Contracts §97.3: `has_children` or `duplicate`.
    { key: "links", values: WO_LINK_VALUES, single: true },
    // Contracts §169.5: `quick` — a quick fix (a finished work order a mechanic recorded in one tap).
    { key: "fix", values: WO_FIX_VALUES, single: true },
    { key: "due", values: WO_DUE_BUCKETS, single: true },
    { key: "created", single: true },
    { key: "pm", single: true },
  ],
  sorts: ["due", "priority", "created", "updated", "number"],
  search: true,
};

/** A work order as the list filters, sorts and prints it. */
export interface WoListRow {
  id: string;
  number: string | null;
  /** The number with its digit runs padded, so `WO-9` sorts before `WO-10` as plain text. */
  numberKey: string;
  title: string;
  status: WoStatus;
  priority: Priority;
  type: WoType;
  siteId: string;
  assetId: string | null;
  assetLabel: string;
  /** A round's other assets (contracts §62), in order; absent on a work order with one asset. */
  roundAssetIds?: readonly string[];
  assigneeId: string | null;
  assigneeName: string;
  categoryId: string | null;
  /** The team (contracts §69.2) and its name ("" without one). */
  teamId: string | null;
  teamName: string;
  /** The template it was made from (contracts §77.2); absent or null without one. */
  templateId?: string | null;
  /** Contracts §78.5: the hold's words (a configurable reason's label); "" without a hold. */
  holdLabel?: string;
  /** Contracts §78.4: held for an approval a manager has not decided. */
  waitingApproval?: boolean;
  /** Contracts §96.4: done without the close scan it asked for (§89). */
  withoutScan?: boolean;
  /** Contracts §97.3: the parent of a live child link; a live duplicate of another. */
  hasChildren?: boolean;
  isDuplicate?: boolean;
  /** Contracts §166, §169.5: a quick fix. */
  quickFix?: boolean;
  pmId: string | null;
  due: number | null;
  created: number;
  updated: number;
}

export interface WoRowLookups {
  assetLabel(id: string | null): string;
  personName(id: string): string;
  /** Contracts §62: the other assets of a round (none when the work order has one). */
  roundAssets?(workOrderId: string): readonly string[] | undefined;
  /** Contracts §69: a team's name (deleted teams too); "" when unknown. */
  teamName?(id: string): string;
  /** Contracts §78.5: the words of the work order's hold; null without one. */
  holdLabel?(state: EditableLike): string | null;
  /** Contracts §78.4: whether it waits for a manager's approval. */
  waitingApproval?(id: string): boolean;
  /** Contracts §96.4: whether it was done without the close scan it asked for. */
  withoutScan?(state: EditableLike): boolean;
  /** Contracts §97.3: what its links make it (a parent with children, a duplicate). */
  links?(id: string): { hasChildren: boolean; isDuplicate: boolean };
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** `WO-12` → `WO-000000000012`: plain text order is then natural order. */
export function naturalKey(text: string | null): string {
  return (text ?? "").replace(/\d+/g, (d) => d.padStart(12, "0")).toLowerCase();
}

export function woListRow(state: EditableLike, lookups: WoRowLookups): WoListRow {
  const f = state.fields;
  const number = fieldString(state, "number");
  const assetId = fieldString(state, "asset_id");
  const assigneeId = fieldString(state, "assignee_id");
  const teamId = fieldString(state, "team_id");
  const round = lookups.roundAssets?.(state.entity_id);
  return {
    ...(round && round.length > 0 ? { roundAssetIds: round } : {}),
    id: state.entity_id,
    number,
    numberKey: naturalKey(number),
    title: fieldString(state, "title") ?? "",
    status: isWoStatus(f.status) ? f.status : "open",
    priority: isPriority(f.priority) ? f.priority : "medium",
    type: isWoType(f.type) ? f.type : "corrective",
    siteId: fieldString(state, "site_id") ?? "",
    assetId,
    assetLabel: lookups.assetLabel(assetId),
    assigneeId,
    assigneeName: assigneeId ? lookups.personName(assigneeId) : "",
    categoryId: fieldString(state, "category_id"),
    teamId,
    teamName: teamId ? (lookups.teamName?.(teamId) ?? "") : "",
    templateId: fieldString(state, "template_id"),
    holdLabel: lookups.holdLabel?.(state) ?? "",
    waitingApproval: lookups.waitingApproval?.(state.entity_id) ?? false,
    withoutScan: lookups.withoutScan?.(state) ?? false,
    hasChildren: lookups.links?.(state.entity_id).hasChildren ?? false,
    isDuplicate: lookups.links?.(state.entity_id).isDuplicate ?? false,
    quickFix: f.quick_fix === true || f.quick_fix === 1,
    pmId: fieldString(state, "source_pm_id"),
    due: num(f.due_at),
    created: num(f.created_at) ?? 0,
    updated: num(f.updated_at) ?? num(f.created_at) ?? 0,
  };
}

export interface WoFilterContext {
  personId: string | null;
  now: number;
  zoneOf(siteId: string): string;
  places: PlaceIndex;
  /** Contracts §69.4: the live teams the person is a member of (`team=mine`). */
  myTeams?: ReadonlySet<string>;
}

function setOf(values: readonly string[] | undefined): ReadonlySet<string> | null {
  return values && values.length > 0 ? new Set(values) : null;
}

/** The search words: folded, split on spaces. */
export function searchWords(q: string): string[] {
  return fold(q).split(/\s+/).filter(Boolean);
}

/** Every row the query lets through, in the rows' order. */
export function filterWorkOrders(
  rows: readonly WoListRow[],
  query: ListQuery,
  ctx: WoFilterContext,
): WoListRow[] {
  const f = query.filters;
  const statuses = setOf(f.status);
  const priorities = setOf(f.priority);
  const types = setOf(f.type);
  const assignees = f.assignee ? new Set(resolveMe(f.assignee, ctx.personId)) : null;
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const locations = f.location ? ctx.places.locationSet(f.location) : null;
  const categories = setOf(f.category);
  const teams = setOf(f.team);
  const templates = setOf(f.template);
  const approval = f.approval?.[0];
  const links = f.links?.[0];
  const fix = f.fix?.[0];
  const due = f.due?.[0];
  const bounds = boundsCache(ctx.now);
  const period = f.created?.[0] ? parsePeriod(f.created[0]) : null;
  const created = period ? periodMatcher(period, ctx.now) : null;
  const pm = f.pm?.[0];
  const words = searchWords(query.q);
  return rows.filter((r) => {
    if (statuses && !statuses.has(r.status)) return false;
    if (priorities && !priorities.has(r.priority)) return false;
    if (types && !types.has(r.type)) return false;
    if (assignees && !assignees.has(r.assigneeId ?? "unassigned")) return false;
    // Contracts §62.5: a round matches by any of its assets.
    if (
      assets &&
      !(r.assetId && assets.has(r.assetId)) &&
      !(r.roundAssetIds ?? []).some((id) => assets.has(id))
    )
      return false;
    if (locations) {
      const where = ctx.places.locationOfAsset(r.assetId);
      if (!where || !locations.has(where)) return false;
    }
    if (categories && !categories.has(r.categoryId ?? "none")) return false;
    if (teams) {
      const mine = teams.has("mine") && r.teamId !== null && (ctx.myTeams?.has(r.teamId) ?? false);
      if (!mine && !teams.has(r.teamId ?? "none")) return false;
    }
    if (templates && !templates.has(r.templateId ?? "none")) return false;
    if (approval === "waiting" && r.waitingApproval !== true) return false;
    if (links === "has_children" && r.hasChildren !== true) return false;
    if (links === "duplicate" && r.isDuplicate !== true) return false;
    if (fix === "quick" && r.quickFix !== true) return false;
    if (due) {
      if (due === "none") {
        if (r.due !== null) return false;
      } else {
        if (r.due === null) return false;
        if (due === "overdue") {
          if (!(r.due < ctx.now && isOpenWork(r.status))) return false;
        } else {
          const b = bounds(ctx.zoneOf(r.siteId));
          const [from, to] =
            due === "today" ? [b.todayStart, b.todayEnd] : [b.weekStart, b.weekEnd];
          if (r.due < from || r.due > to) return false;
        }
      }
    }
    if (created && !created(r.created, ctx.zoneOf(r.siteId))) return false;
    if (pm) {
      if (pm === "any" ? r.pmId === null : pm === "none" ? r.pmId !== null : r.pmId !== pm) {
        return false;
      }
    }
    if (words.length > 0) {
      const hay = fold(`${r.number ?? ""} ${r.title} ${r.assetLabel}`);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** critical = 3 … low = 0: ascending is the least urgent first. */
export const PRIORITY_VALUE: Record<Priority, number> = { low: 0, medium: 1, high: 2, critical: 3 };

// ----- PM schedules -----

export const PM_DUE_BUCKETS = ["overdue", "next7", "next30"] as const;

export const PM_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "active", values: ["active", "paused"], single: true },
    { key: "asset" },
    { key: "assignee" },
    { key: "due", values: PM_DUE_BUCKETS, single: true },
    { key: "mode", values: PM_SCHEDULE_MODES },
  ],
  sorts: ["due", "title"],
};

export interface PmListRow {
  id: string;
  title: string;
  siteId: string;
  assetId: string | null;
  asset: string | null;
  count: number;
  unit: PmIntervalUnit;
  /** `meter` for a meter schedule (contracts §54). */
  mode: PmScheduleMode;
  due: number | null;
  zone: string;
  assigneeId: string | null;
  assignee: string | null;
  active: boolean;
  /** A meter schedule's fields (contracts §54); null for a calendar one. */
  meter: Readonly<Record<string, unknown>> | null;
  /** Contracts §58.6: the unit of a meter schedule's meter ("h"), for the CSV and the print. */
  meterUnit?: string;
  /** Contracts §58.6: the meter value it is due at, as the list shows it; null = not known yet. */
  meterDue?: number | null;
  /** Contracts §98.2: the titles of the schedules that absorb it («absorbed by Monthly»). */
  absorbedBy?: readonly string[];
}

export interface PmFilterContext {
  personId: string | null;
  now: number;
  places: PlaceIndex;
}

export function filterSchedules(
  rows: readonly PmListRow[],
  query: ListQuery,
  ctx: PmFilterContext,
): PmListRow[] {
  const f = query.filters;
  const active = f.active?.[0];
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const assignees = f.assignee ? new Set(resolveMe(f.assignee, ctx.personId)) : null;
  const due = f.due?.[0];
  const modes = f.mode ? new Set<string>(f.mode) : null;
  const bounds = boundsCache(ctx.now);
  return rows.filter((r) => {
    if (active && r.active !== (active === "active")) return false;
    if (assets && !(r.assetId && assets.has(r.assetId))) return false;
    if (assignees && !assignees.has(r.assigneeId ?? "unassigned")) return false;
    if (modes && !modes.has(r.mode)) return false;
    if (due) {
      if (r.due === null) return false;
      if (due === "overdue") {
        if (!(r.due < ctx.now)) return false;
      } else {
        const b = bounds(r.zone);
        const end = due === "next7" ? b.next7End : b.next30End;
        // What is due between now and the end of the 7th (30th) day from today, overdue included.
        if (r.due > end) return false;
      }
    }
    return true;
  });
}

// ----- requests -----

export const REQUEST_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "status", values: REQUEST_STATUSES },
    { key: "priority", values: PRIORITIES },
    { key: "asset" },
    { key: "location" },
    { key: "reporter" },
    { key: "created", single: true },
  ],
  sorts: ["created", "priority"],
};

export interface RequestListRow {
  id: string;
  number: string | null;
  numberKey: string;
  title: string;
  status: RequestStatus;
  priority: Priority;
  siteId: string;
  assetId: string | null;
  locationId: string | null;
  /** The asset column: `A-0042 · Press 4`, "Location: Hall 1" or "—" (contracts §39). */
  where: string;
  reporterId: string | null;
  reporterName: string;
  created: number;
}

export interface RequestRowLookups {
  where(assetId: string | null, locationId: string | null): string;
  reporter(state: EditableLike): string;
}

export function requestListRow(state: EditableLike, lookups: RequestRowLookups): RequestListRow {
  const f = state.fields;
  const number = fieldString(state, "number");
  const assetId = fieldString(state, "asset_id");
  const locationId = fieldString(state, "location_id");
  const created = Number(f.created_at);
  return {
    id: state.entity_id,
    number,
    numberKey: naturalKey(number),
    title: fieldString(state, "title") ?? "",
    status: isRequestStatus(f.status) ? f.status : "new",
    priority: isPriority(f.priority) ? f.priority : "medium",
    siteId: fieldString(state, "site_id") ?? "",
    assetId,
    locationId,
    where: lookups.where(assetId, locationId),
    reporterId: fieldString(state, "reporter_id"),
    reporterName: lookups.reporter(state),
    created: Number.isFinite(created) ? created : 0,
  };
}

export interface RequestFilterContext {
  personId: string | null;
  now: number;
  zoneOf(siteId: string): string;
  places: PlaceIndex;
}

/**
 * Every row the query lets through. `ignore` leaves filters out (the triage tabs count the
 * requests of each status under every other filter).
 */
export function filterRequests(
  rows: readonly RequestListRow[],
  query: ListQuery,
  ctx: RequestFilterContext,
  ignore: readonly string[] = [],
): RequestListRow[] {
  const f = query.filters;
  const on = (key: string) => !ignore.includes(key) && (f[key]?.length ?? 0) > 0;
  const statuses = on("status") ? new Set(f.status) : null;
  const priorities = on("priority") ? new Set(f.priority) : null;
  const assets = on("asset") && f.asset ? ctx.places.assetSet(f.asset) : null;
  const locations = on("location") && f.location ? ctx.places.locationSet(f.location) : null;
  const reporters =
    on("reporter") && f.reporter ? new Set(resolveMe(f.reporter, ctx.personId)) : null;
  const period = on("created") && f.created?.[0] ? parsePeriod(f.created[0]) : null;
  const created = period ? periodMatcher(period, ctx.now) : null;
  return rows.filter((r) => {
    if (statuses && !statuses.has(r.status)) return false;
    if (priorities && !priorities.has(r.priority)) return false;
    if (assets && !(r.assetId && assets.has(r.assetId))) return false;
    if (locations) {
      // The place the report names, or where its machine stands.
      const own = r.locationId;
      const machine = ctx.places.locationOfAsset(r.assetId);
      if (!(own && locations.has(own)) && !(machine && locations.has(machine))) return false;
    }
    if (reporters && !reporters.has(r.reporterId ?? "anonymous")) return false;
    if (created && !created(r.created, ctx.zoneOf(r.siteId))) return false;
    return true;
  });
}

// ----- assets -----

const DAY = 86_400_000;
/** The reminder's window (the server's sweep and the list filter «Ending within 30 days»). */
export const WARRANTY_REMIND_DAYS = 30;

/** The asset list's Warranty filter values. */
export const WARRANTY_FILTERS = ["active", "ending", "ended", "none"] as const;
export type WarrantyFilter = (typeof WARRANTY_FILTERS)[number];

/** Whether a warranty ending at `until` matches one value of the Warranty filter at `now`. */
export function warrantyMatches(
  until: number | null | undefined,
  value: string,
  now: number,
): boolean {
  const has = typeof until === "number" && Number.isFinite(until);
  switch (value) {
    case "none":
      return !has;
    case "active":
      return has && until >= now;
    case "ending":
      return has && until >= now && until - now <= WARRANTY_REMIND_DAYS * DAY;
    case "ended":
      return has && until < now;
    default:
      return true;
  }
}

export const ASSET_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "status", values: ASSET_STATUSES },
    { key: "category" },
    { key: "location" },
    { key: "warranty", values: WARRANTY_FILTERS, single: true },
  ],
  sorts: ["code", "name", "status"],
  search: true,
};

export function filterAssets(
  assets: readonly AssetRow[],
  query: ListQuery,
  places: PlaceIndex,
  now: number = Date.now(),
): AssetRow[] {
  const f = query.filters;
  const warranty = f.warranty?.[0] ?? null;
  const statuses = f.status ? new Set<string>(f.status) : null;
  const categories = f.category ? new Set(f.category) : null;
  const locations = f.location ? places.locationSet(f.location) : null;
  const words = fold(query.q).split(/\s+/).filter(Boolean);
  return assets.filter((a) => {
    if (statuses && !statuses.has(a.status)) return false;
    if (categories && !categories.has(a.category_id ?? "none")) return false;
    if (warranty && !warrantyMatches(a.warranty_until, warranty, now)) return false;
    if (locations) {
      const where = places.locationOfAsset(a.id);
      if (!where || !locations.has(where)) return false;
    }
    if (words.length > 0) {
      const hay = fold(
        [a.name, a.code, a.serial, a.model, a.manufacturer].filter(Boolean).join(" \u0000 "),
      );
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}
