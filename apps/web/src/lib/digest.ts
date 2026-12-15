// The manager's daily digest (contracts §73.1) in the app: the server sends counts, never text.
// One line per count — the same sentences the digest email uses (`email:digest_<count>`, copied
// to the server by `tools/notify-texts.ts`) — and each count opens its filtered list through the
// §56 URL query. "Yesterday" is the day before the digest's site date (`params.date`).

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { EditableState } from "@lkup/sync";
import { serializeListQuery } from "./list-query.ts";
import { ASSET_LIST_SPEC } from "./lists/assets.tsx";
import { addDays } from "./lists/dates.ts";
import { PART_LIST_SPEC } from "./lists/parts.tsx";
import { REQUEST_LIST_SPEC } from "./lists/requests.tsx";
import { TOOL_LIST_SPEC } from "./lists/tools.tsx";
import { VENDOR_LIST_SPEC } from "./lists/vendors.tsx";
import { WO_LIST_SPEC } from "./lists/work-orders.tsx";
import { remarksListPath } from "./remarks.ts";

/** The counts of a digest, in the order the app and the email list them. */
export const DIGEST_COUNTS = [
  "open",
  "overdue",
  "due_today",
  "done_yesterday",
  "new_requests",
  "parts_low",
  "pm_generated",
  // Contracts §84.3: assets whose warranty ends within the next 30 days.
  "warranties_ending",
  // Contracts §110.6: vendor documents expiring within 30 days, tools past their due-back time.
  "vendor_docs_expiring",
  "tools_overdue",
  // Contracts §169.3: the floor since yesterday 7:00 (floor-only remarks only as a number).
  "remarks_new",
  "remarks_seen",
  "remarks_fixed",
  "quick_fixes",
  "quick_fix_minutes",
  "floor_remarks",
  // Contracts §170.5: the operators' checks since yesterday 7:00 and the No answers among them.
  "checks",
  "checks_no",
  // Contracts §171.5: the checks asked by moment and the ones not done in time — one line of two counts.
  "checks_asked",
  "checks_missed",
  // Contracts §172.4: the washdowns recorded since yesterday 7:00 (the 23rd of the 24 params).
  "washdowns",
] as const;
export type DigestCount = (typeof DIGEST_COUNTS)[number];
/** The counts that have a line of their own: `checks_missed` is said on `checks_asked`'s line. */
export type DigestLineCount = Exclude<DigestCount, "checks_missed">;
export const DIGEST_LINE_COUNTS: readonly DigestLineCount[] = DIGEST_COUNTS.filter(
  (c): c is DigestLineCount => c !== "checks_missed",
);

/**
 * One line per count (`{n}`) and the email's dashboard line; context `digest`. The checks-asked line
 * says two counts, `{asked}` and `{missed}`, and is shown only when a check was asked.
 */
export const DIGEST_LINES: Record<DigestLineCount | "dashboard", MessageDescriptor> = {
  open: msg({ message: "Open work orders: {n}", context: "digest", comment: "email:digest_open" }),
  overdue: msg({ message: "Overdue: {n}", context: "digest", comment: "email:digest_overdue" }),
  due_today: msg({
    message: "Due today: {n}",
    context: "digest",
    comment: "email:digest_due_today",
  }),
  done_yesterday: msg({
    message: "Done yesterday: {n}",
    context: "digest",
    comment: "email:digest_done_yesterday",
  }),
  new_requests: msg({
    message: "New requests since yesterday 7:00: {n}",
    context: "digest",
    comment: "email:digest_new_requests",
  }),
  parts_low: msg({
    message: "Parts below minimum: {n}",
    context: "digest",
    comment: "email:digest_parts_low",
  }),
  pm_generated: msg({
    message: "PM work orders generated yesterday: {n}",
    context: "digest",
    comment: "email:digest_pm_generated",
  }),
  warranties_ending: msg({
    message: "Warranties ending within 30 days: {n}",
    context: "digest",
    comment: "email:digest_warranties_ending",
  }),
  vendor_docs_expiring: msg({
    message: "Vendor documents expiring within 30 days: {n}",
    context: "digest",
    comment: "email:digest_vendor_docs_expiring",
  }),
  tools_overdue: msg({
    message: "Tools overdue: {n}",
    context: "digest",
    comment: "email:digest_tools_overdue",
  }),
  remarks_new: msg({
    message: "Remarks sent since yesterday 7:00: {n}",
    context: "digest",
    comment: "email:digest_remarks_new",
  }),
  remarks_seen: msg({
    message: "Remarks seen: {n}",
    context: "digest",
    comment: "email:digest_remarks_seen",
  }),
  remarks_fixed: msg({
    message: "Remarks fixed: {n}",
    context: "digest",
    comment: "email:digest_remarks_fixed",
  }),
  quick_fixes: msg({
    message: "Quick fixes: {n}",
    context: "digest",
    comment: "email:digest_quick_fixes",
  }),
  quick_fix_minutes: msg({
    message: "Quick fix time: {n} min",
    context: "digest",
    comment: "email:digest_quick_fix_minutes",
  }),
  floor_remarks: msg({
    message: "Floor-only remarks since yesterday 7:00: {n} (text not shown)",
    context: "digest",
    comment: "email:digest_floor_remarks",
  }),
  checks: msg({
    message: "Checks since yesterday 7:00: {n}",
    context: "digest",
    comment: "email:digest_checks",
  }),
  checks_no: msg({
    message: "No answers in the checks: {n}",
    context: "digest",
    comment: "email:digest_checks_no",
  }),
  checks_asked: msg({
    message: "Checks asked since yesterday 7:00: {asked} · not done in time: {missed}",
    context: "digest",
    comment: "email:digest_checks_asked",
  }),
  washdowns: msg({
    message: "Washdowns since yesterday 7:00: {n}",
    context: "digest",
    comment: "email:digest_washdowns",
  }),
  dashboard: msg({
    message: "Open the dashboard:",
    context: "digest",
    comment: "email:digest_dashboard",
  }),
};

