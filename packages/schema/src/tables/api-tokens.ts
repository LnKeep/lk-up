// Contracts §115: the API tokens and the idempotency keys of the REST API v1 — server-only tables,
// never synced, never read through an API as rows. The secret of a token is never stored, only
// its hash and a 4-character hint; the node's private key never leaves the server.

import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { node, person } from "./people.ts";

/** Contracts §115.1: what a token may do — `read` lists and gets, `write` also creates and patches. */
export const API_TOKEN_SCOPES = ["read", "write"] as const;

/**
 * Contracts §158.1: the scope of a person's own calendar link — it reads one iCalendar feed and
 * nothing else: no REST, no MCP, no sync. An admin cannot choose it (`API_TOKEN_SCOPES` stays the
 * choices); the person makes it for themselves (`POST /api/session/calendar-link`).
 */
export const CALENDAR_SCOPE = "calendar" as const;

/**
 * Contracts §174.1 (c): the scope of a phone's notification token — it reads one person's
 * notification stream (`GET /api/notify/stream`, `POST /api/notify/ack`) and nothing else: no REST,
 * no MCP, no sync, no feed. The app mints it for its own device (`POST
 * /api/session/notifications/phone-token`); an admin cannot choose it.
 */
export const NOTIFY_SCOPE = "notify" as const;

/** Every value the `scope` column holds (the column is plain text, no CHECK: no migration, §158). */
export const API_TOKEN_ROW_SCOPES = [...API_TOKEN_SCOPES, CALENDAR_SCOPE, NOTIFY_SCOPE] as const;

/**
 * Contracts §174.1 (d): the scopes that are a person's own — not an integration an admin lists,
 * revokes or counts among the 50, and no key to `/api/v1` or MCP: `calendar` and `notify`.
 */
export function isPersonalTokenScope(
  scope: string,
): scope is typeof CALENDAR_SCOPE | typeof NOTIFY_SCOPE {
  return scope === CALENDAR_SCOPE || scope === NOTIFY_SCOPE;
}

/**
 * Contracts §115.1–115.2: one row per token, beside its `node` row (`kind: api_token`). The
 * token acts for `person_id`. `token_hash` is sha256 (hex) of `"api-token:" + secret`; `hint` the
 * first 4 characters after `lkup_`; `private_key` the node's Ed25519 key, PKCS#8 base64. State
 * (active, expired, revoked, person inactive) is computed at every use, never stored.
 */
export const api_token = sqliteTable(
  "api_token",
  {
    node_id: text("node_id")
      .primaryKey()
      .references(() => node.id),
    name: text("name").notNull(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    token_hash: text("token_hash").notNull(),
    hint: text("hint").notNull(),
    private_key: text("private_key").notNull(),
    scope: text("scope", { enum: API_TOKEN_ROW_SCOPES }).notNull(),
    /**
     * Contracts §123.12 (4): a `write` token is offered the write tools of the MCP endpoint, and may call
     * them, only when this is on. Default off: a token made for a script or an ERP is not an assistant's.
     * REST v1 does not look at it.
     */
    assistant_writes: integer("assistant_writes", { mode: "boolean" }).notNull().default(false),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    /** Null = never. */
    expires_at: integer("expires_at"),
    last_used_at: integer("last_used_at"),
    revoked_at: integer("revoked_at"),
    revoked_by: text("revoked_by"),
    /**
     * Contracts §174.1 (c): the device (session node) a `notify` token belongs to; null for every other
     * token. The token works only while that node holds a live session of `person_id`. No FK, no index:
     * the lookup by device reads a person's few rows.
     */
    device_node_id: text("device_node_id"),
    /**
     * Contracts §174.1 (c): the session a `notify` token was minted with; null for every other token.
     * The token works only while THAT session is live (not revoked, not expired): a sign-in after its
     * end has a new id and never revives it. Server-only; no FK (the lookup reads one row by id).
     */
    session_id: text("session_id"),
  },
  (t) => [
    uniqueIndex("api_token_hash_uq").on(t.token_hash),
    index("api_token_person_idx").on(t.person_id),
  ],
);

/**
 * Contracts §115.9: the `Idempotency-Key` of a POST or PATCH through a token — the request's
 * hash, its planned writes while it runs (`plan`), and once the outcome is fixed its status and the
 * record (or the refusal's body). Rows
 * older than 24 hours are deleted.
 */
export const api_idempotency = sqliteTable(
  "api_idempotency",
  {
    node_id: text("node_id").notNull(),
    key: text("key").notNull(),
    request_hash: text("request_hash").notNull(),
    created_at: integer("created_at").notNull(),
    status_code: integer("status_code"),
    entity: text("entity"),
    entity_id: text("entity_id"),
    body: text("body"),
    /**
     * The request's writes as planned (unsigned ops, JSON), stored with the row so a re-run after a
     * crash pushes exactly those; cleared when the outcome is fixed. Null on a finished row.
     */
    plan: text("plan"),
  },
  (t) => [
    primaryKey({ columns: [t.node_id, t.key] }),
    index("api_idempotency_created_idx").on(t.created_at),
  ],
);
