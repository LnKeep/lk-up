import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { downtime_reason_def } from "./downtime-reasons.ts";
import { person } from "./people.ts";
import { request } from "./requests.ts";
import { work_order } from "./work.ts";

/**
 * Why a machine stood still (contracts §29, §144). The order is the lists' order: `unspecified`
 * (nobody said why; the default of a new stop, counted as no failure) comes first.
 */
export const DOWNTIME_REASONS = [
  "unspecified",
  "breakdown",
  "planned",
  "changeover",
  "no_operator",
  "no_material",
  "operator_error",
  "bad_material",
  "other",
] as const;

/** The reason of a new stop nobody diagnosed (contracts §144). */
export const DEFAULT_DOWNTIME_REASON = "unspecified" satisfies (typeof DOWNTIME_REASONS)[number];

/**
 * The one reader for a stored reason (contracts §144): a known code as is, anything else (a record
 * without the field, an unknown code from a newer phone) reads as `unspecified`.
 */
export function downtimeReasonOf(value: unknown): (typeof DOWNTIME_REASONS)[number] {
  return typeof value === "string" && (DOWNTIME_REASONS as readonly string[]).includes(value)
    ? (value as (typeof DOWNTIME_REASONS)[number])
    : DEFAULT_DOWNTIME_REASON;
}

export const DOWNTIME_NOTE_MAX = 2_000;

/**
 * Where a stop came from, when it did not come from a person (contracts §147): `device` = a
 * LineKeeper On device connected to the asset recorded it (the bridge, §146). A stop a person made
 * — on a phone, the web, an import, the API, or `/report` — carries null.
 */
export const DOWNTIME_SOURCES = ["device"] as const;
export type DowntimeSource = (typeof DOWNTIME_SOURCES)[number];

/** The one reader for a stored source: a known code as is, anything else (absent, null, an unknown code) null. */
export function downtimeSourceOf(value: unknown): DowntimeSource | null {
  return typeof value === "string" && (DOWNTIME_SOURCES as readonly string[]).includes(value)
    ? (value as DowntimeSource)
    : null;
}

/**
 * A stretch of time an asset stood still (plan 3.3 item 9, 4.2; contracts §29). Separate from
 * `asset.status` on purpose: nothing here changes the status. `ended_at` null = still down. Two
 * ongoing events of one asset (two phones offline) are allowed and shown as they are; the
 * authority only refuses an end before the start (`downtime_end_before_start`).
 */
export const downtime_event = sqliteTable(
  "downtime_event",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    started_at: integer("started_at").notNull(),
    ended_at: integer("ended_at"),
    /**
     * The SQL default stays `breakdown` (contracts §144): it is never exercised, every create
     * carries `reason` (the Zod default `unspecified` on the device, `/api/report`, the import), and
     * recreating the table on every plant for a default is not worth it.
     */
    reason: text("reason", { enum: DOWNTIME_REASONS }).notNull().default("breakdown"),
    /**
     * A configurable downtime reason (contracts §86.1, migration `downtime_reasons`): only with
     * `reason = other` (`downtime_reason_def_needs_other`), a def of the event's site or an
     * org-wide one (`downtime_reason_out_of_scope`). Old phones show «Other».
     */
    reason_def_id: text("reason_def_id").references(() => downtime_reason_def.id),
    note: text("note"),
    /** The request that reported the stop, when there is one. */
    request_id: text("request_id").references(() => request.id),
    /** The work order that fixed it (set on accept, or when the work is done). */
    work_order_id: text("work_order_id").references(() => work_order.id),
    /** The person who started it; null for a stop reported through `/report` without sign-in. */
    reported_by: text("reported_by").references(() => person.id),
    /**
     * Contracts §147 (migration `downtime_source`): `device` on a stop the LK On bridge made (§146);
     * null on every other. Synced, but no client may write it: the matrix refuses a create or an
     * update that names the column, and only the server's own ops (the bridge) set it.
     */
    source: text("source", { enum: DOWNTIME_SOURCES }),
    ...editableColumns(),
  },
  (t) => [
    index("downtime_event_site_idx").on(t.site_id),
    index("downtime_event_asset_idx").on(t.asset_id, t.started_at),
    index("downtime_event_work_order_idx").on(t.work_order_id),
    index("downtime_event_reason_def_idx").on(t.reason_def_id),
  ],
);

/** Which time of a stop the server saw (contracts §55): its start or its end. */
export const DOWNTIME_SEEN_FIELDS = ["started_at", "ended_at"] as const;

/** A manager's choice between the device's time and the server's for one field of a stop. */
export interface DowntimeTimeChoice {
  use: "device" | "server";
  /** The manager's person id. */
  by: string;
  at: number;
  /** The stop's time the choice was made for; a later edit to another time is a difference again. */
  value: number;
}

/** `{ started_at?: …, ended_at?: … }`: the resolved fields of a stop. */
export type DowntimeResolved = Partial<
  Record<(typeof DOWNTIME_SEEN_FIELDS)[number], DowntimeTimeChoice>
>;

/**
 * When the server saw a stop (contracts §55, decision 6), server-only like `document_grant`:
 * never synced. `started_seen_at` is the server clock when the authority accepted the stop's
 * create, `ended_seen_at` when it accepted the op that first gave it an end (cleared if the stop
 * is reopened). Written on accept (`onAccepted`), never on recovery — a restored plant has no seen
 * times and so no time conflicts. `resolved` holds a manager's choice per field.
 */
export const downtime_seen = sqliteTable("downtime_seen", {
  event_id: text("event_id")
    .primaryKey()
    .references(() => downtime_event.id),
  started_seen_at: integer("started_seen_at"),
  ended_seen_at: integer("ended_seen_at"),
  resolved: text("resolved", { mode: "json" }).$type<DowntimeResolved>(),
});
