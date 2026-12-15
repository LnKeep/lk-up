import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";

/**
 * What a failure code describes (contracts §55): what went wrong (`problem`), why (`cause`) and
 * what was done about it (`action`). A work order carries one of each in its own column.
 */
export const FAILURE_CODE_KINDS = ["problem", "cause", "action"] as const;

/** Longest code (`BRD`, `ELF-02`). */
export const FAILURE_CODE_MAX = 20;
/** Longest name. */
export const FAILURE_CODE_NAME_MAX = 120;
/** Longest description. */
export const FAILURE_CODE_DESCRIPTION_MAX = 2_000;

/**
 * A failure code (contracts §55; parity A4), org-wide reference data like `category`: no
 * `site_id`, every site reads the same list; managers and up keep it. `code` is unique among the
 * live codes of its kind (the authority's `failure_code_duplicate`); an inactive code stays on the
 * work orders that carry it and is no longer offered. A starter code keeps the English `name` it
 * was loaded with; the UI translates that name until someone edits it.
 */
export const failure_code = sqliteTable(
  "failure_code",
  {
    id: id(),
    kind: text("kind", { enum: FAILURE_CODE_KINDS }).notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    ...editableColumns(),
  },
  (t) => [index("failure_code_kind_idx").on(t.kind, t.code)],
);
