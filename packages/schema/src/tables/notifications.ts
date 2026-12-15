import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { person } from "./people.ts";

/**
 * What a notification is about (contracts §25). The text is never stored: the device renders it
 * from `kind` + `params` in the reader's language, the server does the same for Telegram.
 */
export const NOTIFICATION_KINDS = [
  "wo_assigned",
  "wo_done",
  "wo_overdue",
  "wo_comment",
  "request_new",
  "request_accepted",
  "request_rejected",
  "pm_generated",
  // Contracts §38: a checklist reading outside its limits made a corrective work order.
  "checklist_out_of_limits",
  // Contracts §36: a movement took a part's stock below zero / below its minimum.
  "stock_negative",
  "stock_low",
  // Contracts §47: a device asked for access (every admin of the org; opens Settings → Devices).
  "device_pending",
  // Contracts §47: a comment mentioned the person (`@[Name](person id)`, `mentions.ts`).
  "mention",
  // Contracts §69.3: a work order was assigned to a team the person is a member of.
  "wo_team_assigned",
  // Contracts §73.1: the manager's daily digest of a site (07:00 site time; opens the dashboard).
  "daily_digest",
  // Contracts §78.4: someone asked to approve a work order (the site's managers and admins).
  "wo_approval_requested",
  // Contracts §78.4: a manager approved or rejected it (`params.decision`; the asker, the assignee).
  "wo_approval_decided",
  // Contracts §84.3: an asset's warranty ends in 30 days (the site's managers and admins).
  "warranty_ending",
  // Contracts §87.2: a certification of the person (or of a person of the manager's site) ends in
  // 30 days or less (opens the person's certificates).
  "certification_expiring",
  // Contracts §101.7: a vendor's document (a certificate of insurance…) ends in 30 days or less
  // (the site's managers and admins; opens the vendor).
  "vendor_document_expiring",
  // Contracts §110.2: a purchase order waits for approval (the managers and admins of its site).
  "po_approval_requested",
  // Contracts §110.3: the server drafted a purchase order below minimum (the site's managers).
  "po_drafted",
  // Contracts §114.1: a manager approved / rejected a purchase order (the person who asked; a
  // rejection carries the note as `params.reason`).
  "po_approved",
  "po_rejected",
  // Contracts §110.4: a checked-out tool is past its due-back time (the holder and the site's
  // managers, once per checkout; opens the tool's asset).
  "tool_overdue",
  // Contracts §116.11: an outgoing webhook paused itself because its deliveries kept failing (every
  // administrator of the org; opens Settings → Webhooks).
  "webhook_paused",
  // Contracts §119.6: a rule named the person ("when a request is created, tell…"); one kind with a
  // variant per trigger (`params.line`), a note of the rule's own in `params.note`.
  "automation_notice",
  // Contracts §119.14: a rule switched itself off — it kept failing, fired too often, or its
  // owner lost the right to make its changes (the org's administrators and the owner; opens
  // Settings → Automations).
  "automation_paused",
  // Contracts §165.5: an operator's remark ("Tell the mechanic") — every technician, manager and
  // administrator of the site who may read it (a floor-only one: technicians and administrators).
  "remark_new",
  // Contracts §166.2: a mechanic marked the operator's remark Seen — to its writer, once per mechanic.
  "remark_seen",
  // Contracts §166.3: a mechanic recorded a quick fix on the operator's remark — to its writer.
  "remark_fixed",
] as const;

/**
 * The daily job's batch kinds (contracts §194): a phone shows each as one notification under the
 * fixed key `kind:<kind>`, never one per row (Android stops showing an app's notifications at about
 * fifty, so dozens of overdue rows would swallow a new assignment). The Android service
 * (`Collapse.kt`) and the iPhone extension (`Frame.swift`) carry the same set.
 */
export const COLLAPSED_NOTIFICATION_KINDS: readonly string[] = ["wo_overdue", "daily_digest"];

/** The key a phone posts a notification under: `kind:<kind>` for a batch kind, the row's id otherwise (§194). */
export function notificationCollapseKey(id: string, kind: string): string {
  return COLLAPSED_NOTIFICATION_KINDS.includes(kind) ? `kind:${kind}` : id;
}

/**
 * The records a notification opens (tap = open the record; `part` → `/parts/:id`, §36; `asset`
 * and `location` for mentions and `pair_request` for a pending device → `/settings/devices`, §47;
 * `site` for the daily digest → the dashboard, §73.1; `asset` for a warranty that ends, §84.3;
 * `person` for a certification reminder → the person's certificates, §87.2; `vendor` for a vendor
 * document reminder → the vendor's page, §101.7; `purchase_order` for a PO waiting for approval or
 * drafted by the server → the PO's page, §110; the decision of the asker's PO, §114.1;
 * `webhook` for a paused webhook → its page in Settings, §116.11; `automation` for a rule that
 * switched itself off → its page in Settings, §119.14).
 */
