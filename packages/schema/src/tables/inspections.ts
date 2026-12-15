import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";

/** Most answers one check holds: the checklist limit (`CHECKLIST_ITEMS_MAX`, contracts §170.2). */
export const INSPECTION_ANSWERS_MAX = 50;

/** The kinds of item a check asks (contracts §170.2): Yes / No and a number — never text, photo or signature. */
export const INSPECTION_ANSWER_KINDS = ["pass_fail", "number"] as const;
export type InspectionAnswerKind = (typeof INSPECTION_ANSWER_KINDS)[number];

/**
 * The kinds of `inspection` row (contracts §172.2): a **check** of the machine (the operator's check,
 * §170) or a **washdown** run (the washers' checklist, answered on Washdown done). A kind that is
 * absent or null is `check`: a check writes none, so its payload stays the one an older server takes.
 */
export const INSPECTION_KINDS = ["check", "washdown"] as const;
export type InspectionKind = (typeof INSPECTION_KINDS)[number];

/**
 * Whether an `inspection` row (its fields) is a washdown run (contracts §172.2): `kind` is
 * `washdown`. The one helper the web and the server's digest share — every reader of the operator's
 * checks skips runs, and every reader of the runs asks for them.
 */
export function isWashdownRun(fields: { readonly kind?: unknown } | null | undefined): boolean {
  return fields?.kind === "washdown";
}

/**
 * One answer of a check (contracts §170.2), one per **shown** item of the procedure then: no section,
 * no item hidden by `show_if`, never a `text`, `photo` or `signature` item. `label`, `unit`, `min`
 * and `max` are the procedure's then (a snapshot: the procedure may change or go). For a number
 * `pass` = within its limits (no limits → true); **a No is `pass === false`** of either kind.
 * `remark_id` (part 7b) is the remark a No made, a No only.
 */
export interface InspectionAnswer {
  item_id: string;
  label: string;
  kind: InspectionAnswerKind;
  pass: boolean;
  value?: number;
  unit?: string;
  min?: number;
  max?: number;
  remark_id?: string;
}

/**
 * A check of a machine the operator ran from the scan (plan 6.1 I.7; contracts §170, migration
 * `0076_operator_check`): append-only, one row per run, **born complete** and never updated — a
 * check run by mistake is retracted by a manager. `title` and `version` are the procedure's then;
 * `procedure_id` has no foreign key (a procedure deleted while a phone was offline refuses no
 * check); `by_name` is the runner's own name then (operators read no colleague's person row). Read
 * by every role at the site, appended by operators and up as themselves (a viewer never).
 */
export const inspection = sqliteTable(
  "inspection",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    procedure_id: text("procedure_id"),
    title: text("title").notNull(),
    version: integer("version").notNull(),
    answers: text("answers", { mode: "json" }).$type<InspectionAnswer[]>().notNull(),
    by_name: text("by_name"),
    /**
     * Contracts §172.2 (migration `0078_washdown_list`): `washdown` for a run of a washdown
     * checklist, set once in the row (a procedure's kind can be flipped later); null or absent = a
     * check. No backfill.
     */
    kind: text("kind").$type<InspectionKind>(),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("inspection_asset_idx").on(t.asset_id, t.at),
    index("inspection_site_idx").on(t.site_id, t.at),
  ],
);
