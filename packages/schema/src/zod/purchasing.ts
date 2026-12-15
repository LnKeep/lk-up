import { z } from "zod";
import {
  PO_APPROVAL_DECISIONS,
  PO_APPROVAL_NOTE_MAX,
  PO_INVOICE_NO_MAX,
  PO_LINE_NOTE_MAX,
  PO_LINE_VENDOR_NO_MAX,
  PO_NOTE_MAX,
  PO_STATUSES,
  type po_approval,
  type purchase_order,
  type purchase_order_line,
} from "../tables/purchasing.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { CalendarDateSchema } from "./skills.ts";
import { UnitPriceSchema } from "./vendor-parts.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

export const PoStatusSchema = z.enum(PO_STATUSES);

/** Money to the cent (contracts §67.2): finite, never negative, at most two decimals. */
export const MoneySchema = z
  .number()
  .finite()
  .nonnegative()
  .max(1_000_000_000_000)
  .refine((v) => Math.round(v * 100) / 100 === v, { message: "at most two decimals" });

// purchase_order (contracts §103.1) ------------------------------------------------------------

const purchaseOrderFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    vendor_id: UlidSchema,
    status: PoStatusSchema.optional(),
    expected_on: CalendarDateSchema.nullable().optional(),
    note: z.string().max(PO_NOTE_MAX).nullable().optional(),
    sent_at: UnixMsSchema.nullable().optional(),
    /** Written by the server's rule only (the matrix refuses `true` from anyone else). */
    auto: z.boolean().optional(),
    invoice_no: z.string().trim().min(1).max(PO_INVOICE_NO_MAX).nullable().optional(),
    invoice_amount: MoneySchema.nullable().optional(),
    invoice_date: CalendarDateSchema.nullable().optional(),
  })
  .strict();

/** Create payload. `number` is never in a payload: the authority assigns it (contracts §103.2). */
export const PurchaseOrderInsertSchema = purchaseOrderFields;
export const PurchaseOrderUpdateSchema = updateOf(purchaseOrderFields).strict();
export type PurchaseOrderInsert = z.infer<typeof PurchaseOrderInsertSchema>;
export type PurchaseOrderUpdate = z.infer<typeof PurchaseOrderUpdateSchema>;
type PurchaseOrderRow = typeof purchase_order.$inferInsert;
type _PoOk = Assert<Extends<PurchaseOrderInsert, PurchaseOrderRow>>;
type _PoKeys = Assert<
  SameKeys<PurchaseOrderInsert, Omit<PurchaseOrderRow, SyncColumns | "number">>
>;

// purchase_order_line (contracts §103.1) -------------------------------------------------------

const purchaseOrderLineFields = z
  .object({
    ...editableCreateBase,
    /** The order's site (the authority's `po_line_site`). */
    site_id: UlidSchema,
    purchase_order_id: UlidSchema,
    part_id: UlidSchema,
    storeroom_id: UlidSchema,
    qty: z.number().finite().positive().max(1_000_000_000),
    unit_price: UnitPriceSchema.nullable().optional(),
    vendor_part_no: z.string().trim().min(1).max(PO_LINE_VENDOR_NO_MAX).nullable().optional(),
    note: z.string().max(PO_LINE_NOTE_MAX).nullable().optional(),
    /** Contracts §122.2: an override of the GL code; null = the part's category's. */
    gl_code_id: UlidSchema.nullable().optional(),
  })
  .strict();

export const PurchaseOrderLineInsertSchema = purchaseOrderLineFields;
export const PurchaseOrderLineUpdateSchema = updateOf(purchaseOrderLineFields).strict();
export type PurchaseOrderLineInsert = z.infer<typeof PurchaseOrderLineInsertSchema>;
export type PurchaseOrderLineUpdate = z.infer<typeof PurchaseOrderLineUpdateSchema>;
type PurchaseOrderLineRow = typeof purchase_order_line.$inferInsert;
type _PolOk = Assert<Extends<PurchaseOrderLineInsert, PurchaseOrderLineRow>>;
type _PolKeys = Assert<SameKeys<PurchaseOrderLineInsert, Omit<PurchaseOrderLineRow, SyncColumns>>>;

// po_approval (contracts §103.4) ---------------------------------------------------------------

export const PoApprovalDecisionSchema = z.enum(PO_APPROVAL_DECISIONS);

const poApprovalFields = z.object({
  ...appendBase,
  purchase_order_id: UlidSchema,
  /** The order's site (the authority's `po_approval_site_mismatch`). */
  site_id: UlidSchema,
  decision: PoApprovalDecisionSchema,
  /** The total the manager saw, ≥ 0; required on `approved`. */
  amount: z.number().finite().nonnegative().nullable().optional(),
  /** ≤ 500 characters; required on `rejected`. */
  note: z.string().trim().min(1).max(PO_APPROVAL_NOTE_MAX).nullable().optional(),
});
const poApprovalPair = appendPair(poApprovalFields);
type PoApprovalShape = { decision: string; amount?: number | null; note?: string | null };
const amountOnApproved = (v: PoApprovalShape) => v.decision !== "approved" || v.amount != null;
const amountMessage = { message: "amount is required when approving", path: ["amount"] };
const noteOnRejected = (v: PoApprovalShape) => v.decision !== "rejected" || v.note != null;
const noteMessage = { message: "note is required when rejecting", path: ["note"] };
export const PoApprovalAppendSchema = poApprovalPair.append
  .refine(amountOnApproved, amountMessage)
  .refine(noteOnRejected, noteMessage);
export const PoApprovalRetractSchema = poApprovalPair.retract
  .refine(amountOnApproved, amountMessage)
  .refine(noteOnRejected, noteMessage);
export type PoApprovalAppend = z.infer<typeof PoApprovalAppendSchema>;
type PoApprovalRow = typeof po_approval.$inferInsert;
type _PaOk = Assert<Extends<PoApprovalAppend, PoApprovalRow>>;
type _PaKeys = Assert<SameKeys<PoApprovalAppend, PoApprovalRow>>;
