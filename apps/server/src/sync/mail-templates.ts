// Contracts §92: the preview of Settings → Mail templates. The page sends the kind, the language and
// the subject and intro being edited; the server answers the message exactly as the email channel
// would build it (`emailMessage` of `notify-texts.ts`) for a made-up notification of that kind, so
// the administrator sees the real subject, the intro over the generated facts, the link and the
// sign-off. The sample's values are plain data (codes and names), the same in both languages.

import {
  checkMailTemplate,
  type MailTemplateCheck,
  type MailTemplateLocale,
  type MailTemplateText,
  mailPlaceholders,
  type NotificationKind,
  type NotificationParams,
} from "@lkup/schema";
import { type EmailMessage, emailMessage, type TextableNotification } from "./notify-texts.ts";

/** A made-up id for the sample's link. */
export const SAMPLE_ID = "01JSAMPLE0000000000000000A";

/** The record a kind's notification opens, for the sample's link; a work order otherwise. */
const SAMPLE_ENTITY: Readonly<Partial<Record<NotificationKind, string>>> = {
  request_new: "request",
  // Contracts §165.5: a remark is a request row; its notice opens the remark's page.
  remark_new: "request",
  remark_seen: "request",
  remark_fixed: "request",
  request_accepted: "request",
  request_rejected: "request",
  stock_negative: "part",
  stock_low: "part",
  device_pending: "pair_request",
  daily_digest: "site",
  warranty_ending: "asset",
  // Contracts §101.7, §110: a vendor document opens the vendor, the PO notices the PO, a tool its asset.
  vendor_document_expiring: "vendor",
  po_approval_requested: "purchase_order",
  po_drafted: "purchase_order",
  po_approved: "purchase_order",
  po_rejected: "purchase_order",
  tool_overdue: "asset",
  // Contracts §116.11: a paused webhook opens its page in Settings → Webhooks.
  webhook_paused: "webhook",
  // Contracts §119.14: a rule that switched itself off opens its page in Settings → Automations.
  automation_paused: "automation",
  // Contracts §119.6: the sample notice is a rule that tells about a new request.
  automation_notice: "request",
};

/** The number a record of each entity carries in the sample. */
const SAMPLE_NUMBER: Readonly<Record<string, string>> = {
  request: "REQ-0042",
  part: "P-0007",
  asset: "A-0012",
  purchase_order: "PO-0031",
  work_order: "WO-1042",
};

/**
 * Placeholders a kind's sample leaves out because their presence picks another sentence than the
 * usual one: `{by}` on `wo_assigned` means "added you as a helper" (contracts §40), on `wo_done` a
 * contractor marked it done (§110.5), on `checklist_out_of_limits` a contractor's answer (§114.5);
 * `{name}` on `tool_overdue` is the leads' copy (§110.4).
 */
const SAMPLE_WITHOUT: Readonly<Partial<Record<NotificationKind, readonly string[]>>> = {
  wo_assigned: ["by"],
  wo_done: ["by"],
  checklist_out_of_limits: ["by"],
  tool_overdue: ["name"],
};

/** The value of each placeholder in a sample (its `kind` param is the device kind). */
const SAMPLE_VALUES: Readonly<Record<string, string>> = {
  title: "Replace the conveyor belt",
  by: "Ann Lee",
  reason: "Parts are not in stock",
  pm_number: "WO-1038",
  stock: "2",
  minimum: "5",
  wo_number: "WO-1042",
  item: "Belt tension",
  asset: "Packer 3",
  name: "Line 2 tablet",
  ip: "192.168.1.40",
  excerpt: "Can you check the belt before Friday?",
  text: "Belt tightened",
  team: "Mechanics",
  site: "Main plant",
  open: "12",
  overdue: "3",
  due_today: "4",
  done_yesterday: "6",
  new_requests: "2",
  parts_low: "1",
  pm_generated: "5",
  warranties_ending: "1",
  vendor_docs_expiring: "1",
  tools_overdue: "2",
  remarks_new: "3",
  remarks_seen: "2",
  remarks_fixed: "1",
  quick_fixes: "2",
  quick_fix_minutes: "45",
  floor_remarks: "1",
  checks: "12",
  checks_no: "2",
  checks_asked: "8",
  checks_missed: "1",
  washdowns: "5",
  reorder: "8",
  vendor: "Valley Supply",
  document: "Certificate of insurance",
  until: "2026-11-30",
  // Contracts §119.22: the rule a notice comes from, the minutes waited, the status now (a raw
  // status: the line says it in words) and the rule's own note.
  rule: "Route requests",
  minutes: "30",
  to: "in_progress",
  note: "Please look at it first",
};

/** A made-up notification of `kind` with a value for each of its placeholders. */
export function sampleNotification(kind: NotificationKind): TextableNotification {
  const entity = SAMPLE_ENTITY[kind] ?? "work_order";
  const without = SAMPLE_WITHOUT[kind] ?? [];
  const params: NotificationParams = {};
  for (const name of mailPlaceholders(kind)) {
    if (without.includes(name)) continue;
    if (name === "number") params.number = SAMPLE_NUMBER[entity] ?? "WO-1042";
    else if (name === "device") params.kind = "phone";
    else params[name] = SAMPLE_VALUES[name] ?? name;
  }
  // Contracts §119.22: the variants of the two automation kinds are keyed on a param that is not a
  // placeholder; the sample says the first line and the first reason.
  if (kind === "automation_notice") params.line = "request_created";
  if (kind === "automation_paused") params.reason = "failing";
  // The digest's email lists all its counts, beyond the three of its line.
  if (kind === "daily_digest") {
    for (const count of [
      "done_yesterday",
      "new_requests",
      "parts_low",
      "pm_generated",
      "warranties_ending",
      "vendor_docs_expiring",
      "tools_overdue",
      "remarks_new",
      "remarks_seen",
      "remarks_fixed",
      "quick_fixes",
      "quick_fix_minutes",
      "floor_remarks",
      "checks",
      "checks_no",
      "checks_asked",
      "checks_missed",
      "washdowns",
    ]) {
      params[count] = SAMPLE_VALUES[count] ?? "0";
    }
  }
  return { kind, entity, entity_id: SAMPLE_ID, params };
}

export type MailPreview =
  | { ok: true; message: EmailMessage; placeholders: readonly string[] }
  | { ok: false; field: "subject" | "intro"; check: Exclude<MailTemplateCheck, { ok: true }> };

/**
 * The message a notification of `kind` would be mailed as in `locale` under `template` (null or
 * blank fields = the default), or the first field the kind refuses.
 */
export function previewMail(
  kind: NotificationKind,
  locale: MailTemplateLocale,
  template: MailTemplateText | null,
  linkUrl: string | null,
): MailPreview {
  for (const field of ["subject", "intro"] as const) {
    const text = template?.[field];
    if (text === undefined || text.trim() === "") continue;
    const check = checkMailTemplate(kind, text);
    if (!check.ok) return { ok: false, field, check };
  }
  return {
    ok: true,
    message: emailMessage(locale, sampleNotification(kind), linkUrl, template),
    placeholders: mailPlaceholders(kind),
  };
}