export const NOTIFICATION_ENTITIES = [
  "work_order",
  "request",
  "part",
  "asset",
  "location",
  "pair_request",
  "site",
  "person",
  "vendor",
  "purchase_order",
  "webhook",
  "automation",
] as const;

/**
 * Where a notification may also be delivered besides the app: Telegram (contracts §25) and email
 * (contracts §42). The `channel` column has no CHECK constraint (the enum is TypeScript only), so
 * a new channel needs no migration.
 */
export const NOTIFY_CHANNELS = ["telegram", "email"] as const;

/** Numbers, titles and names a notification's text needs; flat and small on purpose. */
export type NotificationParams = Record<string, string | number | null>;

/**
 * A notification for one person (plan 3.3 item 11, contracts §25). Created by the server only
 * (instance-signed ops after a commit); the recipient may set `read_at` and nothing else. Read by
 * the recipient only.
 */
export const notification = sqliteTable(
  "notification",
  {
    id: id(),
    /** The recipient. */
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    kind: text("kind", { enum: NOTIFICATION_KINDS }).notNull(),
    entity: text("entity", { enum: NOTIFICATION_ENTITIES }).notNull(),
    /** The record to open; no FK (polymorphic, like `comment.entity_id`). */
    entity_id: text("entity_id").notNull(),
    params: text("params", { mode: "json" }).$type<NotificationParams>(),
    /** Null until the recipient opens it (or marks everything read). */
    read_at: integer("read_at"),
    ...editableColumns(),
  },
  (t) => [
    index("notification_person_idx").on(t.person_id, t.created_at),
    index("notification_unread_idx").on(t.person_id, t.read_at),
  ],
);

/**
 * Server-only: the Telegram chat a person linked with `/start <code>` (contracts §25). `locale`
 * is the app language the person had when they asked for the link code; Telegram messages use
 * it when the person has no `locale` of their own.
 */
export const telegram_link = sqliteTable(
  "telegram_link",
  {
    person_id: text("person_id")
      .primaryKey()
      .references(() => person.id),
    chat_id: text("chat_id").notNull(),
    linked_at: integer("linked_at").notNull(),
    locale: text("locale"),
  },
  (t) => [index("telegram_link_chat_idx").on(t.chat_id)],
);

/**
 * Server-only: a person's switch per notification kind and channel (contracts §25, §42). No row =
 * the channel's default (`DEFAULT_TELEGRAM_KINDS`; email is off for every kind until switched on).
 */
export const notify_pref = sqliteTable(
  "notify_pref",
  {
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    kind: text("kind", { enum: NOTIFICATION_KINDS }).notNull(),
    channel: text("channel", { enum: NOTIFY_CHANNELS }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.person_id, t.kind, t.channel] })],
);

/**
 * Server-only secrets of the server itself: the Telegram bot token (contracts §25) and the SMTP
 * settings as `smtp.*` rows (contracts §42; the password never leaves the server).
 */
export const server_secret = sqliteTable("server_secret", {
  name: text("name").primaryKey(),
  value: text("value").notNull(),
});

/** The phone platforms a push token can come from (contracts §179.2); a browser never registers. */
export const PUSH_PLATFORMS = ["ios", "android"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/** APNs' two hosts: the app's build decides which one issued the token (iOS only). */
export const PUSH_ENVIRONMENTS = ["production", "sandbox"] as const;
export type PushEnvironment = (typeof PUSH_ENVIRONMENTS)[number];

/**
 * Server-only: the push token of a phone, one row per device node (contracts §179.1 (c)). It lives
 * with the session that registered it (`session_id`): the server asks `deviceSignedIn` before every
 * push, so a sign-out, a revoked or forgotten device or a removed person stops it with no hook.
 * The token is kept as the app gave it (an address, §179.1 (d)) and is unique: registering a token
 * takes it from any other row. No FK, never synced.
 */
export const push_device = sqliteTable(
  "push_device",
  {
    device_node_id: text("device_node_id").primaryKey(),
    person_id: text("person_id").notNull(),
    session_id: text("session_id").notNull(),
    platform: text("platform", { enum: PUSH_PLATFORMS }).notNull(),
    /** iOS only: `production` or `sandbox`; null for Android. */
    environment: text("environment", { enum: PUSH_ENVIRONMENTS }),
    token: text("token").notNull(),
    registered_at: integer("registered_at").notNull(),
    last_ok_at: integer("last_ok_at"),
    failures: integer("failures").notNull().default(0),
    last_error: text("last_error"),
  },
  (t) => [
    uniqueIndex("push_device_token_uq").on(t.token),
    index("push_device_person_idx").on(t.person_id),
  ],
);
