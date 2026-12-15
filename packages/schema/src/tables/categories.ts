import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { gl_code } from "./budgets.ts";
import { editableColumns, id } from "./common.ts";
import { person } from "./people.ts";

/** What a category sorts (contracts §28; parts with §35); costs and time get theirs later in 2b. */
export const CATEGORY_SCOPES = ["asset", "work_order", "part"] as const;

/** Longest category name. */
export const CATEGORY_NAME_MAX = 80;

/**
 * A user category (plan 3.5, contracts §28), org-wide: no `site_id`, every site sees the same
 * list. A soft-deleted category stays readable so old rows keep their name; the forms offer only
 * live ones of the right scope. `responsible_id` (contracts §65.3, work-order categories): the
 * person told of a new request in the category and pre-filled as the assignee when it is accepted.
 */
export const category = sqliteTable("category", {
  id: id(),
  name: text("name").notNull(),
  applies_to: text("applies_to", { enum: CATEGORY_SCOPES }).notNull(),
  responsible_id: text("responsible_id").references(() => person.id),
  /**
   * The GL code the costs of this category are booked to (contracts §122.2): an org-wide code
   * (a category is org-wide). Null = none. Work-order and part categories offer it.
   */
  gl_code_id: text("gl_code_id").references(() => gl_code.id),
  ...editableColumns(),
});
