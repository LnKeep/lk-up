import { index, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { person } from "./people.ts";

/** The lists a view can be saved on (contracts §56). */
export const SAVED_VIEW_LISTS = [
  "work_orders",
  "requests",
  "assets",
  "parts",
  "pm",
  // Contracts §70.1: the document and procedure lists got the filter bar.
  "documents",
  "procedures",
  // Contracts §84.1: the vendor list under Settings.
  "vendors",
  // Contracts §106.5: the tool list.
  "tools",
  // Contracts §103.9: the purchase order list.
  "purchase_orders",
] as const;

/** Longest view name. */
export const SAVED_VIEW_NAME_MAX = 60;

/** Longest saved query: the list's URL query without the leading `?`. */
export const SAVED_VIEW_QUERY_MAX = 2000;

/**
 * A list view a person saved (contracts §56, decision 8): the filters, the sort and the search of
 * one list as its URL query, under a name. Per person, like `notification`: only its owner reads
 * or writes it, on every device of theirs, offline too; nobody else (admins included) ever
 * receives it. `position` orders the person's views of a list (smallest first).
 */
export const saved_view = sqliteTable(
  "saved_view",
  {
    id: id(),
    /** The owner. */
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    list: text("list", { enum: SAVED_VIEW_LISTS }).notNull(),
    name: text("name").notNull(),
    /** The URL query of the list (`status=open&sort=-due`), no leading `?`. */
    query: text("query").notNull(),
    position: real("position").notNull().default(0),
    ...editableColumns(),
  },
  (t) => [index("saved_view_person_idx").on(t.person_id, t.list)],
);
