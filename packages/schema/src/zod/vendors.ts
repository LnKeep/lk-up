import { z } from "zod";
import {
  VENDOR_CONTACT_MAX,
  VENDOR_EMAIL_MAX,
  VENDOR_NAME_MAX,
  VENDOR_NOTE_MAX,
  VENDOR_PHONE_MAX,
  VENDOR_WEBSITE_MAX,
  type vendor,
} from "../tables/core.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { editableCreateBase, UlidSchema, updateOf } from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// vendor (contracts §84) -----------------------------------------------------------------------

export const VendorNameSchema = z.string().trim().min(1).max(VENDOR_NAME_MAX);

const text = (max: number) => z.string().trim().min(1).max(max);

const vendorFields = z
  .object({
    ...editableCreateBase,
    /** Null = the whole organization (contracts §68.3). */
    site_id: UlidSchema.nullable().optional(),
    name: VendorNameSchema,
    contact: text(VENDOR_CONTACT_MAX).nullable().optional(),
    phone: text(VENDOR_PHONE_MAX).nullable().optional(),
    email: z.email().max(VENDOR_EMAIL_MAX).nullable().optional(),
    /** Free text as typed (`acme.example` or a full URL); the app links it with https:// when bare. */
    website: text(VENDOR_WEBSITE_MAX).nullable().optional(),
    note: z.string().max(VENDOR_NOTE_MAX).nullable().optional(),
  })
  .strict();

export const VendorInsertSchema = vendorFields;
export const VendorUpdateSchema = updateOf(vendorFields).strict();
export type VendorInsert = z.infer<typeof VendorInsertSchema>;
export type VendorUpdate = z.infer<typeof VendorUpdateSchema>;
type VendorRow = typeof vendor.$inferInsert;
type _VendorOk = Assert<Extends<VendorInsert, VendorRow>>;
type _VendorKeys = Assert<SameKeys<VendorInsert, Omit<VendorRow, SyncColumns>>>;
