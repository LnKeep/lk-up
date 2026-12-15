import { z } from "zod";
import {
  BUDGET_YEAR_MAX,
  BUDGET_YEAR_MIN,
  type budget,
  GL_CODE_MAX,
  GL_NAME_MAX,
  type gl_code,
} from "../tables/budgets.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";
import { MoneySchema } from "./purchasing.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// gl_code (contracts §122.1) -------------------------------------------------------------------

/** A GL code as typed: trimmed, 1–40 characters (`6100`, `5.1.02`). */
export const GlCodeCodeSchema = z.string().trim().min(1).max(GL_CODE_MAX);
export const GlCodeNameSchema = z.string().trim().min(1).max(GL_NAME_MAX);

const glCodeFields = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    code: GlCodeCodeSchema,
    name: GlCodeNameSchema,
    /** Inactive: no form offers it; every row that names it stays valid and counted. */
    active: z.boolean().default(true),
  })
  .strict();

export const GlCodeInsertSchema = glCodeFields;
export const GlCodeUpdateSchema = updateOf(glCodeFields).strict();
export type GlCodeInsert = z.infer<typeof GlCodeInsertSchema>;
export type GlCodeUpdate = z.infer<typeof GlCodeUpdateSchema>;
type GlCodeRow = typeof gl_code.$inferInsert;
type _GlOk = Assert<Extends<GlCodeInsert, GlCodeRow>>;
type _GlKeys = Assert<SameKeys<GlCodeInsert, Omit<GlCodeRow, SyncColumns>>>;

// budget (contracts §122.4) --------------------------------------------------------------------

/** A fiscal year named by the calendar year it starts in (contracts §122.3). */
export const BudgetYearSchema = z.number().int().min(BUDGET_YEAR_MIN).max(BUDGET_YEAR_MAX);

const budgetFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    year: BudgetYearSchema,
    /** Null = the site's total; else a code org-wide or of the site. */
    gl_code_id: UlidSchema.nullable().optional(),
    /** In the site's currency, to the cent. */
    amount: MoneySchema,
  })
  .strict();

export const BudgetInsertSchema = budgetFields;
export const BudgetUpdateSchema = updateOf(budgetFields).strict();
export type BudgetInsert = z.infer<typeof BudgetInsertSchema>;
export type BudgetUpdate = z.infer<typeof BudgetUpdateSchema>;
type BudgetRow = typeof budget.$inferInsert;
type _BudgetOk = Assert<Extends<BudgetInsert, BudgetRow>>;
type _BudgetKeys = Assert<SameKeys<BudgetInsert, Omit<BudgetRow, SyncColumns>>>;
