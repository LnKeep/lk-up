import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { category } from "./categories.ts";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, location, site } from "./core.ts";
import { person } from "./people.ts";
import { PRIORITIES, work_order } from "./work.ts";

/**
 * Request status machine (plan 4.2, contracts §22): a report is `new` until a manager triages it
 * into a work order (`accepted`), into another request (`merged`) or away (`rejected`); a rejected
 * request may be reopened.
 */
export const REQUEST_STATUSES = ["new", "accepted", "merged", "rejected"] as const;

/**
 * Contracts §165: what a `request` row is. A `remark` is an operator's «Tell the mechanic» (a few
 * words, a photo or a voice note) in the same table, with the same numbering, comments, attachments
 * and statuses, outside the manager's triage; a `request` is everything else (every row that
 * existed before the column).
 */
export const REQUEST_KINDS = ["request", "remark"] as const;

/**
 * A problem reported from the floor (plan 4.1, 4.2, 4.3 item 2a): by a signed-in person in the
 * app, or anonymously through `/report` (then `reporter_id` is null and the name and contact are
 * whatever the reporter typed). Numbered `REQ-{n}` by the authority like work orders.
 */
export const request = sqliteTable(
  "request",
  {
    id: id(),
    /** `REQ-12`; null until the authority numbers it (plan 5.2). */
    number: text("number"),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id").references(() => asset.id),
    location_id: text("location_id").references(() => location.id),
    title: text("title").notNull(),
    description: text("description"),
    /** "The line is stopped" is `critical`. */
    priority: text("priority", { enum: PRIORITIES }).notNull().default("medium"),
    status: text("status", { enum: REQUEST_STATUSES }).notNull().default("new"),
    /** The signed-in person who reported it; null for an anonymous report. */
    reporter_id: text("reporter_id").references(() => person.id),
    /** Anonymous reports only: the name and the phone or email the reporter left (optional). */
    reporter_name: text("reporter_name"),
    reporter_contact: text("reporter_contact"),
    /** The work order it became (set on accept). */
    work_order_id: text("work_order_id").references(() => work_order.id),
    /** The request it was merged into. */
    merged_into_id: text("merged_into_id").references((): AnySQLiteColumn => request.id),
    reject_reason: text("reject_reason"),
    /** Contracts §65.3: a work-order category (`applies_to = work_order`); optional. */
    category_id: text("category_id").references(() => category.id),
    triaged_by: text("triaged_by"),
    triaged_at: integer("triaged_at"),
    /**
     * Contracts §107.5: the work order a follow-up request comes from (the requester said it did
     * not help). A triage field: set by the server's survey rule or a manager, never a reporter.
     */
    source_work_order_id: text("source_work_order_id").references(() => work_order.id),
    /** Contracts §165: `request` (a report for triage) or `remark` (an operator's note to the mechanics). */
    kind: text("kind", { enum: REQUEST_KINDS }).notNull().default("request"),
    /**
     * Contracts §165: a remark kept from managers and viewers (operators, technicians and
     * administrators read it). Set once at the create, never updated; false on every request.
     */
    floor_only: integer("floor_only", { mode: "boolean" }).notNull().default(false),
    ...editableColumns(),
  },
  (t) => [
    uniqueIndex("request_number_uq").on(t.number),
    index("request_site_status_idx").on(t.site_id, t.status),
    index("request_reporter_idx").on(t.reporter_id),
    index("request_asset_idx").on(t.asset_id),
    index("request_work_order_idx").on(t.work_order_id),
  ],
);

/** Contracts §107.1: how an answer arrived — in the app, or through the emailed survey link. */
export const SURVEY_VIA = ["app", "email"] as const;

/**
 * The requester's answer to «Did it help?» (plan 6.1 П3; contracts §107.1), append-only and final
 * (no retract): one per request and the work order it became. `by` is the op's actor — the
 * reporter in the app, the survey link's id for an emailed answer (`via: email`). Read by its
 * author and the managers and admins of its site (`permissions.ts`); `site_id` is the request's.
 */
export const request_feedback = sqliteTable(
  "request_feedback",
  {
    id: id(),
    request_id: text("request_id")
      .notNull()
      .references(() => request.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    helped: integer("helped", { mode: "boolean" }).notNull(),
    note: text("note"),
    via: text("via", { enum: SURVEY_VIA }).notNull(),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("request_feedback_request_idx").on(t.request_id),
    index("request_feedback_wo_idx").on(t.work_order_id),
    index("request_feedback_site_idx").on(t.site_id),
  ],
);

/**
 * Contracts §107.4: the survey link mailed to an anonymous requester — server-only, never synced.
 * The id is derived from (request, work order) and is also the actor id the signer node answers
 * as; `token_hash` is sha256 (hex) of the token in the URL, the token itself is never stored.
 */
export const survey_link = sqliteTable(
  "survey_link",
  {
    id: id(),
    token_hash: text("token_hash").notNull(),
    request_id: text("request_id")
      .notNull()
      .references(() => request.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    answered_at: integer("answered_at"),
  },
  (t) => [
    uniqueIndex("survey_link_token_uq").on(t.token_hash),
    index("survey_link_request_idx").on(t.request_id),
  ],
);
