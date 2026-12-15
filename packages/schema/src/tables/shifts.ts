import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

/** Longest shift name (contracts §88.1). */
export const SHIFT_NAME_MAX = 60;

/**
 * A shift of a site (plan 6.1 П2; contracts §88.1): «Day» 07:00–15:30 Monday to Friday, «Night»
 * 22:00–06:00. `starts` / `ends` are the site's local wall clock `HH:MM`; a shift whose `ends` is
 * not after its `starts` ends the next day (a night shift; equal times = 24 hours). `days` are
 * the ISO weekdays (1 = Monday … 7 = Sunday) the shift **starts** on. Editable with soft delete;
 * the site never changes (the update schema has no `site_id`). Read by everyone of the site,
 * written by its managers (`permissions.ts`). `name` is unique among the live shifts of the site,
 * any case (`shift_name_taken`). Migration `0038_shifts`.
 */
export const shift = sqliteTable(
  "shift",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    name: text("name").notNull(),
    starts: text("starts").notNull(),
    ends: text("ends").notNull(),
    days: text("days", { mode: "json" }).$type<number[]>().notNull(),
    ...editableColumns(),
  },
  (t) => [index("shift_site_idx").on(t.site_id)],
);

/**
 * One line of a roster (contracts §88.1): a person works shift `shift_id` from `from_date` to
 * `to_date` (both `YYYY-MM-DD`, inclusive, judged on the day a shift starts; `to_date` null =
 * ongoing). `site_id` is the shift's (`shift_assignment_out_of_scope`); the person, the shift and
 * the site never change after the create — a move to another shift ends this line and starts a
 * new one. Read by technicians and up (and viewers) of the site, an operator their own lines;
 * written by the site's managers. The contract's `from` / `to` are SQL keywords, hence the names.
 */
export const shift_assignment = sqliteTable(
  "shift_assignment",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    shift_id: text("shift_id")
      .notNull()
      .references(() => shift.id),
    from_date: text("from_date").notNull(),
    to_date: text("to_date"),
    ...editableColumns(),
  },
  (t) => [
    index("shift_assignment_site_idx").on(t.site_id),
    index("shift_assignment_person_idx").on(t.person_id),
    index("shift_assignment_shift_idx").on(t.shift_id),
  ],
);