const OPEN = ["open", "in_progress", "on_hold"];

function query(filters: Record<string, string[]>, sort: string | null = null) {
  const desc = sort?.startsWith("-") ?? false;
  return {
    filters,
    sort: sort
      ? { key: desc ? sort.slice(1) : sort, dir: desc ? ("desc" as const) : ("asc" as const) }
      : null,
    q: "",
  };
}

/**
 * Where each count leads: the list with the §56 query that shows those records. The floor-only
 * number leads nowhere (contracts §169.3): a manager's device holds none of those remarks.
 */
export function digestLinks(date: string): Record<DigestCount, string | null> {
  const yesterday = addDays(date, -1);
  const wo = (filters: Record<string, string[]>, sort: string | null = null) => {
    const q = serializeListQuery(query(filters, sort), WO_LIST_SPEC);
    return q ? `/work-orders?${q}` : "/work-orders";
  };
  return {
    open: wo({ status: OPEN }),
    overdue: wo({ due: ["overdue"] }),
    due_today: wo({ status: OPEN, due: ["today"] }),
    done_yesterday: wo({ status: ["done", "closed"] }, "-updated"),
    new_requests: `/requests?${serializeListQuery(
      query({ created: [`${yesterday}..${date}`] }),
      REQUEST_LIST_SPEC,
    )}`,
    parts_low: `/parts?${serializeListQuery(query({ stock: ["below"] }), PART_LIST_SPEC)}`,
    pm_generated: wo({ pm: ["any"], created: [`${yesterday}..${yesterday}`] }),
    warranties_ending: `/assets?${serializeListQuery(
      query({ warranty: ["ending"] }),
      ASSET_LIST_SPEC,
    )}`,
    vendor_docs_expiring: `/settings/vendors?${serializeListQuery(
      query({ documents: ["expiring"] }),
      VENDOR_LIST_SPEC,
    )}`,
    tools_overdue: `/tools?${serializeListQuery(query({ state: ["overdue"] }), TOOL_LIST_SPEC)}`,
    remarks_new: remarksListPath(),
    remarks_seen: remarksListPath(),
    remarks_fixed: remarksListPath(),
    quick_fixes: wo({ fix: ["quick"] }, "-updated"),
    quick_fix_minutes: wo({ fix: ["quick"] }, "-updated"),
    floor_remarks: null,
    // Contracts §170.5: there is no list of checks, only each machine's own story.
    checks: null,
    checks_no: null,
    checks_asked: null,
    checks_missed: null,
    // Contracts §172.4: there is no list of washdowns, only each machine's own story.
    washdowns: null,
  };
}

/** The counts a digest notification carries (0 for a missing one). */
export function digestCounts(n: EditableState): Record<DigestCount, number> {
  const params = (n.fields.params ?? {}) as Record<string, unknown>;
  const out = {} as Record<DigestCount, number>;
  for (const key of DIGEST_COUNTS) {
    const v = params[key];
    out[key] = typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0;
  }
  return out;
}

/** The digest's site date, or null on a row without one. */
export function digestDate(n: EditableState): string | null {
  const v = (n.fields.params as Record<string, unknown> | null | undefined)?.date;
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}
