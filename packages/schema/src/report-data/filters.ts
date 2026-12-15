// The report builder's filters for the three datasets that have no list of their own (contracts
// §91.1): stops (downtime), stock movements and labour entries. The other four datasets filter
// with their list's own filter (`lists.ts`: work orders, PM schedules, requests, assets);
// these three follow the same pattern — a `QuerySpec` the list query keeps in the saved report,
// pure rows and one filter function each, a conjunction of one test per filter key (so the
// filters commute, which `filters.test.ts` checks for all seven).

import { MOVEMENT_REASONS, WO_TYPES } from "../index.ts";
import { type ListQuery, type QuerySpec, resolveMe } from "./list-query.ts";
import type { PlaceIndex } from "./places.ts";

// ----- downtime -----

export const DOWNTIME_STATES = ["ongoing", "ended"] as const;

export const DOWNTIME_REPORT_SPEC: QuerySpec = {
  filters: [
    { key: "asset" },
    { key: "location" },
    // a built-in reason's code, or a configurable reason's id
    { key: "reason" },
    { key: "state", values: DOWNTIME_STATES, single: true },
    { key: "reporter" },
  ],
  sorts: [],
};

/** A stop as the builder filters it. */
export interface DowntimeReportRow {
  id: string;
  siteId: string;
  assetId: string;
  /** The built-in reason, or the configurable reason's id when the stop names one. */
  reasonKey: string;
  ongoing: boolean;
  reporterId: string | null;
}

export interface PlaceContext {
  personId: string | null;
  places: PlaceIndex;
}

export function filterDowntimeRows(
  rows: readonly DowntimeReportRow[],
  query: ListQuery,
  ctx: PlaceContext,
): DowntimeReportRow[] {
  const f = query.filters;
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const locations = f.location ? ctx.places.locationSet(f.location) : null;
  const reasons = f.reason ? new Set(f.reason) : null;
  const state = f.state?.[0];
  const reporters = f.reporter ? new Set(resolveMe(f.reporter, ctx.personId)) : null;
  return rows.filter((r) => {
    if (assets && !assets.has(r.assetId)) return false;
    if (locations) {
      const where = ctx.places.locationOfAsset(r.assetId);
      if (!where || !locations.has(where)) return false;
    }
    if (reasons && !reasons.has(r.reasonKey)) return false;
    if (state && r.ongoing !== (state === "ongoing")) return false;
    if (reporters && !reporters.has(r.reporterId ?? "anonymous")) return false;
    return true;
  });
}

// ----- stock movements -----

export const MOVEMENT_REPORT_SPEC: QuerySpec = {
  filters: [
    { key: "part" },
    { key: "reason", values: MOVEMENT_REASONS },
    // the work order's asset and everything under it
    { key: "asset" },
    { key: "person" },
  ],
  sorts: [],
};

export interface MovementReportRow {
  id: string;
  siteId: string;
  partId: string;
  reason: string;
  /** The asset of the work order the movement was made on; null without one. */
  assetId: string | null;
  by: string | null;
}

export function filterMovementRows(
  rows: readonly MovementReportRow[],
  query: ListQuery,
  ctx: PlaceContext,
): MovementReportRow[] {
  const f = query.filters;
  const parts = f.part ? new Set(f.part) : null;
  const reasons = f.reason ? new Set(f.reason) : null;
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const people = f.person ? new Set(resolveMe(f.person, ctx.personId)) : null;
  return rows.filter((r) => {
    if (parts && !parts.has(r.partId)) return false;
    if (reasons && !reasons.has(r.reason)) return false;
    if (assets && !(r.assetId && assets.has(r.assetId))) return false;
    if (people && !(r.by && people.has(r.by))) return false;
    return true;
  });
}

// ----- labour -----

export const LABOUR_REPORT_SPEC: QuerySpec = {
  filters: [
    { key: "person" },
    // the work order's asset and everything under it
    { key: "asset" },
    { key: "type", values: WO_TYPES },
    // `none` or a team id: the work order's team
    { key: "team" },
  ],
  sorts: [],
};

export interface LabourReportRow {
  id: string;
  siteId: string;
  personId: string;
  assetId: string | null;
  type: string;
  teamId: string | null;
}

export function filterLabourRows(
  rows: readonly LabourReportRow[],
  query: ListQuery,
  ctx: PlaceContext,
): LabourReportRow[] {
  const f = query.filters;
  const people = f.person ? new Set(resolveMe(f.person, ctx.personId)) : null;
  const assets = f.asset ? ctx.places.assetSet(f.asset) : null;
  const types = f.type ? new Set(f.type) : null;
  const teams = f.team ? new Set(f.team) : null;
  return rows.filter((r) => {
    if (people && !people.has(r.personId)) return false;
    if (assets && !(r.assetId && assets.has(r.assetId))) return false;
    if (types && !types.has(r.type)) return false;
    if (teams && !teams.has(r.teamId ?? "none")) return false;
    return true;
  });
}
