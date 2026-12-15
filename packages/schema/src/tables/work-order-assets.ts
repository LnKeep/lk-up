import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { work_order } from "./work.ts";

/** At most this many extra assets on one work order (contracts §62.1), and on a PM schedule. */
export const WORK_ORDER_ASSETS_MAX = 50;

/** Longest reason an asset of a round was skipped for ("No access"). */
export const SKIP_REASON_MAX = 200;

/**
 * One extra asset of a work order — a round (contracts §62, decision 1 of part XI). The work order's
 * own `asset_id` stays the main asset (visibility, reports, MTBF); the others are these rows, in
 * `position` order. The checklist is answered per asset (`checklist_result.asset_id`). An asset of
 * a round may be skipped with a reason (decision 2): a skipped asset needs no answers to close.
 * Read and written with its work order (`ParentRef`), exactly like a checklist answer (migration
 * `0022_work_order_assets`).
 */
export const work_order_asset = sqliteTable(
  "work_order_asset",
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
    /** Order within the work order (smallest first); the main asset always comes before. */
    position: integer("position").notNull().default(0),
    /** Set = skipped with this reason ("No access"); null = to be answered. */
    skipped_reason: text("skipped_reason"),
    ...editableColumns(),
  },
  (t) => [
    index("work_order_asset_wo_idx").on(t.work_order_id),
    index("work_order_asset_asset_idx").on(t.asset_id),
  ],
);
