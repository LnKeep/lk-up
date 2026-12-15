import { z } from "zod";
import {
  FAILURE_CODE_DESCRIPTION_MAX,
  FAILURE_CODE_KINDS,
  FAILURE_CODE_MAX,
  FAILURE_CODE_NAME_MAX,
  type failure_code,
} from "../tables/failure-codes.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// failure_code (contracts §55) --------------------------------------------------------------

export const FailureCodeKindSchema = z.enum(FAILURE_CODE_KINDS);
export type FailureCodeKind = z.infer<typeof FailureCodeKindSchema>;

/** `BRD`, `ELF-02`: 1–20 characters, no spaces inside. */
export const FailureCodeCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(FAILURE_CODE_MAX)
  .regex(/^\S+$/, "a code has no spaces");

export const FailureCodeNameSchema = z.string().trim().min(1).max(FAILURE_CODE_NAME_MAX);

/**
 * Create payload. The code is unique among the live codes of its kind — the authority's
 * `failure_code_duplicate`, not the schema's.
 */
export const FailureCodeInsertSchema = z
  .object({
    ...editableCreateBase,
    kind: FailureCodeKindSchema,
    code: FailureCodeCodeSchema,
    name: FailureCodeNameSchema,
    description: z.string().trim().max(FAILURE_CODE_DESCRIPTION_MAX).nullable().optional(),
    active: z.boolean().default(true),
  })
  .strict();
export const FailureCodeUpdateSchema = updateOf(FailureCodeInsertSchema).strict();
export type FailureCodeInsert = z.infer<typeof FailureCodeInsertSchema>;
export type FailureCodeUpdate = z.infer<typeof FailureCodeUpdateSchema>;
type FailureCodeRow = typeof failure_code.$inferInsert;
type _FailureCodeOk = Assert<Extends<FailureCodeInsert, FailureCodeRow>>;
type _FailureCodeKeys = Assert<SameKeys<FailureCodeInsert, Omit<FailureCodeRow, SyncColumns>>>;
