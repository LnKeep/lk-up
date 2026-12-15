import { z } from "zod";
import { unitPriceFits } from "../money.ts";
import {
  LEAD_TIME_DAYS_MAX,
  VENDOR_DOCUMENT_KINDS,
  VENDOR_DOCUMENT_TITLE_MAX,
  VENDOR_PART_NO_MAX,
  VENDOR_PART_NOTE_MAX,
  type vendor_document,
  type vendor_part,
} from "../tables/vendor-parts.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";
import { CalendarDateSchema } from "./skills.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// vendor_part (contracts §101.1) ---------------------------------------------------------------

/** A unit price (contracts §67.1): finite, never negative, at most four decimal places. */
export const UnitPriceSchema = z
  .number()
  .finite()
  .nonnegative()
  .refine(unitPriceFits, "up to 4 decimal places");

const vendorPartFields = z
  .object({
    ...editableCreateBase,
    /** The offer's scope: null = the whole organization (an org-wide part's offer for every site). */
    site_id: UlidSchema.nullable().optional(),
    part_id: UlidSchema,
    vendor_id: UlidSchema,
    vendor_part_no: z.string().trim().min(1).max(VENDOR_PART_NO_MAX).nullable().optional(),
    unit_price: UnitPriceSchema.nullable().optional(),
    lead_time_days: z.number().int().min(0).max(LEAD_TIME_DAYS_MAX).nullable().optional(),
    min_order_qty: z.number().finite().positive().nullable().optional(),
    preferred: z.boolean().optional(),
    note: z.string().max(VENDOR_PART_NOTE_MAX).nullable().optional(),
  })
  .strict();

export const VendorPartInsertSchema = vendorPartFields;
export const VendorPartUpdateSchema = updateOf(vendorPartFields).strict();
export type VendorPartInsert = z.infer<typeof VendorPartInsertSchema>;
export type VendorPartUpdate = z.infer<typeof VendorPartUpdateSchema>;
type VendorPartRow = typeof vendor_part.$inferInsert;
type _VendorPartOk = Assert<Extends<VendorPartInsert, VendorPartRow>>;
type _VendorPartKeys = Assert<SameKeys<VendorPartInsert, Omit<VendorPartRow, SyncColumns>>>;

// vendor_document (contracts §101.6) -----------------------------------------------------------

export const VendorDocumentKindSchema = z.enum(VENDOR_DOCUMENT_KINDS);

const vendorDocumentFields = z
  .object({
    ...editableCreateBase,
    /** The vendor's scope (kept equal to it by `vendor_document_out_of_scope`). */
    site_id: UlidSchema.nullable().optional(),
    vendor_id: UlidSchema,
    kind: VendorDocumentKindSchema.optional(),
    title: z.string().trim().min(1).max(VENDOR_DOCUMENT_TITLE_MAX),
    /** Valid through this date (inclusive); null = does not expire. */
    valid_until: CalendarDateSchema.nullable().optional(),
    note: z.string().max(VENDOR_PART_NOTE_MAX).nullable().optional(),
  })
  .strict();

export const VendorDocumentInsertSchema = vendorDocumentFields;
export const VendorDocumentUpdateSchema = updateOf(vendorDocumentFields).strict();
export type VendorDocumentInsert = z.infer<typeof VendorDocumentInsertSchema>;
export type VendorDocumentUpdate = z.infer<typeof VendorDocumentUpdateSchema>;
type VendorDocumentRow = typeof vendor_document.$inferInsert;
type _VendorDocumentOk = Assert<Extends<VendorDocumentInsert, VendorDocumentRow>>;
type _VendorDocumentKeys = Assert<
  SameKeys<VendorDocumentInsert, Omit<VendorDocumentRow, SyncColumns>>
>;
