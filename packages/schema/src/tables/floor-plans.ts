import { index, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { asset, location, site } from "./core.ts";

/**
 * A pin on a location's floor plan (plan 6.1 П3; contracts §102.6, migration
 * `asset_value_floor_plans`): an asset at `x` / `y`, per cent (0–100) of the plan image's width and
 * height from its top left corner. Read like the location — every role at the site — and written
 * by a manager at the site. The asset stands at the pin's location or below it, on the pin's site
 * (`floor_plan_pin_out_of_scope`), and has one live pin per plan (`floor_plan_pin_taken`). The plan
 * image is `location.plan_blob_sha`; a pin outlives a replaced image (per cent stays put).
 */
export const floor_plan_pin = sqliteTable(
  "floor_plan_pin",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    location_id: text("location_id")
      .notNull()
      .references(() => location.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    x: real("x").notNull(),
    y: real("y").notNull(),
    ...editableColumns(),
  },
  (t) => [
    index("floor_plan_pin_site_idx").on(t.site_id),
    index("floor_plan_pin_location_idx").on(t.location_id),
    index("floor_plan_pin_asset_idx").on(t.asset_id),
  ],
);
