// What a list tells its filter bar (contracts §56): the fields of its Filter menu, its sort
// choices, its columns as text (the CSV and the print view) and its built-in views. Each list
// builds these in its own module (`lib/lists/*`); the bar only renders them.

import type { SavedViewList } from "@lkup/schema";
import type { QuerySpec, SortDir } from "../../lib/list-query.ts";

export interface FilterOption {
  value: string;
  label: string;
  /** Nesting in a tree (assets, locations): the option is indented. */
  depth?: number;
  /** An `<optgroup>` (the site, when a person has several). */
  group?: string;
}

/**
 * One field of the Filter menu and the phone sheet:
 * - `multi`: a box per option, several at once (statuses, priorities);
 * - `select`: one pick among the options (an asset, a person, a due bucket);
 * - `period`: the last N days or a range of dates (`30d`, `2026-09-01..2026-09-30`).
 */
export interface FilterField {
  key: string;
  label: string;
  kind: "multi" | "select" | "period";
  options: readonly FilterOption[];
  /** The first option of a select ("Any asset"). */
  anyLabel?: string;
  /** The chip of a value, when it is not the option's label ("Line 2 and below"). */
  chip?: (value: string) => string;
}

export interface SortChoice {
  key: string;
  label: string;
  /** The direction a first click on the header or the select picks. */
  defaultDir: SortDir;
}

/** A column as text: the header, and the cell for the CSV and the print view. */
export interface ListColumn<Row> {
  key: string;
  header: string;
  text: (row: Row) => string;
  /**
   * The CSV's cell when it differs from the printed one (contracts §59.3): a number is just a
   * number there — no thousands separator, unit or currency sign.
   */
  csv?: (row: Row) => string;
  /** A column only the CSV writes (the unit a printed cell shows beside its number). */
  csvOnly?: boolean;
  /**
   * Contracts §70: a number column — right-aligned in the table PDF, and in the Excel file its
   * CSV cell (a plain number) becomes a number; `format` says money (two decimals) or a unit
   * price (two to four).
   */
  numeric?: boolean;
  format?: "money" | "price";
}

/** A view every person of the right role has on a list ("My open work orders"). */
export interface BuiltInView {
  id: string;
  name: string;
  /** The URL query, no leading `?`. */
  query: string;
}

/** Everything the bar needs about a list. */
export interface ListDef<Row> {
  list: SavedViewList;
  spec: QuerySpec;
  fields: readonly FilterField[];
  sorts: readonly SortChoice[];
  /** The sort select's first option: the list's own order ("Status, then priority"). */
  defaultSort: string;
  columns: readonly ListColumn<Row>[];
  builtIns: readonly BuiltInView[];
}
