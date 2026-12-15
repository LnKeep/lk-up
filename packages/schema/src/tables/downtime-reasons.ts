import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";

/** Longest label of a configurable downtime reason (contracts §86.1). */
export const DOWNTIME_REASON_LABEL_MAX = 60;

/**
 * A configurable downtime reason (plan 6.1 П2; contracts §86, the §78.5 pattern, migration
 * `downtime_reasons`): a reason of a stop beside the six built-in `DOWNTIME_REASONS` — «Mould
 * change», «Waiting for QA». Reference data under §68.3: `site_id` null = the whole organization.
 * Read by everyone with a role where it applies (an org-wide one by everyone, like a category), so
 * an operator's stop dialog lists it. Written by a manager at its site, an org-wide one by a
 * manager of any site. `label` is unique among the live defs of one scope, any case
 * (`downtime_reason_label_taken`). `planned`: the stop counts as planned downtime — availability
 * and MTBF (§55) read such a stop as the built-in `planned` (`reliabilityReason` in
 * `reliability.ts`). Soft delete: a deleted def stays readable for the stops that name it, and
 * leaves the stop dialog.
 */
export const downtime_reason_def = sqliteTable(
  "downtime_reason_def",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    label: text("label").notNull(),
    planned: integer("planned", { mode: "boolean" }).notNull().default(false),
    ...editableColumns(),
  },
  (t) => [index("downtime_reason_def_site_idx").on(t.site_id)],
);
