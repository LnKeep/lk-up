import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";

export const ROLES = ["viewer", "operator", "technician", "manager", "admin"] as const;
/** The bases a custom role may be built on (contracts §118.1): the built-in roles but `admin`. */
export const CUSTOM_ROLE_BASES = ["viewer", "operator", "technician", "manager"] as const;
/** Longest custom role name and description (contracts §118.1). */
export const CUSTOM_ROLE_NAME_MAX = 60;
export const CUSTOM_ROLE_DESCRIPTION_MAX = 500;
/** Most switches a custom role holds: the whole catalog (contracts §118.2). */
export const CUSTOM_ROLE_SWITCHES_MAX = 16;
/**
 * Contracts §99.1: `signer` is the server's own signer node — its key (server-only `signer_key`)
 * signs the ops of a person who has no device (a contractor through a link), through the matrix.
 * Contracts §115.1: `api_token` is the node of one API token — its own key (server-only
 * `api_token`) signs the ops of the one staff person it acts for, through the matrix.
 */
export const NODE_KINDS = [
  "phone",
  "browser",
  "station",
  "server",
  "cloud",
  "signer",
  "api_token",
] as const;

/**
 * Contracts §99.2: what a person is besides staff (`person.kind` null). A `contractor` is made by
 * the server for one contractor link: no membership, no sign-in, read at its site only.
 */
export const PERSON_KINDS = ["contractor"] as const;

/**
 * Whether a person row is removed (contracts §127.4, review2 N8): `deleted_at` is set — to any
 * value, `0` included (`DeletePayloadSchema` accepts it from a hand-made delete, and the merge
 * keeps it). The one spelling of "removed" for the server's gate, its invites, sign-in and notices,
 * and the web; a truthiness test would call a person deleted with `0` live.
 */
export function isPersonRemoved(
  fields: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return fields?.deleted_at != null;
}

/** A person. No secrets here: hashes live in `person_secret` (server-only, plan 5.5). */
export const person = sqliteTable("person", {
  id: id(),
  name: text("name").notNull(),
  email: text("email"),
  hourly_rate: real("hourly_rate"),
  locale: text("locale"),
  /**
   * Contracts §81.1: the hours a person can be planned for in a week, in minutes
   * (0–`WEEKLY_CAPACITY_MIN_MAX`); null = the organization's default (`weekly_capacity_hours`).
   * Migration `0029_capacity`; phones ≤ build 21 never write it.
   */
  weekly_capacity_min: integer("weekly_capacity_min"),
  /**
   * Contracts §99.2: null = staff; `contractor` = a person the server made for a contractor link
   * (migration `00NN_contractor_links`). Never changed after the create.
   */
  kind: text("kind", { enum: PERSON_KINDS }),
  /** Contracts §99.2: the site of a contractor (whose people read the name); null for staff. */
  contractor_site_id: text("contractor_site_id").references(() => site.id),
  ...editableColumns(),
});

/** Server-only: PIN and password hashes. Never synced, never readable through the API. */
export const person_secret = sqliteTable("person_secret", {
  person_id: text("person_id")
    .primaryKey()
    .references(() => person.id),
  pin_hash: text("pin_hash"),
  password_hash: text("password_hash"),
  updated_at: integer("updated_at").notNull(),
});

/**
 * Server-only audit log (plan 5.5): sign-ins and refusals, pairing, sessions, passwords and PINs,
 * invites, nodes, backups and restores. Never synced; read through `GET /api/admin/audit`.
 * `who` is the person acting (null for an anonymous refusal), `node` the node id when known,
 * `ip` the peer address, `detail` a small JSON object (never a secret).
 */
export const audit = sqliteTable(
  "audit",
  {
    id: id(),
    at: integer("at").notNull(),
    who: text("who"),
    what: text("what").notNull(),
    node: text("node"),
    ip: text("ip"),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>(),
  },
  (t) => [index("audit_at_idx").on(t.at)],
);

/**
 * A custom role (plan 6.1 П4; contracts §118, migration `custom_roles`): a base role minus switches —
 * it only ever takes things away from `base_role`, never grants (the matrix proves
 * `can(custom, x) ⇒ can(base, x)`). Org-wide reference data with no `site_id` (an admin catalog like
 * `custom_field_def`; a different role per site is the membership's), read by everyone (each device
 * needs its own switches), written by administrators. `name` is unique among live custom roles, any
 * case (`custom_role_name_taken`); `base_role` is fixed after the create (`custom_role_base_fixed`);
 * `switches` is one LWW field — the catalog keys (`ROLE_SWITCHES`) turned **off**, each once, each
 * applicable to the base, the implications held (`custom_role_switches`). A role in use cannot be
 * deleted (`delete_in_use: membership`).
 */
