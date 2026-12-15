import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";

/** Longest label of a configurable hold reason (contracts §78.5). */
export const HOLD_REASON_LABEL_MAX = 60;

/**
 * A configurable hold reason (plan 6.1 П2; contracts §78.5, migration `0030_approvals`): a
 * sub-status of `on_hold` beside the five built-in `HOLD_REASONS` — «Waiting for the crane», «QA
 * hold». Reference data under §68.3: `site_id` null = the whole organization. Read by everyone
 * who reads work orders where it applies (any role at its site; an org-wide one by everyone, like a
 * category), so an operator's held work order shows its label. Written by a manager at its site,
 * an org-wide one by a manager of any site. `label` is unique among the live defs of one scope,
 * any case (`hold_reason_label_taken`). Soft delete: a deleted def stays readable for the work
 * orders that name it, and leaves the Hold dialog.
 */
export const hold_reason_def = sqliteTable(
  "hold_reason_def",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    label: text("label").notNull(),
    ...editableColumns(),
  },
  (t) => [index("hold_reason_def_site_idx").on(t.site_id)],
);
