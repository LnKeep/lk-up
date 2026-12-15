import { z } from "zod";
import { METER_NOTE_MAX, type meter, type meter_reading } from "../tables/meters.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { MeterKindSchema } from "./enums.ts";
import { UnitSchema } from "./pm.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// meter (contracts §38) ------------------------------------------------------------------------

const meterFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    asset_id: UlidSchema,
    name: ShortText,
    unit: UnitSchema,
    kind: MeterKindSchema.default("counter"),
    note: z.string().trim().min(1).max(METER_NOTE_MAX).nullable().optional(),
  })
  .strict();

export const MeterInsertSchema = meterFields;
export const MeterUpdateSchema = updateOf(meterFields).strict();
export type MeterInsert = z.infer<typeof MeterInsertSchema>;
export type MeterUpdate = z.infer<typeof MeterUpdateSchema>;
type MeterRow = typeof meter.$inferInsert;
type _MeterOk = Assert<Extends<MeterInsert, MeterRow>>;
type _MeterKeys = Assert<SameKeys<MeterInsert, Omit<MeterRow, SyncColumns>>>;

// meter_reading --------------------------------------------------------------------------------

/**
 * A reading: a finite value at `read_at` (the app defaults it to now; a reading typed in later
 * names the moment it was taken), a `reset` when a counter was zeroed. A counter that goes down
 * without `reset` is the authority's refusal (`meter_reading_decreasing`).
 */
const meterReadingFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  meter_id: UlidSchema,
  value: z.number().finite(),
  read_at: UnixMsSchema,
  work_order_id: UlidSchema.nullable().optional(),
  note: z.string().trim().min(1).max(METER_NOTE_MAX).nullable().optional(),
  reset: z.boolean().default(false),
});
const meterReadingPair = appendPair(meterReadingFields);
export const MeterReadingAppendSchema = meterReadingPair.append;
export const MeterReadingRetractSchema = meterReadingPair.retract;
export type MeterReadingAppend = z.infer<typeof MeterReadingAppendSchema>;
type MeterReadingRow = typeof meter_reading.$inferInsert;
type _MrOk = Assert<Extends<MeterReadingAppend, MeterReadingRow>>;
type _MrKeys = Assert<SameKeys<MeterReadingAppend, MeterReadingRow>>;
