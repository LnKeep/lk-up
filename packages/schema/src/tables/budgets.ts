import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site } from "./core.ts";

/** Longest GL code (`6100`, `5.1.02`) and GL code name (contracts §122.1). */
export const GL_CODE_MAX = 40;
export const GL_NAME_MAX = 120;

/** The years a budget may name (contracts §122.4). */
export const BUDGET_YEAR_MIN = 2000;
export const BUDGET_YEAR_MAX = 2100;

/**
 * A general-ledger code (plan 6.1 П4; contracts §122.1, migration `gl_budgets`): the accounting
 * line a cost belongs to. `site_id` is the scope (§68.3): a site's code, or the whole organization
 * (null). No two codes share a key (trimmed, lower-case) where either is org-wide or both are of
 * one site (`gl_code_taken`, an inactive one counts); the scope is fixed (`gl_code_scope_fixed`).
 * Never deleted — renamed or deactivated: `active` false means no form offers it, while every row
 * that names it stays valid and counted.
 */
export const gl_code = sqliteTable(
  "gl_code",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    ...editableColumns(),
  },
  (t) => [index("gl_code_site_idx").on(t.site_id)],
);

/**
 * A budget of one site for one fiscal year (contracts §122.4): `gl_code_id` null is **the site's
 * total**, otherwise the amount for that code (org-wide or of the site). `amount` is money to the
 * cent in the **site's currency**. One live row per (`site_id`, `year`, `gl_code_id`)
 * (`budget_duplicate`); the three keys never change (`budget_key_fixed`). `year` names the
 * fiscal year by the calendar year it starts in (§122.3). A site's record, not reference data:
 * `site_id` is NOT NULL — an org-wide budget would add currencies.
 */
export const budget = sqliteTable(
  "budget",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    year: integer("year").notNull(),
    gl_code_id: text("gl_code_id").references(() => gl_code.id),
    amount: real("amount").notNull(),
    ...editableColumns(),
  },
  (t) => [
    index("budget_site_year_idx").on(t.site_id, t.year),
    index("budget_gl_code_idx").on(t.gl_code_id),
  ],
);
