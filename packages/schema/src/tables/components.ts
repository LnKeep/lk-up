import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { part } from "./parts.ts";

/**
 * Where a serial-numbered component is now (contracts §37). A new one is a spare. `at_repair`
 * (contracts §164) is a unit sent out and expected back: not installed, not offered by Install
 * until it is back in stock. The column is plain text, so a new value needs no migration.
 */
export const COMPONENT_STATUSES = ["installed", "removed", "spare", "at_repair"] as const;

/** What an installation record says happened to the component on a position. */
export const INSTALLATION_ACTIONS = ["installed", "removed"] as const;

export const COMPONENT_SERIAL_MAX = 80;
export const COMPONENT_NOTE_MAX = 2_000;

/**
 * A component instance (plan 4.3 item 5, 4.4; contracts §37): one physical, serial-numbered
 * part — a motor, a pump head, a heater cartridge — that is installed in a `position` asset,
 * lies in the storeroom as a spare, or was removed. `serial` is unique per site among live rows
 * (the authority refuses `duplicate_serial`); `part_id` names the catalog part it is an instance
 * of (contracts §35) without a foreign key in this migration — the parts track merges in
 * parallel and the integrator adds the key afterwards. An `installed` instance sits in exactly
 * one live position of its site, and a position holds at most one installed instance
 * (`position_invalid`, `position_occupied`); every other status has no position.
 */
export const component_instance = sqliteTable(
  "component_instance",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    serial: text("serial").notNull(),
    name: text("name").notNull(),
    /** The catalog part (contracts §35), once the tables merged: an FK since `0012_parts`. */
    part_id: text("part_id").references(() => part.id),
    manufacturer: text("manufacturer"),
    model: text("model"),
    status: text("status", { enum: COMPONENT_STATUSES }).notNull().default("spare"),
    /** The position it sits in now (an asset of `kind: position`); null unless installed. */
    position_id: text("position_id").references(() => asset.id),
    /** When it was installed where it is now (unix ms); null unless installed. */
    installed_at: integer("installed_at"),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [
    index("component_instance_site_idx").on(t.site_id),
    index("component_instance_position_idx").on(t.position_id),
    index("component_instance_part_idx").on(t.part_id),
  ],
);

/**
 * One installation or removal of a component on a position (contracts §37): the history of the
 * position and of the component. Append-only; read with its component (the parent). The work
 * order it was done under is kept by id without a foreign key (as `source_pm_id` is), so a
 * record never fails for a work order that left the replica.
 */
export const installation_record = sqliteTable(
  "installation_record",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    instance_id: text("instance_id")
      .notNull()
      .references(() => component_instance.id),
    position_id: text("position_id")
      .notNull()
      .references(() => asset.id),
    action: text("action", { enum: INSTALLATION_ACTIONS }).notNull(),
    work_order_id: text("work_order_id"),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("installation_record_instance_idx").on(t.instance_id, t.at),
    index("installation_record_position_idx").on(t.position_id, t.at),
    index("installation_record_site_idx").on(t.site_id),
  ],
);
