import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { category } from "./categories.ts";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { part, storeroom } from "./parts.ts";
import { person } from "./people.ts";

/** The states of a count session (contracts §104.1): open, then closed or cancelled for good. */
export const STOCK_COUNT_STATUSES = ["open", "closed", "cancelled"] as const;
export type StockCountStatus = (typeof STOCK_COUNT_STATUSES)[number];

/** The longest note on a count session or a count line (contracts §104.1–104.2). */
export const STOCK_COUNT_NOTE_MAX = 200;

/**
 * An inventory count session (plan 6.1 П3; contracts §104, migration `00NN_stock_counts`): one
 * storeroom of a site, optionally narrowed to a part category and the bins starting with
 * `bin_prefix`; `blind` hides the expected quantity from the counters. Open until a manager closes
 * it — one `count` movement per difference, in one `writeMany` — or cancels it; a closed or
 * cancelled session is final (`stock_count_final`) and never deleted. One open session per
 * storeroom (`stock_count_open`). Read by technicians, viewers and up at its site; written by its
 * managers.
 */
export const stock_count = sqliteTable(
  "stock_count",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    storeroom_id: text("storeroom_id")
      .notNull()
      .references(() => storeroom.id),
    /** Only the parts of this part category; null = every category. */
    category_id: text("category_id").references(() => category.id),
    /** Only the parts whose bin starts with this (any case); null = every bin. */
    bin_prefix: text("bin_prefix"),
    /** The counters do not see the expected quantity (a screen rule; managers always do). */
    blind: integer("blind", { mode: "boolean" }).notNull().default(false),
    note: text("note"),
    status: text("status", { enum: STOCK_COUNT_STATUSES }).notNull().default("open"),
    /** Who started the count. */
    started_by: text("started_by")
      .notNull()
      .references(() => person.id),
    /** When it was closed or cancelled, unix ms; null while open. */
    closed_at: integer("closed_at"),
    closed_by: text("closed_by").references(() => person.id),
    ...editableColumns(),
  },
  (t) => [
    index("stock_count_site_idx").on(t.site_id),
    index("stock_count_storeroom_idx").on(t.storeroom_id),
  ],
);

/**
 * One count of one part in a session (contracts §104.2): an append-only fact — `qty` counted (zero
 * is a count) by `by` at `at`. The part's count is its latest live line; counting again adds a
 * line. A line is kept whatever the session's status; one that arrives after the close changes
 * nothing.
 */
export const stock_count_line = sqliteTable(
  "stock_count_line",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    count_id: text("count_id")
      .notNull()
      .references(() => stock_count.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    qty: real("qty").notNull(),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("stock_count_line_count_idx").on(t.count_id, t.at),
    index("stock_count_line_part_idx").on(t.part_id),
    index("stock_count_line_site_idx").on(t.site_id),
  ],
);
