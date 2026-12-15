// The manager's home as pure functions over the replica (contracts §30; plan 4.2): which machines
// are down now and since when, the downtime of the last seven days (§29 `overlapMs`), the PM work
// due within a week, the open work nobody has, and what was done this week.

import type { EditableState } from "@lkup/sync";
import { compareDowntime, type DowntimeEvent, overlapMs } from "./downtime.ts";
import { isOpenWork, isPriority, statusOf } from "./work-orders.tsx";

const DAY = 86_400_000;
export const WEEK_MS = 7 * DAY;

/** One asset with at least one stop in progress. */
export interface MachineDown {
  asset_id: string;
  /** The earliest start among its ongoing stops. */
  since: number;
  /** Its ongoing stops, newest first (two phones offline = two). */
  events: DowntimeEvent[];
  /** The newest request and work order its ongoing stops name, if any. */
  request_id: string | null;
  work_order_id: string | null;
}

/** Assets down right now, the longest down first. */
export function machinesDown(events: readonly DowntimeEvent[]): MachineDown[] {
  const byAsset = new Map<string, DowntimeEvent[]>();
  for (const e of events) {
    if (e.deleted || e.ended_at !== null || e.asset_id === "") continue;
    const list = byAsset.get(e.asset_id) ?? [];
    list.push(e);
    byAsset.set(e.asset_id, list);
  }
  const out: MachineDown[] = [];
  for (const [asset_id, list] of byAsset) {
    list.sort(compareDowntime);
    out.push({
      asset_id,
      since: Math.min(...list.map((e) => e.started_at)),
      events: list,
      request_id: list.find((e) => e.request_id !== null)?.request_id ?? null,
      work_order_id: list.find((e) => e.work_order_id !== null)?.work_order_id ?? null,
    });
  }
  return out.sort((a, b) => a.since - b.since || (a.asset_id < b.asset_id ? -1 : 1));
}

/** How long machines stood still inside `[now - 7 days, now)`, every stop's share summed. */
export function downtimeLastWeekMs(events: readonly DowntimeEvent[], now: number): number {
  let total = 0;
  for (const e of events) {
    if (!e.deleted) total += overlapMs(e, now - WEEK_MS, now, now);
  }
  return total;
}

function dueAt(wo: EditableState): number | null {
  const v = wo.fields.due_at;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Open work orders the PM generator made (`source_pm_id`) that are due within a week or overdue,
 * the earliest due first.
 */
export function pmDueThisWeek(workOrders: readonly EditableState[], now: number): EditableState[] {
  return workOrders
    .filter((wo) => typeof wo.fields.source_pm_id === "string" && isOpenWork(statusOf(wo)))
    .filter((wo) => {
      const due = dueAt(wo);
      return due !== null && due < now + WEEK_MS;
    })
    .sort(
      (a, b) =>
        (dueAt(a) ?? 0) - (dueAt(b) ?? 0) ||
        (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0),
    );
}

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Open work orders without an assignee: the most urgent first, then the oldest. */
export function unassignedWork(workOrders: readonly EditableState[]): EditableState[] {
  const rank = (wo: EditableState) =>
    isPriority(wo.fields.priority) ? PRIORITY_RANK[wo.fields.priority] : PRIORITY_RANK.medium;
  const created = (wo: EditableState) => Number(wo.fields.created_at) || 0;
  return workOrders
    .filter((wo) => isOpenWork(statusOf(wo)) && typeof wo.fields.assignee_id !== "string")
    .sort((a, b) => rank(a) - rank(b) || created(a) - created(b));
}

/**
 * Work orders done in the last seven days: done or closed, with `closed_at` (written by Done)
 * inside the week.
 */
export function doneThisWeek(workOrders: readonly EditableState[], now: number): number {
  return workOrders.filter((wo) => {
    const status = statusOf(wo);
    const at = wo.fields.closed_at;
    return (
      (status === "done" || status === "closed") && typeof at === "number" && at >= now - WEEK_MS
    );
  }).length;
}
