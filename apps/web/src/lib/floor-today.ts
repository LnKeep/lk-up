// «Today on the floor» (contracts §169.1): what the manager's Home counts of the day, from the
// replica — the remarks sent, seen and fixed, the quick fixes with their minutes, the operators'
// checks (contracts §170.5), the checks asked by moment, done in time and missed (§171.5) and the washdowns
// with the ones that had a No (§172.4). Pure, no React. *Today* is the site's calendar day in its own zone
// (each record by its own site); the three remark counts are events (a remark sent, seen and fixed today counts in all three) and leave
// floor-only remarks out for every role: a manager's device holds none, an administrator's holds
// them, and the number of those comes from the server (`lib/floor-remarks.ts`).

import { dateInZone, laborFromRow } from "@lkup/schema/report-data";
import type { EditableState, EntityState } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import { liveWashdowns, siteCheckCounts } from "./check-due.ts";
import type { DowntimeEvent } from "./downtime.ts";
import { liveChecks, liveRuns, noCountOf } from "./inspections.ts";
import { isFloorOnlyState, isRemarkState } from "./remarks.ts";

export interface FloorToday {
  /** Remarks created today. */
  sent: number;
  /** Remarks whose earliest live «Seen» is today. */
  seen: number;
  /** Remarks whose earliest live «Fixed» is today. */
  fixed: number;
  /** Quick fixes closed today. */
  quickFixes: number;
  /** Their labour, in minutes. */
  quickFixMinutes: number;
  /** Operator checks run today (live ones, in their site's day). */
  checks: number;
  /** The No answers among them (a No is `pass === false`; the count is derived, never stored). */
  checksNo: number;
  /** Contracts §171.5: the moments of today at which a machine's check was asked (each in its site's day). */
  checksAsked: number;
  /** … of which a check was made in time. */
  checksOnTime: number;
  /** … whose minutes ran out with no check (a later check does not undo it). */
  checksMissed: number;
  /** Contracts §172.4: washdowns recorded today — the live `washdown` comments, with a checklist or without (each in its machine's site day). */
  washdowns: number;
  /** … of which the crew's run had at least one No (the Nos are remarks and count once, in `sent`). */
  washdownsNo: number;
}

export interface FloorTodayInput {
  /** Every request the replica holds: plain ones and remarks. */
  requests: readonly EditableState[];
  /** The replica's whole comment table. */
  comments: readonly EntityState[];
  workOrders: readonly EditableState[];
  /** The replica's whole labour table. */
  labor: readonly EntityState[];
  /** The replica's whole `inspection` table (retract rows included). */
  inspections: readonly EntityState[];
  /** Contracts §171.5: what the moments are read from — the machines, their procedures, the sites' shifts and every stop. */
  assets: readonly EditableState[];
  procedures: readonly EditableState[];
  shifts: readonly EditableState[];
  stops: readonly DowntimeEvent[];
  now: number;
  /** A site's IANA zone. */
  zoneOf(siteId: string): string;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Whether a work order state is a quick fix (the column is `true`, or 1 from a database). */
export function isQuickFixState(wo: EditableState): boolean {
  return wo.fields.quick_fix === true || wo.fields.quick_fix === 1;
}

export function floorToday(input: FloorTodayInput): FloorToday {
  const { now, zoneOf } = input;
  const isToday = (at: number | null, siteId: string | null): boolean => {
    if (at === null || siteId === null) return false;
    const zone = zoneOf(siteId);
    return dateInZone(at, zone) === dateInZone(now, zone);
  };
  const out: FloorToday = {
    sent: 0,
    seen: 0,
    fixed: 0,
    quickFixes: 0,
    quickFixMinutes: 0,
    checks: 0,
    checksNo: 0,
    checksAsked: 0,
    checksOnTime: 0,
    checksMissed: 0,
    washdowns: 0,
    washdownsNo: 0,
  };

  const siteOf = new Map<string, string | null>();
  for (const r of input.requests) {
    if (r.fields.deleted_at != null || !isRemarkState(r) || isFloorOnlyState(r)) continue;
    const site = fieldString(r, "site_id");
    siteOf.set(r.entity_id, site);
    if (isToday(num(r.fields.created_at), site)) out.sent += 1;
  }

  // The earliest live comment of each kind per remark (a repeat by another person is not its first).
  const first: Record<"seen" | "fixed", Map<string, number>> = {
    seen: new Map(),
    fixed: new Map(),
  };
  for (const c of input.comments) {
    if (c.cls !== "row" || c.retracted_by !== null || c.fields.retracts != null) continue;
    const kind = c.fields.kind;
    if (kind !== "seen" && kind !== "fixed") continue;
    const id = c.fields.entity_id;
    const at = num(c.fields.at);
    if (c.fields.entity !== "request" || typeof id !== "string" || at === null) continue;
    if (!siteOf.has(id)) continue;
    const map = first[kind];
    if (at < (map.get(id) ?? Number.POSITIVE_INFINITY)) map.set(id, at);
  }
  for (const [id, at] of first.seen) if (isToday(at, siteOf.get(id) ?? null)) out.seen += 1;
  for (const [id, at] of first.fixed) if (isToday(at, siteOf.get(id) ?? null)) out.fixed += 1;

  const quick = new Set<string>();
  for (const wo of input.workOrders) {
    if (wo.fields.deleted_at != null || !isQuickFixState(wo)) continue;
    if (isToday(num(wo.fields.closed_at), fieldString(wo, "site_id"))) quick.add(wo.entity_id);
  }
  out.quickFixes = quick.size;
  if (quick.size > 0) {
    for (const row of input.labor) {
      if (row.cls !== "row") continue;
      const labor = laborFromRow(row);
      if (labor?.live && quick.has(labor.work_order_id)) out.quickFixMinutes += labor.minutes;
    }
  }
  for (const check of liveChecks(input.inspections)) {
    if (!isToday(num(check.fields.at), fieldString(check, "site_id"))) continue;
    out.checks += 1;
    out.checksNo += noCountOf(check);
  }
  // Contracts §171.5: the moments of today (the machine's own site day) and how each went.
  const asked = siteCheckCounts({
    assets: input.assets,
    procedures: input.procedures,
    shifts: input.shifts,
    stops: input.stops,
    comments: input.comments,
    inspections: input.inspections,
    now,
    zoneOf,
    within: (at, siteId) => isToday(at, siteId),
  });
  out.checksAsked = asked.asked;
  out.checksOnTime = asked.onTime;
  out.checksMissed = asked.missed;

  // Contracts §172.4: the washdowns of today — the comments (the washdown is that comment, written with a
  // run where the machine has a list and alone where it has none) and the runs with a No. The Nos are
  // remarks and count once, in `sent`; Checks no longer sees runs (`liveChecks`).
  const siteOfAsset = new Map<string, string>();
  for (const asset of input.assets) {
    const site = fieldString(asset, "site_id");
    if (site !== null && asset.fields.deleted_at == null) siteOfAsset.set(asset.entity_id, site);
  }
  for (const row of liveWashdowns(input.comments, (id) => siteOfAsset.has(id))) {
    if (isToday(num(row.fields.at), siteOfAsset.get(String(row.fields.entity_id)) ?? null)) {
      out.washdowns += 1;
    }
  }
  for (const run of liveRuns(input.inspections)) {
    if (noCountOf(run) === 0) continue;
    if (isToday(num(run.fields.at), fieldString(run, "site_id"))) out.washdownsNo += 1;
  }
  return out;
}
