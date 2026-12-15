import { z } from "zod";
import {
  SAVED_VIEW_LISTS,
  SAVED_VIEW_NAME_MAX,
  SAVED_VIEW_QUERY_MAX,
  type saved_view,
} from "../tables/saved-views.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// saved_view (contracts §56) -------------------------------------------------------------------

export const SavedViewListSchema = z.enum(SAVED_VIEW_LISTS);
export type SavedViewList = z.infer<typeof SavedViewListSchema>;

export const SavedViewNameSchema = z.string().trim().min(1).max(SAVED_VIEW_NAME_MAX);

/** The list's URL query without the leading `?`; empty = the list as it opens. */
export const SavedViewQuerySchema = z
  .string()
  .max(SAVED_VIEW_QUERY_MAX)
  .refine((v) => !v.startsWith("?"), { message: "the query has no leading ?" });

export const SavedViewInsertSchema = z
  .object({
    ...editableCreateBase,
    person_id: UlidSchema,
    list: SavedViewListSchema,
    name: SavedViewNameSchema,
    query: SavedViewQuerySchema,
    position: z.number().finite().optional(),
  })
  .strict();
export const SavedViewUpdateSchema = updateOf(SavedViewInsertSchema).strict();
export type SavedViewInsert = z.infer<typeof SavedViewInsertSchema>;
export type SavedViewUpdate = z.infer<typeof SavedViewUpdateSchema>;
type SavedViewRow = typeof saved_view.$inferInsert;
type _SavedViewOk = Assert<Extends<SavedViewInsert, SavedViewRow>>;
type _SavedViewKeys = Assert<SameKeys<SavedViewInsert, Omit<SavedViewRow, SyncColumns>>>;
