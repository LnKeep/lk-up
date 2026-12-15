// Outgoing webhooks and the log follower (plan 6.1 П4; contracts §116): the constants the server's
// follower and delivery code, the zod payloads and the Settings page share. No table is imported
// here, so the table files may use these as column enums.

/**
 * The fixed catalog of event kinds a webhook may ask for (contracts §116.7), in the order the
 * Settings form lists them. `tool.overdue` and `work_order.overdue` are not here: no op says them.
 */
export const WEBHOOK_EVENT_KINDS = [
  "work_order.created",
  "work_order.status_changed",
  "work_order.done",
  "request.created",
  "request.accepted",
  "request.rejected",
  "purchase_order.submitted",
  "purchase_order.approved",
  "purchase_order.sent",
  "purchase_order.received",
  "part.below_min",
  "downtime.started",
  "downtime.ended",
  "asset.created",
  "meter.reading",
] as const;
export type WebhookEventKind = (typeof WEBHOOK_EVENT_KINDS)[number];

/** The body formats of a webhook: the envelope as JSON, or one line of text for Slack / Teams. */
export const WEBHOOK_FORMATS = ["json", "slack", "teams"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

/** The fixed languages of a webhook's lines; null = the language of the event's site. */
export const WEBHOOK_LOCALES = ["en", "es"] as const;
export type WebhookLocale = (typeof WEBHOOK_LOCALES)[number];

/** Why a webhook does not send: an administrator paused it, or its deliveries kept failing. */
export const WEBHOOK_PAUSE_REASONS = ["admin", "failing"] as const;
export type WebhookPauseReason = (typeof WEBHOOK_PAUSE_REASONS)[number];

/** The states of one delivery: waiting (or retrying), done, given up, or skipped at Resume. */
export const WEBHOOK_DELIVERY_STATUSES = ["pending", "delivered", "failed", "skipped"] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

/** Most webhooks one server keeps. */
export const WEBHOOK_MAX = 20;
export const WEBHOOK_NAME_MAX = 80;
export const WEBHOOK_URL_MAX = 2000;
/** One attempt gives up after this long. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** The largest body sent, in bytes. */
export const WEBHOOK_BODY_MAX = 262_144;
/** Attempts per delivery before it is `failed`. */
export const WEBHOOK_MAX_ATTEMPTS = 10;
/** Failed events in a row after which a webhook pauses itself. */
export const WEBHOOK_PAUSE_AFTER = 10;
/** Delivery rows older than this many days are deleted, whatever their status. */
export const WEBHOOK_KEEP_DAYS = 30;
/** The longest error text kept on a delivery or a follower cursor, in characters. */
export const WEBHOOK_ERROR_MAX = 500;

/**
 * Why a log follower's cursor jumped (contracts §116.4): the log was pruned past it, the server was
 * restored from a snapshot, the row was ahead of the log, or its epoch is unknown.
 */
export const LOG_CURSOR_GAP_REASONS = [
  "pruned",
  "restore",
  "cursor_ahead",
  "epoch_unknown",
] as const;
export type LogCursorGapReason = (typeof LOG_CURSOR_GAP_REASONS)[number];
