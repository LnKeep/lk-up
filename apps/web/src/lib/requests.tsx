// What the request screens share (plan 4.1, 4.2; contracts §22): the wording and lamp of a
// request status, the list order, the age of a report, asset and location labels from the
// replica, and the due date of a work order made from a request.

import { useLingui } from "@lingui/react/macro";
import type { RequestStatus } from "@lkup/schema";
import { isRequestStatus } from "@lkup/schema/report-data";
import type { EditableState } from "@lkup/sync";
import { StatusBadge, type StatusTone } from "@lkup/ui";
import { fieldString } from "../sync/replica.ts";
import { endOfDayMs } from "./wo-form.ts";
import { priorityOf, usePersonNames } from "./work-orders.tsx";

// Lives in @lkup/schema (contracts §91.3); kept here by name.
export { isRequestStatus };

/** The status of a request state; an unknown value reads as `new`. */
export function requestStatusOf(req: EditableState): RequestStatus {
  const value = req.fields.status;
  return isRequestStatus(value) ? value : "new";
}

/** Wording for the statuses; a hook because the lingui macro binds `t` to the component. */
export function useRequestStatusLabels(): Record<RequestStatus, string> {
  const { t } = useLingui();
  return {
    new: t`New`,
    accepted: t`Accepted`,
    merged: t`Merged`,
    rejected: t`Rejected`,
  };
}

/** A new request waits for someone (amber); accepted is work in hand (green); the rest are off. */
export function requestTone(status: RequestStatus): StatusTone {
  switch (status) {
    case "new":
      return "warn";
    case "accepted":
      return "run";
    default:
      return "neutral";
  }
}

export function RequestStatusBadge({ status, testId }: { status: RequestStatus; testId?: string }) {
  const labels = useRequestStatusLabels();
  return (
    <StatusBadge tone={requestTone(status)} data-status={status} data-testid={testId}>
      {labels[status]}
    </StatusBadge>
  );
}

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;

export function reportedAt(req: EditableState): number {
  const value = Number(req.fields.created_at);
  return Number.isFinite(value) ? value : 0;
}

/** The list order: the most urgent first (critical → low), then the newest. */
export function compareRequests(a: EditableState, b: EditableState): number {
  const priority = PRIORITY_RANK[priorityOf(a)] - PRIORITY_RANK[priorityOf(b)];
  if (priority !== 0) return priority;
  return reportedAt(b) - reportedAt(a);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "5 minutes ago", "hace 3 horas": the age of a report in the reader's language. */
export function formatAge(since: number, now: number, locale: string): string {
  const elapsed = Math.max(0, now - since);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (elapsed >= DAY) return rtf.format(-Math.floor(elapsed / DAY), "day");
  if (elapsed >= HOUR) return rtf.format(-Math.floor(elapsed / HOUR), "hour");
  return rtf.format(-Math.floor(elapsed / MINUTE), "minute");
}

/** Who reported it: the person, the name an anonymous reporter left, or "Anonymous". */
export function useReporterName(): (req: EditableState) => string {
  const { t } = useLingui();
  const people = usePersonNames();
  const someone = t`Someone`;
  return (req) => {
    const id = fieldString(req, "reporter_id");
    // Contracts §124.2: a reporter whose row this replica does not hold is «Someone», not an id.
    // Contracts §165.1: a remark carries its writer's name (an operator reads no colleague's person
    // row), which is read before «Someone».
    if (id) return people.get(id) ?? fieldString(req, "reporter_name") ?? someone;
    return fieldString(req, "reporter_name") ?? t`Anonymous`;
  };
}

/** `A-0042 · Press 4`, or the name alone while the asset has no code yet. */
export function assetLabel(asset: EditableState | undefined): string | null {
  if (!asset) return null;
  const name = fieldString(asset, "name") ?? "";
  const code = fieldString(asset, "code");
  return code ? `${code} · ${name}` : name;
}

/** `REQ-12 · Belt noise`, or the title alone while it is not numbered. */
export function requestLabel(req: EditableState): string {
  const title = fieldString(req, "title") ?? "";
  const number = fieldString(req, "number");
  return number ? `${number} · ${title}` : title;
}

/**
 * The last millisecond of a calendar day (`YYYY-MM-DD` from a date input) in the site's time
 * zone, as unix ms: what a work order's `due_at` holds. An unknown zone falls back to UTC.
 */
export function zonedEndOfDay(date: string, timeZone: string): number | null {
  return endOfDayMs(date, timeZone);
}
