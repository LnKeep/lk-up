import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  LOG_CURSOR_GAP_REASONS,
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_FORMATS,
  WEBHOOK_PAUSE_REASONS,
  type WebhookEventKind,
} from "../webhooks.ts";
import { site } from "./core.ts";

// Server-only (contracts §116, migration `00NN_webhooks`): never synced, never pulled, carried by
// the snapshot like `person_secret` and `smtp.password` (a restore brings them back as they were).

/**
 * The durable cursor of one log follower over the accepted-op log (contracts §116.1, §116.3):
 * `(epoch, seq)` is the last entry passed over; one row per consumer name. The `gap_*` columns
 * hold the last jump forward the follower had to make (§116.4) and nothing older.
 */
export const log_cursor = sqliteTable("log_cursor", {
  name: text("name").primaryKey(),
  epoch: text("epoch").notNull(),
  seq: integer("seq").notNull(),
  updated_at: integer("updated_at").notNull(),
  last_error: text("last_error"),
  last_error_at: integer("last_error_at"),
  gap_reason: text("gap_reason", { enum: LOG_CURSOR_GAP_REASONS }),
  gap_at: integer("gap_at"),
  gap_from_epoch: text("gap_from_epoch"),
  gap_from_seq: integer("gap_from_seq"),
  gap_to_epoch: text("gap_to_epoch"),
  gap_to_seq: integer("gap_to_seq"),
});

/**
 * An outgoing webhook (contracts §116.9): where to post, the events it wants (`kinds`, a sorted
 * set of `WEBHOOK_EVENT_KINDS`), for which site (null = every site), in which format and language
 * (null = the event's site). `secret` is `whsec_…`, shown once at create and rotate; only admins
 * write the rows.
 */
export const webhook = sqliteTable("webhook", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  secret: text("secret").notNull(),
  kinds: text("kinds", { mode: "json" }).$type<WebhookEventKind[]>().notNull(),
  site_id: text("site_id").references(() => site.id),
  format: text("format", { enum: WEBHOOK_FORMATS }).notNull().default("json"),
  locale: text("locale"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  paused_reason: text("paused_reason", { enum: WEBHOOK_PAUSE_REASONS }),
  paused_at: integer("paused_at"),
  /** Failed events in a row; a delivery that ends 2xx sets it to 0. */
  failures: integer("failures").notNull().default(0),
  last_success_at: integer("last_success_at"),
  last_failure_at: integer("last_failure_at"),
  secret_rotated_at: integer("secret_rotated_at"),
  created_by: text("created_by").notNull(),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
});

/**
 * One event for one webhook (contracts §116.10): `body` is rendered once and frozen, so retries and
 * «Send again» post the same bytes; `(webhook_id, event_id)` is unique, so a re-handed batch adds
 * nothing. Kept 30 days. The delete route deletes a webhook's rows itself (no cascade).
 */
export const webhook_delivery = sqliteTable(
  "webhook_delivery",
  {
    id: text("id").primaryKey(),
    webhook_id: text("webhook_id")
      .notNull()
      .references(() => webhook.id),
    event_id: text("event_id").notNull(),
    kind: text("kind").notNull(),
    epoch: text("epoch"),
    seq: integer("seq"),
    site_id: text("site_id"),
    body: text("body").notNull(),
    status: text("status", { enum: WEBHOOK_DELIVERY_STATUSES }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    next_at: integer("next_at"),
    last_attempt_at: integer("last_attempt_at"),
    response_code: integer("response_code"),
    duration_ms: integer("duration_ms"),
    error: text("error"),
    test: integer("test", { mode: "boolean" }).notNull().default(false),
    created_at: integer("created_at").notNull(),
    delivered_at: integer("delivered_at"),
  },
  (t) => [
    uniqueIndex("webhook_delivery_event_idx").on(t.webhook_id, t.event_id),
    index("webhook_delivery_due_idx").on(t.status, t.next_at),
    index("webhook_delivery_webhook_idx").on(t.webhook_id, t.created_at),
  ],
);
