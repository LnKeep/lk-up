import { z } from "zod";
import {
  DEFAULT_PART_UNIT,
  PART_BIN_MAX,
  PART_COMPATIBILITY_NOTE_MAX,
  PART_DESCRIPTION_MAX,
  PART_RESERVATION_NOTE_MAX,
  PART_UNIT_MAX,
  type part,
  type part_compatibility,
  type part_reservation,
  type part_site_limits,
  type part_storeroom_limits,
  STOREROOM_DEFAULT_CODE,
  STOREROOM_DEFAULT_NAME,
  type storeroom,
} from "../tables/parts.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  Code,
  editableCreateBase,
  Sha256HexSchema,
  ShortText,
  UlidSchema,
  updateOf,
} from "./common.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// part (contracts §35) -------------------------------------------------------------------------

/** A quantity or a cost: finite and never negative (stock itself may go negative, a part's fields not). */
const NonNegative = z.number().finite().nonnegative();

const partFields = z
  .object({
    ...editableCreateBase,
    /** Null = an org-wide part (contracts §76.1); a create names it either way. */
    site_id: UlidSchema.nullable(),
    /** `P-0042`. Null lets the authority number it; imports may set it directly. */
    code: Code.nullable().optional(),
    name: ShortText,
    description: z.string().max(PART_DESCRIPTION_MAX).nullable().optional(),
    manufacturer: ShortText.nullable().optional(),
    manufacturer_part_no: ShortText.nullable().optional(),
    unit: z.string().trim().min(1).max(PART_UNIT_MAX).default(DEFAULT_PART_UNIT),
    unit_cost: NonNegative.nullable().optional(),
    min_qty: NonNegative.nullable().optional(),
    /** Contracts §72.1: at or above `min_qty` when both are set — the authority's `part_max_below_min`. */
    max_qty: NonNegative.nullable().optional(),
    bin: z.string().trim().min(1).max(PART_BIN_MAX).nullable().optional(),
    /** A part category (contracts §28, scope `part`). */
    category_id: UlidSchema.nullable().optional(),
    photo_blob_sha: Sha256HexSchema.nullable().optional(),
    /** The vendor (contracts §84.3): live and in scope (`vendor_out_of_scope`). */
    vendor_id: UlidSchema.nullable().optional(),
    /** Contracts §94.2: the part this duplicate was merged into (`part_merge_invalid`). */
    merged_into_id: UlidSchema.nullable().optional(),
  })
  .strict();

export const PartInsertSchema = partFields;
export const PartUpdateSchema = updateOf(partFields).strict();
export type PartInsert = z.infer<typeof PartInsertSchema>;
export type PartUpdate = z.infer<typeof PartUpdateSchema>;
type PartRow = typeof part.$inferInsert;
type _PartOk = Assert<Extends<PartInsert, PartRow>>;
type _PartKeys = Assert<SameKeys<PartInsert, Omit<PartRow, SyncColumns>>>;

// part_compatibility -----------------------------------------------------------------------------

const compatibilityFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    part_id: UlidSchema,
    asset_id: UlidSchema,
    note: z.string().trim().min(1).max(PART_COMPATIBILITY_NOTE_MAX).nullable().optional(),
    /**
     * Contracts §80.1: null = fits, a number = the BOM quantity. Any finite number passes here;
     * the authority refuses ≤ 0 and a fraction of a count unit as `bom_qty_invalid`.
     */
    qty: z.number().nullable().optional(),
  })
  .strict();

export const PartCompatibilityInsertSchema = compatibilityFields;
export const PartCompatibilityUpdateSchema = updateOf(compatibilityFields).strict();
export type PartCompatibilityInsert = z.infer<typeof PartCompatibilityInsertSchema>;
export type PartCompatibilityUpdate = z.infer<typeof PartCompatibilityUpdateSchema>;
type CompatibilityRow = typeof part_compatibility.$inferInsert;
type _CompatOk = Assert<Extends<PartCompatibilityInsert, CompatibilityRow>>;
type _CompatKeys = Assert<SameKeys<PartCompatibilityInsert, Omit<CompatibilityRow, SyncColumns>>>;

// part_site_limits (contracts §94.1) ------------------------------------------------------------

const siteLimitsFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    part_id: UlidSchema,
    /** Null = no minimum at this site. */
    min_qty: NonNegative.nullable().optional(),
    /** Null = no maximum at this site; never below the minimum (`part_max_below_min`). */
    max_qty: NonNegative.nullable().optional(),
  })
  .strict();

export const PartSiteLimitsInsertSchema = siteLimitsFields;
export const PartSiteLimitsUpdateSchema = updateOf(siteLimitsFields).strict();
export type PartSiteLimitsInsert = z.infer<typeof PartSiteLimitsInsertSchema>;
export type PartSiteLimitsUpdate = z.infer<typeof PartSiteLimitsUpdateSchema>;
type SiteLimitsRow = typeof part_site_limits.$inferInsert;
type _SiteLimitsOk = Assert<Extends<PartSiteLimitsInsert, SiteLimitsRow>>;
type _SiteLimitsKeys = Assert<SameKeys<PartSiteLimitsInsert, Omit<SiteLimitsRow, SyncColumns>>>;

// storeroom --------------------------------------------------------------------------------------

const storeroomFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    name: ShortText.default(STOREROOM_DEFAULT_NAME),
    code: Code.default(STOREROOM_DEFAULT_CODE),
    /** Contracts §100.1: a location of the storeroom's site; null = not said. */
    location_id: UlidSchema.nullable().optional(),
  })
  .strict();

export const StoreroomInsertSchema = storeroomFields;
export const StoreroomUpdateSchema = updateOf(storeroomFields).strict();
export type StoreroomInsert = z.infer<typeof StoreroomInsertSchema>;
export type StoreroomUpdate = z.infer<typeof StoreroomUpdateSchema>;
type StoreroomRow = typeof storeroom.$inferInsert;
type _StoreroomOk = Assert<Extends<StoreroomInsert, StoreroomRow>>;
type _StoreroomKeys = Assert<SameKeys<StoreroomInsert, Omit<StoreroomRow, SyncColumns>>>;

// part_storeroom_limits (contracts §100.5) ------------------------------------------------------

const storeroomLimitsFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    part_id: UlidSchema,
    storeroom_id: UlidSchema,
    /** Null = no minimum in this storeroom. */
    min_qty: NonNegative.nullable().optional(),
    /** Null = no maximum in this storeroom; never below the minimum (`part_max_below_min`). */
    max_qty: NonNegative.nullable().optional(),
  })
  .strict();

export const PartStoreroomLimitsInsertSchema = storeroomLimitsFields;
export const PartStoreroomLimitsUpdateSchema = updateOf(storeroomLimitsFields).strict();
export type PartStoreroomLimitsInsert = z.infer<typeof PartStoreroomLimitsInsertSchema>;
export type PartStoreroomLimitsUpdate = z.infer<typeof PartStoreroomLimitsUpdateSchema>;
type RoomLimitsRow = typeof part_storeroom_limits.$inferInsert;
type _RoomLimitsOk = Assert<Extends<PartStoreroomLimitsInsert, RoomLimitsRow>>;
type _RoomLimitsKeys = Assert<
  SameKeys<PartStoreroomLimitsInsert, Omit<RoomLimitsRow, SyncColumns>>
>;

// part_reservation (contracts §105) -------------------------------------------------------------

const reservationFields = z
  .object({
    ...editableCreateBase,
    /** The work order's site. */
    site_id: UlidSchema,
    work_order_id: UlidSchema,
    part_id: UlidSchema,
    storeroom_id: UlidSchema,
    /**
     * The total the work order needs from the storeroom (contracts §105.1). Any finite number passes
     * here; the authority refuses ≤ 0 and a fraction of a count unit as `reservation_qty_invalid`.
     */
    qty: z.number().finite(),
    note: z.string().trim().min(1).max(PART_RESERVATION_NOTE_MAX).nullable().optional(),
  })
  .strict();

export const PartReservationInsertSchema = reservationFields;
export const PartReservationUpdateSchema = updateOf(reservationFields).strict();
export type PartReservationInsert = z.infer<typeof PartReservationInsertSchema>;
export type PartReservationUpdate = z.infer<typeof PartReservationUpdateSchema>;
type ReservationRow = typeof part_reservation.$inferInsert;
type _ReservationOk = Assert<Extends<PartReservationInsert, ReservationRow>>;
type _ReservationKeys = Assert<SameKeys<PartReservationInsert, Omit<ReservationRow, SyncColumns>>>;
