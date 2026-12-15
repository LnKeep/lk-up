import { z } from "zod";
import {
  SKIP_REASON_MAX,
  WORK_ORDER_ASSETS_MAX,
  type work_order_asset,
} from "../tables/work-order-assets.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// work_order_asset (contracts §62) ------------------------------------------------------------

/** Why an asset of a round was skipped ("No access"); null on an update = unskip. */
export const SkipReasonSchema = z.string().trim().min(1).max(SKIP_REASON_MAX);

const workOrderAssetFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    work_order_id: UlidSchema,
    asset_id: UlidSchema,
    position: z.number().int().min(0).max(1_000_000).default(0),
    skipped_reason: SkipReasonSchema.nullable().optional(),
  })
  .strict();

export const WorkOrderAssetInsertSchema = workOrderAssetFields;
/**
 * Patches of a round's asset: its place in the order and the skip. The work order, the asset and
 * the site never change — removing an asset is a delete, adding one a new row.
 */
export const WorkOrderAssetUpdateSchema = updateOf(workOrderAssetFields)
  .omit({ site_id: true, work_order_id: true, asset_id: true })
  .strict();
export type WorkOrderAssetInsert = z.infer<typeof WorkOrderAssetInsertSchema>;
export type WorkOrderAssetUpdate = z.infer<typeof WorkOrderAssetUpdateSchema>;
type WorkOrderAssetRow = typeof work_order_asset.$inferInsert;
type _WoaOk = Assert<Extends<WorkOrderAssetInsert, WorkOrderAssetRow>>;
type _WoaKeys = Assert<SameKeys<WorkOrderAssetInsert, Omit<WorkOrderAssetRow, SyncColumns>>>;

/**
 * A PM schedule's extra assets (contracts §62.1): at most 50 distinct ulids. Not the main asset
 * and on the schedule's site is the authority's `pm_assets_invalid` (the merged record).
 */
export const AssetIdsSchema = z
  .array(UlidSchema)
  .max(WORK_ORDER_ASSETS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "asset ids must be distinct",
  });
