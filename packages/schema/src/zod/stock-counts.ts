import { z } from "zod";
import { PART_BIN_MAX } from "../tables/parts.ts";
import {
  STOCK_COUNT_NOTE_MAX,
  type stock_count,
  type stock_count_line,
} from "../tables/stock-counts.ts";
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

/** A note on a count session or a count line: trimmed, 1–200 characters. */
export const StockCountNoteSchema = z.string().trim().min(1).max(STOCK_COUNT_NOTE_MAX);

/** The bins a session covers: those starting with this text (trimmed, 1–40). */
export const StockCountBinPrefixSchema = z.string().trim().min(1).max(PART_BIN_MAX);

// stock_count (contracts §104.1) ---------------------------------------------------------------

const stockCountFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    storeroom_id: UlidSchema,
    category_id: UlidSchema.nullable().optional(),
    bin_prefix: StockCountBinPrefixSchema.nullable().optional(),
    blind: z.boolean().default(false),
    note: StockCountNoteSchema.nullable().optional(),
    /** A session starts open; only an update closes or cancels it. */
    status: z.literal("open").default("open"),
    started_by: UlidSchema,
    closed_at: UnixMsSchema.nullable().optional(),
    closed_by: UlidSchema.nullable().optional(),
  })
  .strict();

export const StockCountInsertSchema = stockCountFields.refine(
  (v) => v.closed_at == null && v.closed_by == null,
  { message: "an open count is not closed", path: ["closed_at"] },
);
/**
 * A session keeps its site, storeroom and starter; an update never writes `open` (contracts
 * §104.1: closed and cancelled are final — `stock_count_final` on the authority).
 */
export const StockCountUpdateSchema = updateOf(stockCountFields)
  .omit({ site_id: true, storeroom_id: true, started_by: true, status: true })
  .extend({ status: z.enum(["closed", "cancelled"]).optional() })
  .strict();
export type StockCountInsert = z.infer<typeof StockCountInsertSchema>;
export type StockCountUpdate = z.infer<typeof StockCountUpdateSchema>;
type StockCountRow = typeof stock_count.$inferInsert;
type _StockCountOk = Assert<Extends<StockCountInsert, StockCountRow>>;
type _StockCountKeys = Assert<SameKeys<StockCountInsert, Omit<StockCountRow, SyncColumns>>>;

// stock_count_line (contracts §104.2) ----------------------------------------------------------

const stockCountLineFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  count_id: UlidSchema,
  part_id: UlidSchema,
  /** What was counted, in the part's unit; zero is a count. */
  qty: z.number().finite().nonnegative(),
  note: StockCountNoteSchema.nullable().optional(),
});
const stockCountLinePair = appendPair(stockCountLineFields);
export const StockCountLineAppendSchema = stockCountLinePair.append;
export const StockCountLineRetractSchema = stockCountLinePair.retract;
export type StockCountLineAppend = z.infer<typeof StockCountLineAppendSchema>;
type StockCountLineRow = typeof stock_count_line.$inferInsert;
type _StockCountLineOk = Assert<Extends<StockCountLineAppend, StockCountLineRow>>;
type _StockCountLineKeys = Assert<SameKeys<StockCountLineAppend, StockCountLineRow>>;
