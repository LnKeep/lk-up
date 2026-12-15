// Contracts §160: the wall board — a screen on the shop floor with no sign-in, opened by a token.
// A server-only table, never synced and never read through an API as rows. A board is not a node:
// it has no key, signs nothing and has no replica. The secret (`lkboard_…`) is never stored, only
// its hash and a 4-character hint.

import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { id } from "./common.ts";
import { site } from "./core.ts";

/**
 * Contracts §160.1: one row per board. `token_hash` is sha256 (hex) of `"lk-board:" + secret`;
 * `hint` the first 4 characters after `lkboard_`. The board shows ONE site. State (waiting for a
 * screen, connected, revoked) is computed from `last_seen_at` and `revoked_at`, never stored.
 */
export const board_device = sqliteTable(
  "board_device",
  {
    id: id(),
    name: text("name").notNull(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    token_hash: text("token_hash").notNull(),
    hint: text("hint").notNull(),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    last_seen_at: integer("last_seen_at"),
    revoked_at: integer("revoked_at"),
    revoked_by: text("revoked_by"),
  },
  (t) => [
    uniqueIndex("board_device_hash_uq").on(t.token_hash),
    index("board_device_site_idx").on(t.site_id),
  ],
);
