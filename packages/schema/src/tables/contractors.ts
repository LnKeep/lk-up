// Contracts §99: the server signer node's key and the contractor links — server-only tables, never
// synced, never read through an API as rows. The token of a link is never stored, only its hash.

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { id } from "./common.ts";
import { site, vendor } from "./core.ts";
import { node, person } from "./people.ts";
import { work_order } from "./work.ts";

/**
 * Contracts §99.1: the private key of the server's signer node (`node.kind = signer`), PKCS#8 in
 * base64. One row; made at start when missing. The public key is the node row's.
 */
export const signer_key = sqliteTable("signer_key", {
  node_id: text("node_id")
    .primaryKey()
    .references(() => node.id),
  private_key: text("private_key").notNull(),
  created_at: integer("created_at").notNull(),
});

/**
 * Contracts §99.4: a link a manager made for a contractor on one work order. `token_hash` is
 * sha256 (hex) of the token in the URL; `person_id` the contractor person the signer acts for.
 * Live while not revoked and before `expires_at`.
 */
export const contractor_link = sqliteTable(
  "contractor_link",
  {
    id: id(),
    token_hash: text("token_hash").notNull(),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    vendor_id: text("vendor_id").references(() => vendor.id),
    name: text("name").notNull(),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    revoked_by: text("revoked_by"),
    revoked_at: integer("revoked_at"),
    last_used_at: integer("last_used_at"),
  },
  (t) => [
    uniqueIndex("contractor_link_token_uq").on(t.token_hash),
    index("contractor_link_wo_idx").on(t.work_order_id),
    index("contractor_link_person_idx").on(t.person_id),
  ],
);
