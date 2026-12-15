import { z } from "zod";
import type { floor_plan_pin } from "../tables/floor-plans.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// floor_plan_pin (contracts §102.6) -----------------------------------------------------------

/** Per cent of the plan image's width or height, 0–100. */
export const PlanPercentSchema = z.number().finite().min(0).max(100);

export const FloorPlanPinInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    location_id: UlidSchema,
    asset_id: UlidSchema,
    x: PlanPercentSchema,
    y: PlanPercentSchema,
  })
  .strict();
export const FloorPlanPinUpdateSchema = updateOf(FloorPlanPinInsertSchema).strict();
export type FloorPlanPinInsert = z.infer<typeof FloorPlanPinInsertSchema>;
export type FloorPlanPinUpdate = z.infer<typeof FloorPlanPinUpdateSchema>;
type FloorPlanPinRow = typeof floor_plan_pin.$inferInsert;
type _PinOk = Assert<Extends<FloorPlanPinInsert, FloorPlanPinRow>>;
type _PinKeys = Assert<SameKeys<FloorPlanPinInsert, Omit<FloorPlanPinRow, SyncColumns>>>;
