// Contracts §146: the LK On bridge — a device connected to one asset, and the receipts of what it
// sent. Server-only tables, never synced and never read through an API as rows. The secret of a
// link (`lkdev_…`) is never stored, only its hash and a 4-character hint.

import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { id } from "./common.ts";
import { asset } from "./core.ts";

/** Contracts §146.4: what a receipt says happened to an event (a duplicate is answered, never stored). */
export const LK_EVENT_STATUSES = ["accepted", "ignored"] as const;

/**
 * Contracts §146.1: one row per link of a device to an asset. `token_hash` is sha256 (hex) of
 * `"lk-device:" + secret`; `hint` the first 4 characters after `lkdev_`. `device_id`, `device_name`
 * and `software` stay null until the first hello binds the link. `open_downtime_id` is the stop the
 * link opened and has not closed (no foreign key: the stop is an op-log record, and the column is
 * cleared when the record is not open any more). One live (unrevoked) link per asset.
 */
export const lk_device_link = sqliteTable(
  "lk_device_link",
  {
    id: id(),
    name: text("name").notNull(),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    token_hash: text("token_hash").notNull(),
    hint: text("hint").notNull(),
    device_id: text("device_id"),
    device_name: text("device_name"),
    software: text("software"),
    open_downtime_id: text("open_downtime_id"),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    bound_at: integer("bound_at"),
    last_seen_at: integer("last_seen_at"),
    revoked_at: integer("revoked_at"),
    revoked_by: text("revoked_by"),
    /**
     * Contracts §181.1 (migration `0083_lk_device_readiness`): the latest `readiness` snapshot the
     * device sent — the event without its `event_id` and `kind`, as JSON, every string made one
     * line — and its `at`. Only the newest is kept; an `at` that is not later is `stale_snapshot`.
     * Null until the device sends one, and for links made before the migration.
     */
    readiness_json: text("readiness_json"),
    readiness_at: integer("readiness_at"),
    /**
     * Contracts §181.2 (migration `0084_lk_device_map`): the latest `map_status` snapshot — the
     * event without its `event_id`, `kind` and `at`, as JSON, every string made one line — and its
     * `at`. Only the newest is kept; an `at` that is not later is `stale_snapshot`. Null until the
     * device sends one, and for links made before the migration.
     */
    map_json: text("map_json"),
    map_at: integer("map_at"),
    /**
     * Contracts §189.2 (migration `0086_lk_drawing_parts`): the latest `drawing_parts` snapshot —
     * the event without its `event_id`, `kind` and `at`, as JSON, every string made one line — and
     * its `at`. Only the newest is kept; an `at` that is not later is `stale_snapshot`. Null until
     * the device sends one, and for links made before the migration.
     */
    drawing_parts_json: text("drawing_parts_json"),
    drawing_parts_at: integer("drawing_parts_at"),
  },
  (t) => [
    uniqueIndex("lk_device_link_hash_uq").on(t.token_hash),
    index("lk_device_link_asset_idx").on(t.asset_id),
  ],
);

/**
 * Contracts §146.4: the receipt of an event a link answered — the same answer on every retry. Keyed
 * by (link, `event_id`); `content_hash` is sha256 of the event's canonical JSON, so the same id with
 * other content is `event_id_reused`. Nothing here is pruned in this slice.
 */
export const lk_device_event = sqliteTable(
  "lk_device_event",
  {
    link_id: text("link_id")
      .notNull()
      .references(() => lk_device_link.id),
    event_id: text("event_id").notNull(),
    kind: text("kind").notNull(),
    at: integer("at").notNull(),
    content_hash: text("content_hash").notNull(),
    status: text("status", { enum: LK_EVENT_STATUSES }).notNull(),
    reason: text("reason"),
    downtime_id: text("downtime_id"),
    /**
     * Contracts §149 (migration `0069_lk_device_event_record`): the record an event made or answered
     * — the request of a `help_request` (a meter reading in §150). Null for the kinds that name a
     * stop only (`downtime_id`) and for receipts written before the migration.
     */
    record_id: text("record_id"),
    /**
     * Contracts §151 (migration `0070_lk_device_event_subject`): what the event is about, other than
     * a record — the key of a finding (`finding_opened`, `finding_closed`), kept so that a device
     * connected again finds the request of the finding. Null for the other kinds and for receipts
     * written before the migration.
     */
    subject: text("subject"),
    received_at: integer("received_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.link_id, t.event_id] }),
    index("lk_device_event_received_idx").on(t.received_at),
    index("lk_device_event_record_idx").on(t.link_id, t.record_id),
    index("lk_device_event_subject_idx").on(t.subject),
  ],
);

/**
 * Contracts §181.3 (migration `0085_lk_device_stop_context`): what the machine saw at a stop — the
 * finding behind it, one row per stop, written by the first of three events and never overwritten:
 * an accepted `run_state` `stopped` that carries a `finding`, an accepted `finding_opened` from the
 * same link during the stop or up to 10 minutes after it ends (the main path: a finding opens one to
 * two minutes after the stop), or a `help_request` with a `finding` on its stop. `kind` is the event
 * that wrote it (with `event_id` and its `at`), `request_id` the request that event made or joined
 * (so a work order made from the finding's request finds the context), `candidates_json` a JSON
 * array of strings, `received_at` when the server took it. `downtime_id` is no foreign key: the
 * stop is an op-log record. Server-only; a restore keeps it as it was, like the receipts.
 */
export const lk_device_stop_context = sqliteTable(
  "lk_device_stop_context",
  {
    downtime_id: text("downtime_id").primaryKey(),
    link_id: text("link_id")
      .notNull()
      .references(() => lk_device_link.id),
    event_id: text("event_id").notNull(),
    kind: text("kind").notNull(),
    at: integer("at").notNull(),
    request_id: text("request_id"),
    code: text("code").notNull(),
    message: text("message").notNull(),
    upstream: text("upstream"),
    downstream: text("downstream"),
    candidates_json: text("candidates_json").notNull(),
    check_first: text("check_first"),
    summary: text("summary"),
    received_at: integer("received_at").notNull(),
  },
  (t) => [index("lk_device_stop_context_request_idx").on(t.request_id)],
);

/**
 * Contracts §189.2 (migration `0086_lk_drawing_parts`): a part number of the machine's drawing a
 * manager hid from the machine's «On the drawing» list. Keyed by asset, not by link, so a hidden
 * number stays hidden after a new drawing or a new device; `part_key` is the number trimmed and
 * upper case (§139.1's `codeKey`). Server-only.
 */
export const lk_drawing_part_hidden = sqliteTable(
  "lk_drawing_part_hidden",
  {
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    part_key: text("part_key").notNull(),
    hidden_by: text("hidden_by").notNull(),
    hidden_at: integer("hidden_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.asset_id, t.part_key] })],
);
