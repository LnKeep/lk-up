// Downtime as pure functions (plan 3.3 item 9, 4.2; contracts §29): an event read from the
// replica, how long it lasted (an ongoing one up to `now`), how much of it falls into a range,
// the wording of a duration, the ongoing events of an asset, and what a stop reported now does
// to them. The manager's board and the export (§30) use the same functions.

import { type Actor, canWrite, type DowntimeReason } from "@lkup/schema";
import {
  type DowntimeEvent,
  downtimeFromFields,
  durationMs,
  isDowntimeReason,
  overlapMs,
} from "@lkup/schema/report-data";

export type { DowntimeEvent };
// The event, its reading and its arithmetic live in @lkup/schema (contracts §91.3: the server
// reads a scheduled report's stops with the same code); they keep their names here.
export { downtimeFromFields, durationMs, isDowntimeReason, overlapMs };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * `45 min`, `3 h 05 min`, `2 d 4 h`; under a minute `< 1 min`. Whole minutes, rounded down.
 * The unit words read the same in English and Spanish.
 */
export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safe < MINUTE) return "< 1 min";
  if (safe < HOUR) return `${Math.floor(safe / MINUTE)} min`;
  if (safe < DAY) {
    const hours = Math.floor(safe / HOUR);
    const minutes = Math.floor((safe % HOUR) / MINUTE);
    return `${hours} h ${String(minutes).padStart(2, "0")} min`;
  }
  const days = Math.floor(safe / DAY);
  const hours = Math.floor((safe % DAY) / HOUR);
  return `${days} d ${hours} h`;
}

