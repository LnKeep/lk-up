import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { gl_code } from "./budgets.ts";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { site, vendor } from "./core.ts";
import { part, storeroom } from "./parts.ts";

/**
 * Where a purchase order is (contracts §103.3): `draft → submitted → approved → sent →
 * partly_received → received`, and `cancelled`. The edges are `PO_TRANSITIONS` (`purchasing.ts`).
 */
export const PO_STATUSES = [
  "draft",
  "submitted",
  "approved",
  "sent",
  "partly_received",
  "received",
  "cancelled",
] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

/** What a `po_approval` row says (contracts §103.4): someone asks, a manager or an admin decides. */
export const PO_APPROVAL_DECISIONS = ["requested", "approved", "rejected"] as const;

/** Longest note of a purchase order (contracts §103.1). */
export const PO_NOTE_MAX = 1_000;
/** Longest invoice number and vendor's part number on a line (contracts §103.1, §103.7). */
export const PO_INVOICE_NO_MAX = 80;
export const PO_LINE_VENDOR_NO_MAX = 80;
/** Longest note of a line or of an approval (contracts §103.1, §103.4). */
export const PO_LINE_NOTE_MAX = 500;
export const PO_APPROVAL_NOTE_MAX = 500;

/**
 * A purchase order of one site to one vendor (plan 6.1 П3; contracts §103.1, migration
 * `0049_purchase_orders`). `number` is `PO-12` from the authority (`PO_NUMBERING`, counter
 * `po_number`); `status` moves by `PO_TRANSITIONS`; the vendor and the lines change only while it
 * is a draft (`po_not_draft`); `auto` = drafted by the server's rule (§103.8) and written by
 * nobody else; the invoice is the three `invoice_*` columns plus its files
 * (`attachment_link { entity: "purchase_order" }`). Read like inventory (viewers, technicians and
 * up at its site); written by technicians (drafts) and managers (everything) at its site.
 */
export const purchase_order = sqliteTable(
  "purchase_order",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    vendor_id: text("vendor_id")
      .notNull()
      .references(() => vendor.id),
    /** `PO-12`; null until the authority numbers it. */
    number: text("number"),
    status: text("status", { enum: PO_STATUSES }).notNull().default("draft"),
    /** The delivery date the vendor gave, `YYYY-MM-DD`; null = not said. */
    expected_on: text("expected_on"),
    note: text("note"),
    /** When it went to the vendor (unix ms), written with the move to `sent`. */
    sent_at: integer("sent_at"),
    /** «Drafted by the server» (contracts §103.8): only the server's rule writes it. */
    auto: integer("auto", { mode: "boolean" }).notNull().default(false),
    invoice_no: text("invoice_no"),
    /** Money to the cent (§67), in the site's currency. */
    invoice_amount: real("invoice_amount"),
    /** `YYYY-MM-DD`. */
    invoice_date: text("invoice_date"),
    ...editableColumns(),
  },
  (t) => [
    uniqueIndex("purchase_order_number_uq").on(t.number),
    index("purchase_order_site_idx").on(t.site_id, t.status),
    index("purchase_order_vendor_idx").on(t.vendor_id),
  ],
);

/**
 * One line of a purchase order (contracts §103.1): a part, the storeroom to receive it into, the
 * quantity in the part's unit and the unit price (four places, §67.1; null = not known).
 * `site_id` is the order's, denormalised for the read predicate (`po_line_site`). One live line per
 * order, part and storeroom (`po_line_duplicate`). What was received is Σ of the live receipts
 * naming it (`inventory_movement.po_line_id`), never stored here.
 */
export const purchase_order_line = sqliteTable(
  "purchase_order_line",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    purchase_order_id: text("purchase_order_id")
      .notNull()
      .references(() => purchase_order.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    storeroom_id: text("storeroom_id")
      .notNull()
      .references(() => storeroom.id),
    qty: real("qty").notNull(),
    unit_price: real("unit_price"),
    vendor_part_no: text("vendor_part_no"),
    note: text("note"),
    /**
     * An override of the GL code the line is booked to (contracts §122.2); null = the part's
     * category's. An org-wide code or one of the line's site; written in a draft only.
     */
    gl_code_id: text("gl_code_id").references(() => gl_code.id),
    ...editableColumns(),
  },
  (t) => [
    index("purchase_order_line_po_idx").on(t.purchase_order_id),
    index("purchase_order_line_part_idx").on(t.part_id),
    index("purchase_order_line_site_idx").on(t.site_id),
  ],
);

/**
 * An approval of a purchase order (contracts §103.4), append-only like §78's: `requested` by
 * whoever may submit it, `approved` / `rejected` by a manager or an admin at its site. `amount` is
 * the total the manager saw (required on `approved`), `note` a sentence (required on `rejected`).
 * `site_id` is the order's, denormalised; read with the order.
 */
export const po_approval = sqliteTable(
  "po_approval",
  {
    id: id(),
    purchase_order_id: text("purchase_order_id")
      .notNull()
      .references(() => purchase_order.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    decision: text("decision", { enum: PO_APPROVAL_DECISIONS }).notNull(),
    amount: real("amount"),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("po_approval_po_idx").on(t.purchase_order_id, t.at),
    index("po_approval_site_idx").on(t.site_id),
  ],
);
