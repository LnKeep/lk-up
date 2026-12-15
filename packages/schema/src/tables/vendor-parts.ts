import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { editableColumns, id } from "./common.ts";
import { site, vendor } from "./core.ts";
import { part } from "./parts.ts";

/** Longest vendor's part number on an offer (contracts §101.1). */
export const VENDOR_PART_NO_MAX = 80;
/** Longest note on an offer or a vendor document (contracts §101.1, §101.6). */
export const VENDOR_PART_NOTE_MAX = 500;
/** Longest lead time in days (ten years: anything longer is a typo). */
export const LEAD_TIME_DAYS_MAX = 3650;
/** Longest vendor document title (contracts §101.6). */
export const VENDOR_DOCUMENT_TITLE_MAX = 120;

/** What a vendor document is (contracts §101.6); `insurance` = a certificate of insurance (COI). */
export const VENDOR_DOCUMENT_KINDS = [
  "insurance",
  "license",
  "certificate",
  "tax_form",
  "contract",
  "other",
] as const;
export type VendorDocumentKind = (typeof VENDOR_DOCUMENT_KINDS)[number];

/**
 * A part's offer from one vendor (plan 6.1 П3; contracts §101.1, migration `0046_vendor_parts`):
 * the vendor's part number, the unit price (four places, §67.1), the lead time in days, the
 * minimum order quantity and whether it is the **preferred** offer. `site_id` is the offer's
 * scope (§68.3): a site's part — its site; an org-wide part (§76) — the whole organization (null)
 * or one site. The vendor is live and org-wide or of that site (`vendor_part_out_of_scope`); one
 * live offer per part, vendor and scope (`vendor_part_duplicate`); at most one live preferred
 * offer per part and scope (`vendor_part_preferred_taken`). Read like a vendor (§84.1), written
 * by a manager at the scope's site (an org-wide one by any manager). Never writes the part.
 */
export const vendor_part = sqliteTable(
  "vendor_part",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    vendor_id: text("vendor_id")
      .notNull()
      .references(() => vendor.id),
    vendor_part_no: text("vendor_part_no"),
    unit_price: real("unit_price"),
    lead_time_days: integer("lead_time_days"),
    min_order_qty: real("min_order_qty"),
    preferred: integer("preferred", { mode: "boolean" }).notNull().default(false),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [
    index("vendor_part_part_idx").on(t.part_id),
    index("vendor_part_vendor_idx").on(t.vendor_id),
    index("vendor_part_site_idx").on(t.site_id),
  ],
);

/**
 * A vendor's document with an expiry (contracts §101.6): a certificate of insurance, a licence, a
 * tax form… valid through `valid_until` (a calendar date `YYYY-MM-DD`, inclusive; null = does not
 * expire). The file is `attachment_link { entity: "vendor_document" }` (as §87's scans).
 * `site_id` is the vendor's scope and kept equal to it (`vendor_document_out_of_scope`). A renewal
 * is a new row: the latest live one of a vendor and kind decides. The server reminds the managers
 * 30 days before (`vendor_document_expiring`, §101.7).
 */
export const vendor_document = sqliteTable(
  "vendor_document",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    vendor_id: text("vendor_id")
      .notNull()
      .references(() => vendor.id),
    kind: text("kind", { enum: VENDOR_DOCUMENT_KINDS }).notNull().default("other"),
    title: text("title").notNull(),
    valid_until: text("valid_until"),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [
    index("vendor_document_vendor_idx").on(t.vendor_id),
    index("vendor_document_site_idx").on(t.site_id),
  ],
);
