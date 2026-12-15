import { z } from "zod";
import { CATEGORY_NAME_MAX, type category } from "../tables/categories.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";
import { CategoryScopeSchema } from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// category (contracts §28) -----------------------------------------------------------------

export const CategoryNameSchema = z.string().trim().min(1).max(CATEGORY_NAME_MAX);

export const CategoryInsertSchema = z
  .object({
    ...editableCreateBase,
    name: CategoryNameSchema,
    applies_to: CategoryScopeSchema,
    // Contracts §65.3: the person told of a new request in the category (work-order categories).
    responsible_id: UlidSchema.nullable().optional(),
    // Contracts §122.2: the GL code the category's costs are booked to (an org-wide code).
    gl_code_id: UlidSchema.nullable().optional(),
  })
  .strict();
export const CategoryUpdateSchema = updateOf(CategoryInsertSchema).strict();
export type CategoryInsert = z.infer<typeof CategoryInsertSchema>;
export type CategoryUpdate = z.infer<typeof CategoryUpdateSchema>;
type CategoryRow = typeof category.$inferInsert;
type _CategoryOk = Assert<Extends<CategoryInsert, CategoryRow>>;
type _CategoryKeys = Assert<SameKeys<CategoryInsert, Omit<CategoryRow, SyncColumns>>>;
