// Saved reports and dashboards (contracts §91.2) as the web reads and writes them: the rows the
// replica holds (one's own and the shared ones of the sites where one is a manager — the matrix
// decides what arrives), who may change one (its owner while a manager there: the same
// `canWrite` the authority runs), and the writes. A spec is normalized before it is written, so
// the authority's payload schema (`reportSpecProblem`) never refuses what the builder saves.

import {
  type Actor,
  canWrite,
  DASHBOARD_BLOCKS,
  DASHBOARD_ITEMS_MAX,
  DASHBOARD_PERIODS,
  type DashboardBlock,
  type DashboardItem,
  type DashboardPeriod,
  normalizeReportSpec,
  REPORT_NAME_MAX,
  type ReportSpec,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useReplica } from "../sync/replica.ts";

export interface SavedReportRow {
  id: string;
  person_id: string;
  /** Null = all of the reader's sites. */
  site_id: string | null;
  shared: boolean;
  name: string;
  spec: ReportSpec;
  deleted: boolean;
}

export interface DashboardRow {
  id: string;
  person_id: string;
  site_id: string | null;
  shared: boolean;
  name: string;
  items: DashboardItem[];
  period: DashboardPeriod;
  deleted: boolean;
}

function isBlock(value: unknown): value is DashboardBlock {
  return typeof value === "string" && (DASHBOARD_BLOCKS as readonly string[]).includes(value);
}

/** The tiles a dashboard can draw: known blocks and reports, at most `DASHBOARD_ITEMS_MAX`. */
export function dashboardItemsOf(value: unknown): DashboardItem[] {
  if (!Array.isArray(value)) return [];
  const out: DashboardItem[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const wide = item.wide === true ? { wide: true } : {};
    if (item.kind === "report" && typeof item.report_id === "string") {
      out.push({ kind: "report", report_id: item.report_id, ...wide });
    } else if (item.kind === "block" && isBlock(item.block)) {
      out.push({ kind: "block", block: item.block, ...wide });
    }
    if (out.length >= DASHBOARD_ITEMS_MAX) break;
  }
  return out;
}

export function savedReportOf(s: EditableState): SavedReportRow {
  return {
    id: s.entity_id,
    person_id: fieldString(s, "person_id") ?? "",
    site_id: fieldString(s, "site_id"),
    shared: s.fields.shared === true,
    name: fieldString(s, "name") ?? "",
    spec: normalizeReportSpec(s.fields.spec),
    deleted: s.fields.deleted_at != null,
  };
}

export function dashboardOf(s: EditableState): DashboardRow {
  const period = s.fields.period;
  return {
    id: s.entity_id,
    person_id: fieldString(s, "person_id") ?? "",
    site_id: fieldString(s, "site_id"),
    shared: s.fields.shared === true,
    name: fieldString(s, "name") ?? "",
    items: dashboardItemsOf(s.fields.items),
    period: (DASHBOARD_PERIODS as readonly unknown[]).includes(period)
      ? (period as DashboardPeriod)
      : "month",
    deleted: s.fields.deleted_at != null,
  };
}

const byName = <T extends { name: string; id: string }>(a: T, b: T) =>
  a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every saved report the replica holds, deleted ones too (a dashboard names them), by name. */
export function useSavedReports(): SavedReportRow[] {
  const states = useReplica("saved_report");
  return useMemo(
    () =>
      states
        .filter((s): s is EditableState => s.cls === "editable")
        .map(savedReportOf)
        .sort(byName),
    [states],
  );
}

export function useDashboards(): DashboardRow[] {
  const states = useReplica("dashboard");
  return useMemo(
    () =>
      states
        .filter((s): s is EditableState => s.cls === "editable")
        .map(dashboardOf)
        .sort(byName),
    [states],
  );
}

/** Whether `actor` may change (or delete) the row: the owner while a manager where it applies. */
export function mayEditSaved(
  actor: Actor | null,
  entity: "saved_report" | "dashboard",
  row: { person_id: string; site_id: string | null; shared: boolean },
): boolean {
  if (!actor) return false;
  return canWrite(actor, entity, "update", row, { name: "x" }).ok;
}

/** Whether `actor` may save a report or a dashboard of their own over `site` (null = all sites). */
export function maySave(actor: Actor | null, site: string | null): boolean {
  if (!actor) return false;
  return canWrite(actor, "saved_report", "create", {
    person_id: actor.person_id,
    site_id: site,
    shared: false,
  }).ok;
}

/** A name as it is saved: trimmed, inner spaces squeezed, at most `REPORT_NAME_MAX`. */
export function cleanName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, REPORT_NAME_MAX);
}

export function createReportWrite(
  personId: string,
  name: string,
  site: string | null,
  shared: boolean,
  spec: ReportSpec,
): LocalWrite {
  return {
    entity: "saved_report",
    kind: "create",
    // `shared` always travels: the replica keeps what the op carried, not the column default.
    payload: {
      person_id: personId,
      site_id: site,
      shared,
      name: cleanName(name),
      spec: normalizeReportSpec(spec),
    },
  };
}

export function updateReportWrite(
  id: string,
  patch: Partial<{ name: string; site_id: string | null; shared: boolean; spec: ReportSpec }>,
): LocalWrite {
  const payload: Record<string, unknown> = { ...patch };
  if (patch.name !== undefined) payload.name = cleanName(patch.name);
  if (patch.spec !== undefined) payload.spec = normalizeReportSpec(patch.spec);
  return { entity: "saved_report", entity_id: id, kind: "update", payload };
}

export function createDashboardWrite(
  personId: string,
  name: string,
  site: string | null,
  shared: boolean,
  items: readonly DashboardItem[],
  period: DashboardPeriod,
): LocalWrite {
  return {
    entity: "dashboard",
    kind: "create",
    payload: {
      person_id: personId,
      site_id: site,
      shared,
      name: cleanName(name),
      items: dashboardItemsOf(items),
      period,
    },
  };
}

export function updateDashboardWrite(
  id: string,
  patch: Partial<{
    name: string;
    site_id: string | null;
    shared: boolean;
    items: readonly DashboardItem[];
    period: DashboardPeriod;
  }>,
): LocalWrite {
  const payload: Record<string, unknown> = { ...patch };
  if (patch.name !== undefined) payload.name = cleanName(patch.name);
  if (patch.items !== undefined) payload.items = dashboardItemsOf(patch.items);
  return { entity: "dashboard", entity_id: id, kind: "update", payload };
}

/** The tiles with one moved a place up (`-1`) or down (`+1`); unchanged at an end. */
export function moveItem(
  items: readonly DashboardItem[],
  index: number,
  delta: -1 | 1,
): DashboardItem[] {
  const to = index + delta;
  if (index < 0 || index >= items.length || to < 0 || to >= items.length) return [...items];
  const out = [...items];
  const [moved] = out.splice(index, 1);
  if (moved) out.splice(to, 0, moved);
  return out;
}
