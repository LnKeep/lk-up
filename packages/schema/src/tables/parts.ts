import {
  type AnySQLiteColumn,
  index,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { category } from "./categories.ts";
import { editableColumns, id } from "./common.ts";
import { asset, location, site, vendor } from "./core.ts";
import { work_order } from "./work.ts";

/** The unit a part is counted in when the catalog says nothing else (contracts §35). */
export const DEFAULT_PART_UNIT = "pc";
/** Longest `part.bin` (the shelf or bin printed on the label). */
export const PART_BIN_MAX = 40;
/** Longest `part.unit` (`pc`, `m`, `L`, `kg`, a plain word). */
export const PART_UNIT_MAX = 16;
/** Longest `part.description`. */
export const PART_DESCRIPTION_MAX = 5_000;
/** Longest `part_compatibility.note`. */
export const PART_COMPATIBILITY_NOTE_MAX = 500;
/** What the server names the one storeroom of a site (contracts §35, decision 3). */
export const STOREROOM_DEFAULT_NAME = "Storeroom";
export const STOREROOM_DEFAULT_CODE = "MAIN";

/**
 * A spare part of a site's catalog (plan 4.2, 4.4; contracts §35). `code` is `P-0042` from the
 * authority when the create payload has none (`COUNTERS.part`), or imported as-is; unique per
 * site among live rows (`part_site_code_uq`, refused as `duplicate_code`). Stock is never stored
 * here: it is Σ delta of the live `inventory_movement` rows (`stock.ts`). `unit_cost` is in the
 * org's currency; `min_qty` null = no minimum; `max_qty` null = no maximum (§72.1, never below
 * `min_qty`: `part_max_below_min`); `bin` is the shelf in the site's storeroom.
 */
export const part = sqliteTable(
  "part",
  {
    id: id(),
    /**
     * Null = an org-wide part (contracts §76.1): one record for every site, its stock per site
     * through the movements of each site's storeroom.
     */
    site_id: text("site_id").references(() => site.id),
    /** `P-0042`; null until the authority numbers it, or imported as-is. */
    code: text("code"),
    name: text("name").notNull(),
    description: text("description"),
    manufacturer: text("manufacturer"),
    manufacturer_part_no: text("manufacturer_part_no"),
    unit: text("unit").notNull().default(DEFAULT_PART_UNIT),
    unit_cost: real("unit_cost"),
    min_qty: real("min_qty"),
    /** The stock to order up to (contracts §72.1); null = none. At or above `min_qty` when both are set. */
    max_qty: real("max_qty"),
    bin: text("bin"),
    /** A part category (contracts §28, scope `part`), org-wide. */
    category_id: text("category_id").references(() => category.id),
    photo_blob_sha: text("photo_blob_sha"),
    /**
     * The vendor (contracts §84.3): a live vendor of the part's site or an org-wide one; an
     * org-wide part names only an org-wide vendor.
     */
    vendor_id: text("vendor_id").references(() => vendor.id),
    /**
     * Contracts §94.2: the part this one was merged into — set on a duplicate before its stock,
     * compatibility rows, components and site limits move to the kept part by new ops, then the
     * duplicate is soft-deleted. Its movements stay its own (history is never rewritten); the
     * stock moved by a pair of adjustments per storeroom. A merged part's code no longer blocks
     * a code across scopes (`part_code_taken`).
     */
    merged_into_id: text("merged_into_id").references((): AnySQLiteColumn => part.id),
    ...editableColumns(),
  },
  (t) => [
    index("part_site_idx").on(t.site_id),
    index("part_vendor_idx").on(t.vendor_id),
    index("part_category_idx").on(t.category_id),
    uniqueIndex("part_site_code_uq").on(t.site_id, t.code),
  ],
);

/**
 * "This part fits that machine" (contracts §35): one live row per `(part_id, asset_id)`
 * (`duplicate_compatibility`; `bom_duplicate` when the new row carries a quantity), the asset on
 * the part's site (`compatibility_site_mismatch`). Removing a compatibility is the soft delete; a
 * soft-deleted pair may be added again as a new row. `qty` (contracts §80.1): null = the part
 * fits; a positive number = the machine's bill of materials holds that many (the part's unit,
 * whole for a count unit — `bom_qty_invalid` otherwise).
 */
export const part_compatibility = sqliteTable(
  "part_compatibility",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    asset_id: text("asset_id")
      .notNull()
      .references(() => asset.id),
    note: text("note"),
    qty: real("qty"),
    ...editableColumns(),
  },
  (t) => [
    index("part_compatibility_part_idx").on(t.part_id),
    index("part_compatibility_asset_idx").on(t.asset_id),
    index("part_compatibility_site_idx").on(t.site_id),
  ],
);