export const custom_role = sqliteTable("custom_role", {
  id: id(),
  name: text("name").notNull(),
  base_role: text("base_role", { enum: CUSTOM_ROLE_BASES }).notNull(),
  description: text("description"),
  switches: text("switches", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  ...editableColumns(),
});

export const membership = sqliteTable(
  "membership",
  {
    id: id(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    role: text("role", { enum: ROLES }).notNull(),
    /**
     * Contracts §118.1: the custom role this membership holds — its switches are taken away from
     * `role`, which stays the base role every client computes roles from. Null = the built-in role.
     */
    custom_role_id: text("custom_role_id").references(() => custom_role.id),
    ...editableColumns(),
  },
  (t) => [
    // Contracts §127.6: one LIVE membership per (person, site). A deleted row keeps its pair, so
    // "Remove from site" then "Add to site" at the same site writes a second row for it.
    uniqueIndex("membership_person_site_live_uq")
      .on(t.person_id, t.site_id)
      .where(sql`${t.deleted_at} IS NULL`),
    index("membership_site_idx").on(t.site_id),
  ],
);

/**
 * A device that signs operations (plan 5.2): phone, browser profile, station, the server
 * itself or the cloud. Server-managed registry; the private key never leaves the device.
 */
export const node = sqliteTable(
  "node",
  {
    id: id(),
    person_id: text("person_id").references(() => person.id),
    kind: text("kind", { enum: NODE_KINDS }).notNull(),
    public_key: text("public_key").notNull(),
    label: text("label"),
    created_at: integer("created_at").notNull(),
    last_seen_at: integer("last_seen_at"),
    revoked_at: integer("revoked_at"),
    /** Set by "forget device" (plan 5.5): the node must wipe and come back with a fresh identity. */
    forgotten_at: integer("forgotten_at"),
    /** Pending ops the device reported with `X-Lkup-Unsynced` on its last push or pull. */
    last_unsynced: integer("last_unsynced"),
  },
  (t) => [index("node_person_idx").on(t.person_id)],
);

/** Server-only sessions (plan 5.5): token hash, person, role, node, optional station. */
export const session = sqliteTable(
  "session",
  {
    id: id(),
    token_hash: text("token_hash").notNull(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    role: text("role", { enum: ROLES }).notNull(),
    node_id: text("node_id")
      .notNull()
      .references(() => node.id),
    station_id: text("station_id"),
    created_at: integer("created_at").notNull(),
    last_seen_at: integer("last_seen_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    revoked_at: integer("revoked_at"),
    /** Contracts §120.9: the end of a session that does not slide (an SSO provider's `session_days`); null = the sliding 30 days. */
    hard_expires_at: integer("hard_expires_at"),
  },
  (t) => [
    uniqueIndex("session_token_uq").on(t.token_hash),
    index("session_person_idx").on(t.person_id),
  ],
);

/**
 * Server-only one-time invites (plan 5.8, phase-1 pairing): `POST /api/pair` with the code
 * registers a node for `person_id` and marks the invite used. `code_hash` is sha256 (hex) of the
 * normalised code (upper case, dashes removed); the code itself is never stored.
 */
export const invite = sqliteTable(
  "invite",
  {
    code_hash: text("code_hash").primaryKey(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    /**
     * Contracts §127.4: who made the invite (the signed-in administrator). Null for the first-run
     * and the demo invite (nobody made them) and on rows from before: unknown. Removing a person
     * deletes the unused invites they made for others, and `pair` refuses one whose maker is
     * removed; there is no foreign key, as for `api_token.created_by`.
     */
    created_by: text("created_by"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    used_at: integer("used_at"),
    used_by_node: text("used_by_node"),
  },
  (t) => [index("invite_person_idx").on(t.person_id)],
);

/**
 * Server-only password reset links (contracts §65.1): `POST /api/sign-in/forgot` mails a link with
 * a random token; `token_hash` is sha256 (hex) of it — the token itself is never stored. A link
 * works for 30 minutes and once (`used_at`).
 */
export const password_reset = sqliteTable(
  "password_reset",
  {
    token_hash: text("token_hash").primaryKey(),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    used_at: integer("used_at"),
  },
  (t) => [index("password_reset_person_idx").on(t.person_id)],
);

export const PAIR_REQUEST_KINDS = ["phone", "browser", "station"] as const;
export const PAIR_REQUEST_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "claimed",
  "cancelled",
] as const;

/**
 * Server-only requests for access without an invite (plan 5.8 path b, contracts §26): a device
 * sends its node key and the name the person typed, an administrator approves it for a person
 * (or rejects it), and the device's next poll opens the session. `poll_hash` is sha256 (hex) of
 * the poll token the device holds; the token itself is never stored. Pending requests expire
 * after 24 hours; `person_id`, `decided_by` and `decided_at` are set by the decision. The device
 * may cancel its own request (`cancelled`, contracts §32; `decided_at` set, `decided_by` null).
 */
export const pair_request = sqliteTable(
  "pair_request",
  {
    id: id(),
    node_id: text("node_id").notNull(),
    public_key: text("public_key").notNull(),
    kind: text("kind", { enum: PAIR_REQUEST_KINDS }).notNull(),
    label: text("label"),
    name: text("name").notNull(),
    note: text("note"),
    ip: text("ip"),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    status: text("status", { enum: PAIR_REQUEST_STATUSES }).notNull(),
    person_id: text("person_id").references(() => person.id),
    decided_by: text("decided_by"),
    decided_at: integer("decided_at"),
    poll_hash: text("poll_hash").notNull(),
  },
  (t) => [
    uniqueIndex("pair_request_poll_uq").on(t.poll_hash),
    index("pair_request_status_idx").on(t.status),
    index("pair_request_key_idx").on(t.public_key),
  ],
);

/**
 * Server-only station registry (contracts §90): a paired device an administrator turned into a
 * shared tablet for one site. `node.kind` cannot carry this — it is what the device reported at
 * pairing (the Mac app pairs as `station`), so only a row here makes a node a station. While the
 * row exists the node's own sessions are refused (`node_station`) and its key signs ops only for
 * a person with a live PIN session on it (`session.station_id` = `node_id`). Deleting the row
 * ends station mode.
 */
export const station = sqliteTable(
  "station",
  {
    node_id: text("node_id")
      .primaryKey()
      .references(() => node.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    created_by: text("created_by"),
    created_at: integer("created_at").notNull(),
  },
  (t) => [index("station_site_idx").on(t.site_id)],
);
