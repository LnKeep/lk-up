import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { person } from "./people.ts";
import { work_order } from "./work.ts";

/** The longest default loan of a tool, in hours (a year; contracts §106.1). */
export const TOOL_LOAN_HOURS_MAX = 8_760;

/** The longest note on a checkout or a check-in (contracts §106.2). */
export const TOOL_NOTE_MAX = 200;

/**
 * A tool (plan 6.1 П3; contracts §106, migration `00NN_tools`): an asset that is lent out from its
 * crib — the asset's own location — and comes back. The asset stays what it was (no new asset
 * kind); this row only says "it is a tool" and how long a loan lasts by default (`loan_hours`, null
 * = no due-back by default). One live row per asset (`tool_duplicate`), on the asset's site
 * (`tool_site`). Read by every role of the site, written by its managers. Deleting the row makes
 * the asset a plain asset again; its checkouts and check-ins stay.
 */
export const tool = sqliteTable(
  "tool",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    /** The default time until a checkout is due back, 1–8760 hours; null = none by default. */
    loan_hours: integer("loan_hours"),
    ...editableColumns(),
  },
  (t) => [index("tool_site_idx").on(t.site_id), index("tool_asset_idx").on(t.asset_id)],
);

/**
 * Someone took a tool (contracts §106.2): an append-only fact — who has it (`person_id`), for
 * which work order (optional), until when (`due_back_at`, optional). Open while it is live and no
 * live check-in names it. Two checkouts of one tool made offline are both kept: the tool reads
 * "out twice" and the later one gets a Needs attention card (§106.4) — never a lost fact.
 */
export const tool_checkout = sqliteTable(
  "tool_checkout",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    /** Who has the tool. */
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    work_order_id: text("work_order_id").references(() => work_order.id),
    /** When it is due back, unix ms; null = no due-back. */
    due_back_at: integer("due_back_at"),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("tool_checkout_asset_idx").on(t.asset_id, t.at),
    index("tool_checkout_site_idx").on(t.site_id),
    index("tool_checkout_person_idx").on(t.person_id),
  ],
);

/**
 * The tool came back (contracts §106.2): an append-only fact that closes one checkout
 * (`checkout_id`, of the same asset — `tool_checkin_mismatch`). A second check-in of the same
 * checkout is kept and changes nothing. Read with its checkout.
 */
export const tool_checkin = sqliteTable(
  "tool_checkin",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    checkout_id: text("checkout_id")
      .notNull()
      .references(() => tool_checkout.id),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("tool_checkin_checkout_idx").on(t.checkout_id),
    index("tool_checkin_asset_idx").on(t.asset_id, t.at),
    index("tool_checkin_site_idx").on(t.site_id),
  ],
);