/**
 * The minimum and the maximum of an org-wide part at one site (contracts §94.1): a live row
 * overrides the part's own `min_qty` / `max_qty` there — Reorder, Below minimum, Over max, the
 * `stock_low` notice and the digest read it. One live row per `(part_id, site_id)`
 * (`part_site_limits_duplicate`), only for an org-wide part (`part_site_limits_not_shared`), the
 * maximum never below the minimum (`part_max_below_min`). Null = no minimum (or maximum) at that
 * site. Read and written like the part's compatibility rows: by the role at the row's site.
 */
export const part_site_limits = sqliteTable(
  "part_site_limits",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    min_qty: real("min_qty"),
    max_qty: real("max_qty"),
    ...editableColumns(),
  },
  (t) => [
    index("part_site_limits_part_idx").on(t.part_id),
    index("part_site_limits_site_idx").on(t.site_id),
  ],
);

/** Longest `storeroom.name`. */
export const STOREROOM_NAME_MAX = 200;

/**
 * A storeroom of a site (contracts §35, §100). The server creates a site's first one itself as an
 * instance-signed op with an id derived from the site id; managers may add more (§100.1). **The
 * default storeroom of a site is its live storeroom with the greatest id** — the one phones ≤ build
 * 22 take — and every storeroom a manager adds carries an id below it (`storeroomIdBelow`), so the
 * default never changes (`storeroom_above_default`). Code unique among the site's live storerooms
 * (`storeroom_code_taken`), an optional location of the same site (`storeroom_location_site`), the
 * site fixed (`storeroom_site_fixed`); the default and a storeroom with stock are never deleted
 * (`storeroom_default`, `storeroom_not_empty`).
 */
export const storeroom = sqliteTable(
  "storeroom",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    name: text("name").notNull().default(STOREROOM_DEFAULT_NAME),
    code: text("code").notNull().default(STOREROOM_DEFAULT_CODE),
    /** Contracts §100.1: where the storeroom is (a location of its site); null = not said. */
    location_id: text("location_id").references(() => location.id),
    ...editableColumns(),
  },
  (t) => [index("storeroom_site_idx").on(t.site_id)],
);

/**
 * The minimum and the maximum of a part in one storeroom (contracts §100.5): the storeroom's own
 * levels — its lamp, Reorder and the parts list filtered to it read them; no row = no limits there.
 * The site's limits (the part's own or a `part_site_limits` row) keep holding the site's total. One
 * live row per `(part_id, storeroom_id)` (`part_storeroom_limits_duplicate`), the storeroom of the
 * row's site and the part of that site or org-wide (`part_storeroom_limits_site`), the maximum
 * never below the minimum (`part_max_below_min`). Read and written by the role at the row's site.
 */
export const part_storeroom_limits = sqliteTable(
  "part_storeroom_limits",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    storeroom_id: text("storeroom_id")
      .notNull()
      .references(() => storeroom.id),
    min_qty: real("min_qty"),
    max_qty: real("max_qty"),
    ...editableColumns(),
  },
  (t) => [
    index("part_storeroom_limits_part_idx").on(t.part_id),
    index("part_storeroom_limits_room_idx").on(t.storeroom_id),
    index("part_storeroom_limits_site_idx").on(t.site_id),
  ],
);

/** Longest `part_reservation.note`. */
export const PART_RESERVATION_NOTE_MAX = 500;

/**
 * A work order's reservation of a part in one storeroom (contracts §105.1): how much of the part
 * the work order needs from that storeroom **in total**. What it still holds is never stored — it is
 * `max(0, Σ qty of the live rows of (work order, part, storeroom) − what the work order issued of
 * the part from that storeroom)` while the work order is open, in progress or on hold, and nothing
 * once it is done, closed or removed (`reservations.ts`), so closing or cancelling releases it
 * without a write. `site_id` is the work order's; the storeroom of that site and the part of that
 * site or org-wide (`reservation_scope`); the four keys never change (`reservation_fixed`); `qty`
 * positive, whole for a count unit (`reservation_qty_invalid`). Read by viewers and technicians and
 * up at the row's site, written by technicians and up there.
 */
export const part_reservation = sqliteTable(
  "part_reservation",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    part_id: text("part_id")
      .notNull()
      .references(() => part.id),
    storeroom_id: text("storeroom_id")
      .notNull()
      .references(() => storeroom.id),
    qty: real("qty").notNull(),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [
    index("part_reservation_wo_idx").on(t.work_order_id),
    index("part_reservation_part_idx").on(t.part_id, t.storeroom_id),
    index("part_reservation_site_idx").on(t.site_id),
  ],
);
