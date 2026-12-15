import { z } from "zod";
import {
  TOOL_LOAN_HOURS_MAX,
  TOOL_NOTE_MAX,
  type tool,
  type tool_checkin,
  type tool_checkout,
} from "../tables/tools.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

/** The default loan of a tool: whole hours, 1 to a year (contracts §106.1). */
export const ToolLoanHoursSchema = z.number().int().min(1).max(TOOL_LOAN_HOURS_MAX);

/** A note on a checkout or a check-in: trimmed, 1–200 characters. */
export const ToolNoteSchema = z.string().trim().min(1).max(TOOL_NOTE_MAX);

// tool (contracts §106.1) ---------------------------------------------------------------------

const toolFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    asset_id: UlidSchema,
    loan_hours: ToolLoanHoursSchema.nullable().optional(),
  })
  .strict();

export const ToolInsertSchema = toolFields;
/** A tool stays with its asset and site: an update changes only the loan period. */
export const ToolUpdateSchema = updateOf(toolFields)
  .omit({ site_id: true, asset_id: true })
  .strict();
export type ToolInsert = z.infer<typeof ToolInsertSchema>;
export type ToolUpdate = z.infer<typeof ToolUpdateSchema>;
type ToolRow = typeof tool.$inferInsert;
type _ToolOk = Assert<Extends<ToolInsert, ToolRow>>;
type _ToolKeys = Assert<SameKeys<ToolInsert, Omit<ToolRow, SyncColumns>>>;

// tool_checkout (contracts §106.2) ------------------------------------------------------------

const toolCheckoutFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  asset_id: UlidSchema,
  person_id: UlidSchema,
  work_order_id: UlidSchema.nullable().optional(),
  due_back_at: UnixMsSchema.nullable().optional(),
  note: ToolNoteSchema.nullable().optional(),
});
const toolCheckoutPair = appendPair(toolCheckoutFields);
export const ToolCheckoutAppendSchema = toolCheckoutPair.append;
export const ToolCheckoutRetractSchema = toolCheckoutPair.retract;
export type ToolCheckoutAppend = z.infer<typeof ToolCheckoutAppendSchema>;
type ToolCheckoutRow = typeof tool_checkout.$inferInsert;
type _ToolCheckoutOk = Assert<Extends<ToolCheckoutAppend, ToolCheckoutRow>>;
type _ToolCheckoutKeys = Assert<SameKeys<ToolCheckoutAppend, ToolCheckoutRow>>;

// tool_checkin (contracts §106.2) -------------------------------------------------------------

const toolCheckinFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  asset_id: UlidSchema,
  checkout_id: UlidSchema,
  note: ToolNoteSchema.nullable().optional(),
});
const toolCheckinPair = appendPair(toolCheckinFields);
export const ToolCheckinAppendSchema = toolCheckinPair.append;
export const ToolCheckinRetractSchema = toolCheckinPair.retract;
export type ToolCheckinAppend = z.infer<typeof ToolCheckinAppendSchema>;
type ToolCheckinRow = typeof tool_checkin.$inferInsert;
type _ToolCheckinOk = Assert<Extends<ToolCheckinAppend, ToolCheckinRow>>;
type _ToolCheckinKeys = Assert<SameKeys<ToolCheckinAppend, ToolCheckinRow>>;
