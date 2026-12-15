import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";

/**
 * What a meter measures (contracts §38): a `counter` accumulates (run hours, cycles — a reading
 * never goes down unless the reading says `reset`), a `gauge` is an instantaneous value (a
 * temperature, a pressure).
 */
export const METER_KINDS = ["counter", "gauge"] as const;

export const METER_NOTE_MAX = 2_000;

/**
 * A meter on an asset (plan 4.2; contracts §38), editable and site-scoped: name, unit, kind, a
 * note. Readings are `meter_reading` rows. No PM by meter in 2b.
 */
export const meter = sqliteTable(
  "meter",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    name: text("name").notNull(),
    /** `h`, `cycles`, `km`, `°C`, `bar`… */
    unit: text("unit").notNull(),
    kind: text("kind", { enum: METER_KINDS }).notNull().default("counter"),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [index("meter_site_idx").on(t.site_id), index("meter_asset_idx").on(t.asset_id)],
);

/**
 * One reading of a meter (contracts §38), append-only: the value at `read_at` (the moment of the
 * reading, which may lie before `at` when it is typed in later), by whom, on which work order when
 * it was taken during one, a note, and `reset` for a counter that was zeroed (the authority then
 * lets the value go down, `meter_reading_decreasing`). A correction is a retract.
 */
export const meter_reading = sqliteTable(
  "meter_reading",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    meter_id: text("meter_id")
      .notNull()
      .references(() => meter.id),
    value: real("value").notNull(),
    /** Unix ms of the reading itself. */
    read_at: integer("read_at").notNull(),
    /** The work order it was taken on, when any; no FK (like `source_request_id`). */
    work_order_id: text("work_order_id"),
    note: text("note"),
    reset: integer("reset", { mode: "boolean" }).notNull().default(false),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("meter_reading_meter_idx").on(t.meter_id, t.read_at),
    index("meter_reading_site_idx").on(t.site_id),
  ],
);
