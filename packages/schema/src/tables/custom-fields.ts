import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";

/** What a custom field hangs on (contracts §41; requests since §65.2). */
export const CUSTOM_FIELD_ENTITIES = ["asset", "work_order", "request"] as const;

/** How a custom field is typed; a `date` value is unix ms, a `select` value one of the options. */
export const CUSTOM_FIELD_KINDS = ["text", "number", "date", "boolean", "select"] as const;

/** A key is a slug: lower-case letters, digits and underscores, 1–40 characters. */
export const CUSTOM_FIELD_KEY_RE = /^[a-z0-9_]{1,40}$/;
export const CUSTOM_FIELD_KEY_MAX = 40;
export const CUSTOM_FIELD_LABEL_MAX = 80;
/** A `select` field offers 1–50 options of at most 80 characters each. */
export const CUSTOM_FIELD_OPTIONS_MAX = 50;
export const CUSTOM_FIELD_OPTION_MAX = 80;
/** Longest text value. */
export const CUSTOM_VALUE_TEXT_MAX = 2_000;

/** What a custom field value holds: a string, a number (a date as unix ms), a boolean, or nothing. */
export type CustomValue = string | number | boolean | null;

/**
 * A custom field definition (plan 4.2, 4.4; contracts §41), org-wide like `category`: no
 * `site_id`, every site sees the same fields. `key` is unique per entity among live rows (the
 * authority's `duplicate_key`); `options` is the list a `select` field offers; `required_on_close`
 * marks a work-order field the Done sheet waits for (mirrored in `org.settings.required_close_fields`
 * as `cf:<id>`); `position` orders the fields on the pages and forms. A soft-deleted definition
 * keeps its values in the export. Request fields only (contracts §65.2): `on_report` shows the
 * field on the anonymous `/report` page, `required` makes a create wait for a value.
 */
export const custom_field_def = sqliteTable(
  "custom_field_def",
  {
    id: id(),
    entity: text("entity", { enum: CUSTOM_FIELD_ENTITIES }).notNull(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    kind: text("kind", { enum: CUSTOM_FIELD_KINDS }).notNull(),
    options: text("options", { mode: "json" }).$type<string[]>(),
    required_on_close: integer("required_on_close", { mode: "boolean" }).notNull().default(false),
    position: integer("position").notNull().default(0),
    on_report: integer("on_report", { mode: "boolean" }).notNull().default(false),
    required: integer("required", { mode: "boolean" }).notNull().default(false),
    ...editableColumns(),
  },
  (t) => [index("custom_field_def_entity_idx").on(t.entity, t.position)],
);

/**
 * One value of a custom field on one record (contracts §41): `site_id` denormalised from the
 * parent (`entity`, `entity_id`), so the read filter needs no join; one live row per
 * `(entity_id, def_id)` (`duplicate_value`); the value's type follows the definition's kind
 * (`custom_value_kind`). Read with the parent; written by whoever may update the parent.
 */
export const custom_field_value = sqliteTable(
  "custom_field_value",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    entity: text("entity", { enum: CUSTOM_FIELD_ENTITIES }).notNull(),
    entity_id: text("entity_id").notNull(),
    def_id: text("def_id")
      .notNull()
      .references(() => custom_field_def.id),
    value: text("value", { mode: "json" }).$type<CustomValue>(),
    ...editableColumns(),
  },
  (t) => [
    index("custom_field_value_record_idx").on(t.entity, t.entity_id),
    index("custom_field_value_def_idx").on(t.def_id),
    index("custom_field_value_site_idx").on(t.site_id),
  ],
);
