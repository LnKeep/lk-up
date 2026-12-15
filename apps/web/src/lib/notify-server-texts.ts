// Texts only the server sends (contracts §25, §32, §42): the Telegram bot's answer to `/start
// <code>` and to a code that is no longer valid, its answers to a chat that writes to it (§159), and the email channel's fixed lines — the
// sign-off under every message, the administrator's test message and the password reset message
// (contracts §65.1) — and the words of the work order PDF and the `/report` poster (contracts §66,
// `pdf:<name>`, context `pdf` so they never share an entry with a screen's word). They are declared here so
// lingui extracts them into the web's catalogs, the one place the Spanish reviewer reads, and
// `tools/notify-texts.ts` copies them to the server (`bun run i18n:notify-texts`) by their
// `telegram:<name>` / `email:<name>` / `pdf:<name>` comment. Nothing in the app imports this file.

import { msg } from "@lingui/core/macro";

export const SERVER_TEXTS = [
  msg({ message: "Linked to LineKeeper Up as {name}.", comment: "telegram:linked" }),
  msg({
    message:
      "This link has expired or was already used. In LineKeeper Up open Settings → My notifications → Connect Telegram to get a new one.",
    comment: "telegram:unknown_code",
  }),
  // ----- contracts §162: a group cannot be linked -----
  msg({
    message:
      "Open a private chat with me to connect. Notifications are personal, so I cannot link a group.",
    comment: "telegram:private_only",
  }),
  // ----- contracts §159: what the bot says to a chat that writes to it -----
  msg({
    message:
      'Write to me in this chat and I will pass it on to LineKeeper Up in your name. To report a problem, send a machine code with a few words and a photo, for example "A-0042 belt is slipping". To comment on a work order, reply to its message. To finish your own work order, reply "done" to its message. Without a machine code I will ask which machine you mean.',
    comment: "telegram:help",
  }),
  msg({
    message:
      "This chat is not linked to a LineKeeper Up account. In LineKeeper Up open Settings → My notifications → Connect Telegram.",
    comment: "telegram:not_linked",
  }),
  msg({
    message:
      "This chat is linked to more than one LineKeeper Up account, so I cannot tell who is writing. Disconnect Telegram in the other accounts.",
    comment: "telegram:shared_chat",
  }),
  msg({
    message: "Your LineKeeper Up account has no access any more. Ask an administrator.",
    comment: "telegram:no_access",
  }),
  msg({
    message: "Too many messages. Wait a minute and try again.",
    comment: "telegram:slow_down",
  }),
  msg({ message: "I can read text and photos only.", comment: "telegram:unsupported" }),
  msg({
    message: "Which machine is this about? Tap one below, or send its code, for example A-0042.",
    comment: "telegram:which_machine",
  }),
  msg({
    message: "Which machine is this about? Send its code, for example A-0042.",
    comment: "telegram:which_machine_none",
  }),
  msg({
    message: "I cannot find a machine with the code {code} that you can see.",
    comment: "telegram:no_such_machine",
  }),
  msg({
    message: "What is wrong with {asset}? Send its code again with a few words or a photo.",
    comment: "telegram:need_details",
  }),
  msg({ message: "Problem reported from Telegram", comment: "telegram:default_title" }),
  msg({
    message: "Request {number} created for {asset}.",
    comment: "telegram:request_created",
  }),
  msg({ message: "The photo could not be attached.", comment: "telegram:photo_not_attached" }),
  msg({ message: "Comment added to {number}.", comment: "telegram:comment_added" }),
  msg({ message: "Photo added to {number}.", comment: "telegram:photo_added" }),
  msg({ message: "{number} is marked as done.", comment: "telegram:work_order_done" }),
  msg({
    message: "{number} is not assigned to you, so I cannot mark it as done.",
    comment: "telegram:not_assigned",
  }),
  msg({ message: "{number} is already done.", comment: "telegram:already_done" }),
  msg({
    message: 'To finish a work order, reply "done" to its message.',
    comment: "telegram:done_hint",
  }),
  msg({
    message: "Your role in LineKeeper Up does not allow this.",
    comment: "telegram:not_allowed",
  }),
  msg({
    message: "LineKeeper Up did not accept this. Open the record in the app to see why.",
    comment: "telegram:not_accepted",
  }),
  msg({
    message: "That file is larger than {max} MB. Send a smaller photo.",
    comment: "telegram:photo_too_big",
  }),
  msg({
    message: "I can attach photos only (JPEG, PNG, WebP, HEIC).",
    comment: "telegram:photo_wrong_type",
  }),
  msg({
    message: "I could not get the photo from Telegram. Try again.",
    comment: "telegram:photo_failed",
  }),
  msg({ message: "I cannot find that record any more.", comment: "telegram:record_gone" }),
  msg({
    message: "This choice has expired. Send your message again.",
    comment: "telegram:choice_expired",
  }),
  msg({
    message: "Sent by LineKeeper Up. Choose what reaches you under Settings → My notifications.",
    comment: "email:signoff",
  }),
  msg({ message: "LineKeeper Up test message", comment: "email:test_subject" }),
  msg({
    message:
      "Email from your LineKeeper Up server works. Notifications you switch on under My notifications will arrive like this.",
    comment: "email:test_body",
  }),
  msg({ message: "Reset your LineKeeper Up password", comment: "email:reset_subject" }),
  msg({
    message:
      "{name}, someone asked to reset the password of your LineKeeper Up account. Open this link within 30 minutes to choose a new password:",
    comment: "email:reset_body",
  }),
  msg({
    message:
      "If it was not you, ignore this message: your password stays as it is and the link stops working by itself.",
    comment: "email:reset_ignore",
  }),
  // ----- contracts §121.11: the security messages of the second factor -----
  msg({
    message: "Two-step sign-in is on for your LineKeeper Up account",
    comment: "email:factor_on_subject",
  }),
  msg({
    message:
      "{name}, two-step sign-in was set up for your LineKeeper Up account on {when} from address {ip}.",
    comment: "email:factor_on_body",
  }),
  msg({
    message: "Two-step sign-in was turned off for your LineKeeper Up account",
    comment: "email:factor_off_subject",
  }),
  msg({
    message:
      "{name}, two-step sign-in was turned off for your LineKeeper Up account on {when}, by you.",
    comment: "email:factor_off_self_body",
  }),
  msg({
    message:
      "{name}, the administrator {admin} reset two-step sign-in for your LineKeeper Up account on {when}. Your authenticator app and recovery codes no longer work.",
    comment: "email:factor_off_admin_body",
  }),
  msg({
    message: "Two-step codes are blocked on your LineKeeper Up account",
    comment: "email:factor_locked_subject",
  }),
  msg({
    message:
      "{name}, someone typed your password and then too many wrong two-step codes (the last on {when}, from address {ip}). Codes from the authenticator app are blocked until you sign in with a recovery code. Do that and change your password now.",
    comment: "email:factor_locked_body",
  }),
  msg({
    message: "A wrong sign-in code was entered on your LineKeeper Up account",
    comment: "email:factor_failed_subject",
  }),
  msg({
    message:
      "{name}, someone entered your password and then a wrong sign-in code on {when} from address {ip}. If this was not you, change your password now.",
    comment: "email:factor_failed_body",
  }),
  msg({
    message: "New recovery codes were made for your LineKeeper Up account",
    comment: "email:factor_codes_subject",
  }),
  msg({
    message:
      "{name}, new recovery codes were made for your account on {when}. The old ones no longer work.",
    comment: "email:factor_codes_body",
  }),
  msg({
    message: "Your other devices were signed out.",
    comment: "email:factor_signed_out",
  }),
  msg({
    message: "A recovery code was used on your LineKeeper Up account",
    comment: "email:factor_recovery_subject",
  }),
  msg({
    message:
      "{name}, a recovery code signed in to your LineKeeper Up account on {when} from address {ip}. Recovery codes left: {left}.",
    comment: "email:factor_recovery_body",
  }),
  msg({
    message: "New sign-in to your LineKeeper Up account",
    comment: "email:factor_sign_in_subject",
  }),
  msg({
    message:
      "{name}, a new device signed in to your LineKeeper Up account on {when} from address {ip}: {device}.",
    comment: "email:factor_sign_in_body",
  }),
  msg({
    message:
      "If this was not you, ask an administrator to reset your two-step sign-in, and change your password.",
    comment: "email:factor_not_you",
  }),
  // A passkey was added: a lasting second factor, so the person is told (contracts §121.11).
  msg({
    message: "A passkey was added to your account",
    comment: "email:factor_passkey_subject",
  }),
  msg({
    message:
      "{name}, the passkey «{passkey}» was added to your LineKeeper Up account on {when} from address {ip}.",
    comment: "email:factor_passkey_body",
  }),
  msg({
    message:
      "If this was not you, sign in, remove the passkey in Sign-in security and change your password.",
    comment: "email:factor_passkey_not_you",
  }),
  // ----- contracts §107.3: the requester's «did it help?» message -----
  msg({ message: "Did the fix help?", comment: "email:survey_subject" }),
  msg({
    message:
      "Your request {request} «{title}»: the work is done ({wo}). Did it help? One tap on this link answers:",
    comment: "email:survey_body",
  }),
  msg({
    message: "The link works once, for 14 days. You do not need an account.",
    comment: "email:survey_note",
  }),
  // ----- contracts §66: the work order PDF, the batch zip and the poster -----
  msg({ message: "Work order", context: "pdf", comment: "pdf:work_order" }),
  msg({ message: "Number pending", context: "pdf", comment: "pdf:number_pending" }),
  msg({ message: "Open", context: "pdf", comment: "pdf:status_open" }),
  msg({ message: "In progress", context: "pdf", comment: "pdf:status_in_progress" }),
  msg({ message: "On hold", context: "pdf", comment: "pdf:status_on_hold" }),
  msg({ message: "Done", context: "pdf", comment: "pdf:status_done" }),
  msg({ message: "Closed", context: "pdf", comment: "pdf:status_closed" }),
  msg({ message: "Low", context: "pdf", comment: "pdf:priority_low" }),
  msg({ message: "Medium", context: "pdf", comment: "pdf:priority_medium" }),
  msg({ message: "High", context: "pdf", comment: "pdf:priority_high" }),
  msg({ message: "Critical", context: "pdf", comment: "pdf:priority_critical" }),
  msg({ message: "Corrective", context: "pdf", comment: "pdf:type_corrective" }),
  msg({ message: "Preventive", context: "pdf", comment: "pdf:type_preventive" }),
  msg({ message: "Inspection", context: "pdf", comment: "pdf:type_inspection" }),
  msg({ message: "Other", context: "pdf", comment: "pdf:type_other" }),
  msg({ message: "Status", context: "pdf", comment: "pdf:label_status" }),
  msg({ message: "Priority", context: "pdf", comment: "pdf:label_priority" }),
  msg({ message: "Type", context: "pdf", comment: "pdf:label_type" }),
  msg({ message: "Category", context: "pdf", comment: "pdf:label_category" }),
  msg({ message: "Site", context: "pdf", comment: "pdf:label_site" }),
  msg({ message: "Location", context: "pdf", comment: "pdf:label_location" }),
  msg({ message: "Asset", context: "pdf", comment: "pdf:label_asset" }),
  msg({ message: "Assets", context: "pdf", comment: "pdf:label_assets" }),
  msg({ message: "Due", context: "pdf", comment: "pdf:label_due" }),
  msg({ message: "Assigned to", context: "pdf", comment: "pdf:label_assignee" }),
  // Contracts §69.4: the team on the assignee line («Tom Technician · Team: Mechanics»).
  msg({ message: "Team: {name}", context: "pdf", comment: "pdf:assignee_team" }),
  msg({ message: "Helpers", context: "pdf", comment: "pdf:label_helpers" }),
  msg({ message: "Procedure", context: "pdf", comment: "pdf:label_procedure" }),
  msg({ message: "Estimate", context: "pdf", comment: "pdf:label_estimate" }),
  msg({ message: "Created", context: "pdf", comment: "pdf:label_created" }),
  msg({ message: "Description", context: "pdf", comment: "pdf:section_description" }),
  msg({ message: "Checklist", context: "pdf", comment: "pdf:section_checklist" }),
  msg({ message: "Skipped: {reason}", context: "pdf", comment: "pdf:asset_skipped" }),
  msg({ message: "Pass", context: "pdf", comment: "pdf:answer_pass" }),
  msg({ message: "Fail", context: "pdf", comment: "pdf:answer_fail" }),
  msg({ message: "Photo attached", context: "pdf", comment: "pdf:photo_attached" }),
  msg({ message: "Photo: take it in the app", context: "pdf", comment: "pdf:photo_blank" }),
  msg({ message: "Signed by {name}, {time}", context: "pdf", comment: "pdf:signature_by" }),
  msg({ message: "Name", context: "pdf", comment: "pdf:signature_name" }),
  msg({ message: "Limits {min} to {max}", context: "pdf", comment: "pdf:limits_range" }),
  msg({ message: "At least {min}", context: "pdf", comment: "pdf:limits_min" }),
  msg({ message: "At most {max}", context: "pdf", comment: "pdf:limits_max" }),
  msg({ message: "Out of limits", context: "pdf", comment: "pdf:out_of_limits" }),
  msg({ message: "Only if {item} is {verdict}", context: "pdf", comment: "pdf:only_if" }),
  msg({ message: "Not answered", context: "pdf", comment: "pdf:not_answered" }),
  msg({ message: "Failure codes", context: "pdf", comment: "pdf:section_codes" }),
  msg({ message: "Problem", context: "pdf", comment: "pdf:code_problem" }),
  msg({ message: "Cause", context: "pdf", comment: "pdf:code_cause" }),
  msg({ message: "Action", context: "pdf", comment: "pdf:code_action" }),
  msg({ message: "Cause notes", context: "pdf", comment: "pdf:label_cause_note" }),
  msg({ message: "Action taken", context: "pdf", comment: "pdf:label_action_note" }),
  msg({ message: "Root cause analysis", context: "pdf", comment: "pdf:section_rca" }),
  msg({ message: "Why {n}?", context: "pdf", comment: "pdf:rca_why" }),
  msg({ message: "Root cause", context: "pdf", comment: "pdf:rca_root" }),
  msg({ message: "Details", context: "pdf", comment: "pdf:section_details" }),
  msg({ message: "Yes", context: "pdf", comment: "pdf:yes" }),
  msg({ message: "No", context: "pdf", comment: "pdf:no" }),
  msg({ message: "Time and cost", context: "pdf", comment: "pdf:section_cost" }),
  msg({ message: "Person", context: "pdf", comment: "pdf:col_person" }),
  msg({ message: "Day", context: "pdf", comment: "pdf:col_day" }),
  msg({ message: "Time", context: "pdf", comment: "pdf:col_time" }),
  msg({ message: "Cost", context: "pdf", comment: "pdf:col_cost" }),
  msg({ message: "Part", context: "pdf", comment: "pdf:col_part" }),
  msg({ message: "Quantity", context: "pdf", comment: "pdf:col_quantity" }),
  msg({ message: "Unit price", context: "pdf", comment: "pdf:col_unit_price" }),
  msg({ message: "Item", context: "pdf", comment: "pdf:col_item" }),
  msg({ message: "Amount", context: "pdf", comment: "pdf:col_amount" }),
  msg({ message: "Labour", context: "pdf", comment: "pdf:total_labour" }),
  msg({ message: "Parts", context: "pdf", comment: "pdf:total_parts" }),
  msg({ message: "Other costs", context: "pdf", comment: "pdf:total_other" }),
  msg({ message: "Total", context: "pdf", comment: "pdf:total" }),
  msg({
    message: "Some rates or prices are missing, so the total is incomplete.",
    context: "pdf",
    comment: "pdf:cost_incomplete",
  }),
  msg({ message: "Status history", context: "pdf", comment: "pdf:section_history" }),
  msg({ message: "When", context: "pdf", comment: "pdf:col_when" }),
  msg({ message: "By", context: "pdf", comment: "pdf:col_by" }),
  msg({ message: "Change", context: "pdf", comment: "pdf:col_change" }),
  msg({ message: "{from} to {to}", context: "pdf", comment: "pdf:status_change" }),
  // Contracts §112.5: a hold's row in the status history says why (the plant's own reason by its label).
  msg({ message: "{from} to {to} · {reason}", context: "pdf", comment: "pdf:status_change_hold" }),
  msg({ message: "Waiting for parts", context: "pdf", comment: "pdf:hold_waiting_parts" }),
  msg({ message: "Waiting for a vendor", context: "pdf", comment: "pdf:hold_waiting_vendor" }),
  msg({ message: "Waiting for approval", context: "pdf", comment: "pdf:hold_waiting_approval" }),
  msg({ message: "Waiting for access", context: "pdf", comment: "pdf:hold_waiting_access" }),
  msg({ message: "Other reason", context: "pdf", comment: "pdf:hold_other" }),
  msg({ message: "Scan to open", context: "pdf", comment: "pdf:qr_caption" }),
  msg({ message: "Printed {date} by {name}", context: "pdf", comment: "pdf:printed" }),
  msg({ message: "{number} · page {page} of {pages}", context: "pdf", comment: "pdf:page_footer" }),
  // Contracts §70.2: the table PDF of a list.
  msg({ message: "Rows: {n}", context: "pdf", comment: "pdf:table_rows" }),
  msg({ message: "Page {page} of {pages}", context: "pdf", comment: "pdf:table_page" }),
  // Contracts §108.7: the audit trail export.
  msg({ message: "Audit trail of {number}", context: "pdf", comment: "pdf:audit_title_record" }),
  msg({ message: "Audit trail {from} – {to}", context: "pdf", comment: "pdf:audit_title_period" }),
  msg({ message: "Time", context: "pdf", comment: "pdf:audit_col_time" }),
  msg({ message: "Who", context: "pdf", comment: "pdf:audit_col_who" }),
  msg({ message: "Action", context: "pdf", comment: "pdf:audit_col_action" }),
  msg({ message: "Record", context: "pdf", comment: "pdf:audit_col_record" }),
  msg({ message: "Changes", context: "pdf", comment: "pdf:audit_col_changes" }),
  msg({ message: "Reason", context: "pdf", comment: "pdf:audit_col_reason" }),
  msg({ message: "Result", context: "pdf", comment: "pdf:audit_col_result" }),
  msg({ message: "Server", context: "pdf", comment: "pdf:audit_server" }),
  // Contracts §108.4: what a signature means, on the work order sheet.
  msg({ message: "Performed by", context: "pdf", comment: "pdf:meaning_performed" }),
  msg({ message: "Reviewed by", context: "pdf", comment: "pdf:meaning_reviewed" }),
  msg({ message: "Approved by", context: "pdf", comment: "pdf:meaning_approved" }),
  msg({ message: "Verified by", context: "pdf", comment: "pdf:meaning_verified" }),
  msg({ message: "Notes", context: "pdf", comment: "pdf:section_notes" }),
  msg({ message: "Done by", context: "pdf", comment: "pdf:blank_done_by" }),
  msg({ message: "Date", context: "pdf", comment: "pdf:blank_date" }),
  msg({ message: "Signature", context: "pdf", comment: "pdf:blank_signature" }),
  msg({
    message: "These work orders are not in this file: they do not exist or you cannot read them.",
    context: "pdf",
    comment: "pdf:zip_skipped",
  }),
  msg({ message: "Report a problem", context: "pdf", comment: "pdf:poster_title" }),
  msg({
    message: "Scan the code with your phone camera.",
    context: "pdf",
    comment: "pdf:poster_step_scan",
  }),
  msg({
    message: "Say what is wrong. A photo helps.",
    context: "pdf",
    comment: "pdf:poster_step_say",
  }),
  msg({ message: "Send it. No sign-in needed.", context: "pdf", comment: "pdf:poster_step_send" }),
  msg({ message: "Or open {url}", context: "pdf", comment: "pdf:poster_or_open" }),
  // Contracts §103.9: the purchase order sheet.
  msg({ message: "Purchase order", context: "pdf", comment: "pdf:purchase_order" }),
  msg({ message: "Draft", context: "pdf", comment: "pdf:po_status_draft" }),
  msg({ message: "Submitted", context: "pdf", comment: "pdf:po_status_submitted" }),
  msg({ message: "Approved", context: "pdf", comment: "pdf:po_status_approved" }),
  msg({ message: "Sent", context: "pdf", comment: "pdf:po_status_sent" }),
  msg({ message: "Partly received", context: "pdf", comment: "pdf:po_status_partly_received" }),
  msg({ message: "Received", context: "pdf", comment: "pdf:po_status_received" }),
  msg({ message: "Cancelled", context: "pdf", comment: "pdf:po_status_cancelled" }),
  msg({ message: "Vendor", context: "pdf", comment: "pdf:label_vendor" }),
  msg({ message: "Contact", context: "pdf", comment: "pdf:label_contact" }),
  msg({ message: "Expected", context: "pdf", comment: "pdf:label_expected" }),
  msg({ message: "Sent on", context: "pdf", comment: "pdf:label_sent" }),
  msg({ message: "Invoice", context: "pdf", comment: "pdf:label_invoice" }),
  // Contracts §122.13: the first fact of a work order sheet's cost section.
  msg({ message: "GL code", context: "pdf", comment: "pdf:label_gl_code" }),
  msg({ message: "Deliver to", context: "pdf", comment: "pdf:col_deliver_to" }),
  msg({ message: "Vendor's no.", context: "pdf", comment: "pdf:col_vendor_no" }),
  msg({ message: "Received", context: "pdf", comment: "pdf:col_received" }),
  msg({ message: "{n} without a price", context: "pdf", comment: "pdf:po_without_price" }),
  msg({ message: "Drafted by the server", context: "pdf", comment: "pdf:po_auto" }),
  // Contracts §91.3: a saved report mailed on a schedule — the words of its table PDF and CSV
  // (datasets, groups, measures, periods, the enums of its keys) and of the message itself.
  msg({ message: "Work orders", context: "pdf", comment: "pdf:report_dataset_work_orders" }),
  msg({ message: "PM schedules", context: "pdf", comment: "pdf:report_dataset_pm" }),
  msg({ message: "Downtime", context: "pdf", comment: "pdf:report_dataset_downtime" }),
  msg({ message: "Parts movements", context: "pdf", comment: "pdf:report_dataset_movements" }),
  msg({ message: "Labour", context: "pdf", comment: "pdf:report_dataset_labour" }),
  msg({ message: "Requests", context: "pdf", comment: "pdf:report_dataset_requests" }),
  msg({ message: "Assets", context: "pdf", comment: "pdf:report_dataset_assets" }),
  msg({ message: "Stops", context: "pdf", comment: "pdf:report_counted_downtime" }),
  msg({ message: "Movements", context: "pdf", comment: "pdf:report_counted_movements" }),
  msg({ message: "Time entries", context: "pdf", comment: "pdf:report_counted_labour" }),
  msg({ message: "Work order's asset", context: "pdf", comment: "pdf:report_group_wo_asset" }),
  msg({ message: "Asset category", context: "pdf", comment: "pdf:report_group_asset_category" }),
  msg({ message: "Part category", context: "pdf", comment: "pdf:report_group_part_category" }),
  msg({ message: "Kind", context: "pdf", comment: "pdf:report_group_kind" }),
  msg({ message: "Reason", context: "pdf", comment: "pdf:report_group_reason" }),
  msg({ message: "Assignee", context: "pdf", comment: "pdf:report_group_assignee" }),
  msg({ message: "Reporter", context: "pdf", comment: "pdf:report_group_reporter" }),
  msg({ message: "Reported by", context: "pdf", comment: "pdf:report_group_reported_by" }),
  msg({ message: "Recorded by", context: "pdf", comment: "pdf:report_group_recorded_by" }),
  msg({ message: "Team", context: "pdf", comment: "pdf:report_group_team" }),
  msg({ message: "Month", context: "pdf", comment: "pdf:report_group_month" }),
  msg({ message: "Week", context: "pdf", comment: "pdf:report_group_week" }),
  msg({ message: "Estimate (h)", context: "pdf", comment: "pdf:report_field_estimate" }),
  msg({ message: "Labour (h)", context: "pdf", comment: "pdf:report_field_labour" }),
  msg({ message: "Labour cost", context: "pdf", comment: "pdf:report_field_labour_cost" }),
  msg({ message: "Total cost", context: "pdf", comment: "pdf:report_field_total_cost" }),
  msg({ message: "Downtime (h)", context: "pdf", comment: "pdf:report_field_downtime" }),
  msg({ message: "Average {label}", context: "pdf", comment: "pdf:report_average" }),
  msg({ message: "This week", context: "pdf", comment: "pdf:report_period_week" }),
  msg({ message: "This month", context: "pdf", comment: "pdf:report_period_month" }),
  msg({ message: "This quarter", context: "pdf", comment: "pdf:report_period_quarter" }),
  msg({ message: "This year", context: "pdf", comment: "pdf:report_period_year" }),
  msg({ message: "Last 7 days", context: "pdf", comment: "pdf:report_period_last_seven" }),
  msg({ message: "Last 30 days", context: "pdf", comment: "pdf:report_period_last_thirty" }),
  msg({ message: "Last 90 days", context: "pdf", comment: "pdf:report_period_last_ninety" }),
  msg({ message: "Last 12 months", context: "pdf", comment: "pdf:report_period_last_year" }),
  msg({ message: "All time", context: "pdf", comment: "pdf:report_period_all" }),
  msg({ message: "Custom range", context: "pdf", comment: "pdf:report_period_custom" }),
  msg({ message: "All my sites", context: "pdf", comment: "pdf:report_all_sites" }),
  msg({ message: "Filters: {n}", context: "pdf", comment: "pdf:report_filters" }),
  msg({ message: "No asset", context: "pdf", comment: "pdf:report_none_asset" }),
  msg({ message: "No category", context: "pdf", comment: "pdf:report_none_category" }),
  msg({ message: "Unassigned", context: "pdf", comment: "pdf:report_none_assignee" }),
  msg({ message: "Anonymous", context: "pdf", comment: "pdf:report_none_reporter" }),
  msg({ message: "No team", context: "pdf", comment: "pdf:report_none_team" }),
  msg({ message: "No date", context: "pdf", comment: "pdf:report_none_date" }),
  msg({ message: "None", context: "pdf", comment: "pdf:report_none" }),
  msg({ message: "Unknown person", context: "pdf", comment: "pdf:report_unknown_person" }),
  msg({ message: "Unknown site", context: "pdf", comment: "pdf:report_unknown_site" }),
  msg({ message: "Unknown asset", context: "pdf", comment: "pdf:report_unknown_asset" }),
  msg({ message: "Unknown category", context: "pdf", comment: "pdf:report_unknown_category" }),
  msg({ message: "Unknown reason", context: "pdf", comment: "pdf:report_unknown_reason" }),
  msg({ message: "Unknown team", context: "pdf", comment: "pdf:report_unknown_team" }),
  msg({ message: "{name} (removed)", context: "pdf", comment: "pdf:report_removed" }),
  msg({ message: "Week of {date}", context: "pdf", comment: "pdf:report_week_of" }),
  msg({ message: "New", context: "pdf", comment: "pdf:report_request_new" }),
  msg({ message: "Accepted", context: "pdf", comment: "pdf:report_request_accepted" }),
  msg({ message: "Merged", context: "pdf", comment: "pdf:report_request_merged" }),
  msg({ message: "Rejected", context: "pdf", comment: "pdf:report_request_rejected" }),
  msg({ message: "Machine", context: "pdf", comment: "pdf:report_kind_machine" }),
  msg({ message: "Sub-assembly", context: "pdf", comment: "pdf:report_kind_sub_assembly" }),
  msg({ message: "Position", context: "pdf", comment: "pdf:report_kind_position" }),
  msg({ message: "Operational", context: "pdf", comment: "pdf:report_asset_operational" }),
  msg({ message: "Degraded", context: "pdf", comment: "pdf:report_asset_degraded" }),
  msg({ message: "Down", context: "pdf", comment: "pdf:report_asset_down" }),
  msg({ message: "Retired", context: "pdf", comment: "pdf:report_asset_retired" }),
  msg({ message: "Not specified", context: "pdf", comment: "pdf:report_downtime_unspecified" }),
  msg({ message: "Breakdown", context: "pdf", comment: "pdf:report_downtime_breakdown" }),
  msg({ message: "Planned stop", context: "pdf", comment: "pdf:report_downtime_planned" }),
  msg({ message: "Changeover", context: "pdf", comment: "pdf:report_downtime_changeover" }),
  msg({ message: "No operator", context: "pdf", comment: "pdf:report_downtime_no_operator" }),
  msg({ message: "No material", context: "pdf", comment: "pdf:report_downtime_no_material" }),
  msg({ message: "Operator error", context: "pdf", comment: "pdf:report_downtime_operator_error" }),
  msg({ message: "Bad material", context: "pdf", comment: "pdf:report_downtime_bad_material" }),
  msg({ message: "Other", context: "pdf", comment: "pdf:report_downtime_other" }),
  msg({ message: "Used", context: "pdf", comment: "pdf:report_movement_consumption" }),
  msg({ message: "Received", context: "pdf", comment: "pdf:report_movement_receipt" }),
  msg({ message: "Adjusted", context: "pdf", comment: "pdf:report_movement_adjustment" }),
  msg({ message: "Returned", context: "pdf", comment: "pdf:report_movement_return" }),
  msg({ message: "Report: {name}", context: "pdf", comment: "pdf:report_mail_subject" }),
  msg({
    message: "Your scheduled report «{name}» ({period}) is attached as a PDF file and a CSV file.",
    context: "pdf",
    comment: "pdf:report_mail_body",
  }),
  msg({
    message: "This is a copy you asked for now; the schedule itself is unchanged.",
    context: "pdf",
    comment: "pdf:report_mail_copy",
  }),
  msg({
    message:
      "{name} set this report to be sent to you. To stop it, ask them or an administrator to change it under Settings → Scheduled reports.",
    context: "pdf",
    comment: "pdf:report_mail_why",
  }),
  // Contracts §135.5: the sample page Settings → Documents previews a theme with.
  msg({ message: "Sample work order", context: "pdf", comment: "pdf:sample_title" }),
  msg({
    message: "Replace the drive belt and check the tension",
    context: "pdf",
    comment: "pdf:sample_task",
  }),
  msg({
    message:
      "This page shows the look of every PDF: work orders, lists and reports, purchase orders, the poster.",
    context: "pdf",
    comment: "pdf:sample_note",
  }),
  msg({ message: "Belt checked", context: "pdf", comment: "pdf:sample_belt" }),
  msg({ message: "Tension set", context: "pdf", comment: "pdf:sample_tension" }),
  msg({ message: "Drive belt", context: "pdf", comment: "pdf:sample_part" }),
  // Contracts §135.6: the comments section of the work order sheet, when asked for.
  msg({ message: "Comments", context: "pdf", comment: "pdf:section_comments" }),
  msg({ message: "Comment", context: "pdf", comment: "pdf:col_comment" }),
  // Contracts §135.7: a report's chart in the PDF.
  msg({ message: "Others", context: "pdf", comment: "pdf:chart_other" }),
  msg({ message: "{n} more in the table below", context: "pdf", comment: "pdf:chart_more" }),
  // Contracts §135.8: the KPI strip of a report.
  msg({ message: "This period", context: "pdf", comment: "pdf:kpi_this_period" }),
  msg({ message: "Previous period", context: "pdf", comment: "pdf:kpi_previous" }),
  msg({ message: "Change", context: "pdf", comment: "pdf:kpi_change" }),
  msg({ message: "Records", context: "pdf", comment: "pdf:kpi_records" }),
  msg({ message: "{n} in the period before", context: "pdf", comment: "pdf:kpi_records_before" }),
  // Contracts §155: the machine Case PDF.
  msg({ message: "Machine case", context: "pdf", comment: "pdf:case_kind" }),
  msg({ message: "Period", context: "pdf", comment: "pdf:case_period" }),
  msg({ message: "Stops", context: "pdf", comment: "pdf:case_stops" }),
  msg({ message: "Downtime", context: "pdf", comment: "pdf:case_downtime" }),
  msg({ message: "Maintenance cost", context: "pdf", comment: "pdf:case_maintenance" }),
  msg({ message: "Cost of downtime", context: "pdf", comment: "pdf:case_downtime_cost" }),
  msg({ message: "Stops by reason", context: "pdf", comment: "pdf:case_section_stops" }),
  msg({ message: "Reason", context: "pdf", comment: "pdf:case_col_reason" }),
  msg({ message: "Hours", context: "pdf", comment: "pdf:case_col_hours" }),
  msg({ message: "All stops", context: "pdf", comment: "pdf:case_all_stops" }),
  msg({ message: "Breakdowns", context: "pdf", comment: "pdf:case_fig_breakdowns" }),
  msg({ message: "MTBF", context: "pdf", comment: "pdf:case_fig_mtbf" }),
  msg({ message: "MTTR", context: "pdf", comment: "pdf:case_fig_mttr" }),
  msg({ message: "Availability", context: "pdf", comment: "pdf:case_fig_availability" }),
  msg({ message: "No stops in this period.", context: "pdf", comment: "pdf:case_no_stops" }),
  msg({
    message: "Stops without a reason: {n}. They are listed above and not counted in the figures.",
    context: "pdf",
    comment: "pdf:case_unspecified",
  }),
  // Contracts §181.1: the Case PDF's line about what the machine's LineKeeper device has saved.
  msg({
    message: "Recovery readiness (LineKeeper device, {date}): {counts}",
    context: "pdf",
    comment: "pdf:case_readiness",
  }),
  msg({ message: "{n} of {total} saved", context: "pdf", comment: "pdf:case_readiness_saved" }),
  msg({ message: "{n} out of date", context: "pdf", comment: "pdf:case_readiness_stale" }),
  msg({ message: "{n} missing", context: "pdf", comment: "pdf:case_readiness_missing" }),
  msg({ message: "{n} unknown", context: "pdf", comment: "pdf:case_readiness_unknown" }),
  // Contracts §181.3: the Case PDF's section of the stops with what the machine's device saw.
  msg({
    message: "Stops with what the machine saw",
    context: "pdf",
    comment: "pdf:case_section_saw",
  }),
  msg({ message: "Between: {from} → {to}", context: "pdf", comment: "pdf:case_saw_between" }),
  msg({ message: "still down", context: "pdf", comment: "pdf:case_saw_open" }),
  msg({
    message:
      "Downtime, MTBF, MTTR and availability count breakdown stops only; the other stops are listed above.",
    context: "pdf",
    comment: "pdf:case_counted_note",
  }),
  msg({
    message:
      "Labour, parts and other costs on the work orders of this machine and its parts, dated in the period.",
    context: "pdf",
    comment: "pdf:case_cost_note",
  }),
  msg({ message: "Top 3 causes", context: "pdf", comment: "pdf:case_section_causes" }),
  msg({ message: "Cause", context: "pdf", comment: "pdf:case_col_cause" }),
  msg({ message: "Work orders", context: "pdf", comment: "pdf:case_col_orders" }),
  msg({
    message: "Work orders without a problem code: {n}",
    context: "pdf",
    comment: "pdf:case_no_code",
  }),
  msg({
    message: "No work orders fixed in this period.",
    context: "pdf",
    comment: "pdf:case_no_causes",
  }),
  msg({
    message:
      "Repeats: {n} — fixed again with the same problem code on this machine within {days} days of the previous fix.",
    context: "pdf",
    comment: "pdf:case_repeats",
  }),
  msg({
    message: "{hours} h of breakdown × {rate} per hour",
    context: "pdf",
    comment: "pdf:case_downtime_cost_line",
  }),
];