/** Newest start first; ties by id so the order is stable. */
export function compareDowntime(a: DowntimeEvent, b: DowntimeEvent): number {
  return b.started_at - a.started_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** The asset's live events without an end, newest start first (two phones offline = two). */
export function ongoing(events: readonly DowntimeEvent[], assetId: string): DowntimeEvent[] {
  return events
    .filter((e) => e.asset_id === assetId && !e.deleted && e.ended_at === null)
    .sort(compareDowntime);
}

/** The asset's live events, newest start first. */
export function eventsOf(events: readonly DowntimeEvent[], assetId: string): DowntimeEvent[] {
  return events.filter((e) => e.asset_id === assetId && !e.deleted).sort(compareDowntime);
}

/**
 * What "the machine is stopped" on a new request does (contracts §29): a new event when the
 * asset is not down; else the request goes to the newest ongoing event that has no request yet;
 * when every ongoing event already has one, nothing changes.
 */
export type StopPlan = { kind: "create" } | { kind: "link"; id: string } | { kind: "none" };

export function stopPlan(events: readonly DowntimeEvent[], assetId: string): StopPlan {
  const now = ongoing(events, assetId);
  if (now.length === 0) return { kind: "create" };
  const free = now.find((e) => e.request_id === null);
  return free ? { kind: "link", id: free.id } : { kind: "none" };
}

/** Why a start or an end typed in the "Machine stopped" sheet cannot be saved, or null. */
export type DowntimeTimeProblem = "invalid" | "future" | "end_before_start";

export function checkDowntimeTimes(
  startedAt: number | null,
  endedAt: number | null,
  now: number,
): DowntimeTimeProblem | null {
  if (startedAt === null || !Number.isFinite(startedAt) || startedAt < 0) return "invalid";
  // A minute of slack: the field shows minutes, and "now" moved on while the sheet was open.
  if (startedAt > now + MINUTE) return "future";
  if (endedAt !== null && endedAt < startedAt) return "end_before_start";
  return null;
}

/** The event as the permission matrix reads a row. */
export function downtimeRow(e: DowntimeEvent): Record<string, unknown> {
  return {
    id: e.id,
    site_id: e.site_id,
    asset_id: e.asset_id,
    started_at: e.started_at,
    ended_at: e.ended_at,
    reason: e.reason,
    reason_def_id: e.reason_def_id,
    note: e.note,
    request_id: e.request_id,
    work_order_id: e.work_order_id,
    reported_by: e.reported_by,
  };
}

/** One update of one event: what `useSync().write` takes for it. */
export interface DowntimePatch {
  id: string;
  patch: {
    ended_at?: number;
    work_order_id?: string;
    request_id?: string;
    reason?: DowntimeReason;
    reason_def_id?: string;
  };
}

/** A reason chosen when a stop ends (`reasonChoiceFields` of the Reason select; contracts §144). */
export interface EndReasonChoice {
  reason: DowntimeReason;
  reason_def_id: string | null;
}

function allowed(actor: Actor | null, e: DowntimeEvent, patch: Record<string, unknown>): boolean {
  return actor !== null && canWrite(actor, "downtime_event", "update", downtimeRow(e), patch).ok;
}

/**
 * "The machine is running again" (the asset page, the Done sheet; contracts §29): every ongoing
 * event the person may end gets `ended_at = now`, and — from a work order — the work order when
 * it has none. An operator ends any stop of their site, whoever recorded it (contracts §173), and
 * never sets the work order (the matrix); an event the person may not touch (a viewer, another
 * site) is left as it is.
 *
 * `reasonChoice` (contracts §144): the reason picked when the stop ends, written in the same patch
 * as `ended_at` — only to a stop whose reason is `unspecified` (nobody said why; an existing reason
 * is never overwritten), and only when the person may write it (an operator may not: the stop is
 * then ended without it). Choosing `unspecified` changes nothing.
 */
export function endPatches(
  events: readonly DowntimeEvent[],
  actor: Actor | null,
  now: number,
  workOrderId: string | null = null,
  reasonChoice: EndReasonChoice | null = null,
): DowntimePatch[] {
  const out: DowntimePatch[] = [];
  for (const e of events) {
    if (e.deleted || e.ended_at !== null) continue;
    const end = Math.max(now, e.started_at);
    const choice =
      reasonChoice !== null && e.reason === "unspecified" && reasonChoice.reason !== "unspecified"
        ? reasonChoice
        : null;
    const reasonFields: DowntimePatch["patch"] = choice
      ? {
          reason: choice.reason,
          ...(choice.reason_def_id !== null ? { reason_def_id: choice.reason_def_id } : {}),
        }
      : {};
    const base: DowntimePatch["patch"] = { ended_at: end };
    const tries: DowntimePatch["patch"][] = [];
    if (workOrderId && e.work_order_id === null) {
      const withWo = { ...base, work_order_id: workOrderId };
      if (choice) tries.push({ ...withWo, ...reasonFields });
      tries.push(withWo);
    }
    if (choice) tries.push({ ...base, ...reasonFields });
    tries.push(base);
    const patch = tries.find((p) => allowed(actor, e, p));
    if (patch) out.push({ id: e.id, patch });
  }
  return out;
}

/**
 * Whether ending these stops should ask why (contracts §144): the person may end at least one,
 * every one they may end has no reason yet (`unspecified`), and they may write the reason
 * (technician and up; an operator may not). Then the **Reason** select appears beside the button.
 */
export function asksReason(
  events: readonly DowntimeEvent[],
  actor: Actor | null,
  now: number,
  workOrderId: string | null = null,
): boolean {
  const patches = endPatches(events, actor, now, workOrderId);
  if (patches.length === 0) return false;
  return patches.every((p) => {
    const e = events.find((x) => x.id === p.id);
    return (
      e !== undefined &&
      e.reason === "unspecified" &&
      allowed(actor, e, { ended_at: p.patch.ended_at, reason: "breakdown" })
    );
  });
}

/**
 * Accept (contracts §29): the asset's ongoing events linked to the request get the new work
 * order, unless they already name one.
 */
export function acceptPatches(
  events: readonly DowntimeEvent[],
  actor: Actor | null,
  requestId: string,
  workOrderId: string,
): DowntimePatch[] {
  return events
    .filter(
      (e) =>
        !e.deleted && e.ended_at === null && e.request_id === requestId && e.work_order_id === null,
    )
    .filter((e) => allowed(actor, e, { work_order_id: workOrderId }))
    .map((e) => ({ id: e.id, patch: { work_order_id: workOrderId } }));
}
