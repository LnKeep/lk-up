import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { work_order } from "./work.ts";

/**
 * What a scan confirms (contracts §89.1): the work order's start, its close, or one listed asset
 * of a round before that asset's answers (`item`).
 */
export const SCAN_MOMENTS = ["start", "close", "item"] as const;

/** The longest reason of a confirmation by hand (contracts §89.1). */
export const SCAN_REASON_MAX = 200;

/**
 * Someone stood at the machine (contracts §89, migration `0037_scan_confirm`): an append-only fact
 * that a person scanned the label of `asset_id` for `work_order_id` at a `moment`, or — `manual`
 * — that a manager confirmed it by hand with a `reason`. Site-scoped and read with its work order;
 * the scanning node is the op's as usual. Soft: the authority refuses no status change for a
 * missing confirmation; the work order shows «Done without scan» instead. A wrong confirmation is
 * retracted by a manager.
 */
export const scan_confirmation = sqliteTable(
  "scan_confirmation",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    moment: text("moment", { enum: SCAN_MOMENTS }).notNull(),
    /** True: confirmed by hand by a manager (no scan), `reason` required. */
    manual: integer("manual", { mode: "boolean" }).notNull().default(false),
    /** Why it was confirmed by hand (1–200 characters); null for a scan. */
    reason: text("reason"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("scan_confirmation_wo_idx").on(t.work_order_id, t.at),
    index("scan_confirmation_site_idx").on(t.site_id),
  ],
);
