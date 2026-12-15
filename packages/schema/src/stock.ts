/**
 * Stock (contracts §35, decision 1 of part VII): never stored, always Σ delta of the live
 * `inventory_movement` rows of a part in a storeroom. One pure module for the web (the list, the
 * part page, the lamps), the server's rules (§36) and the export, so every screen and every rule
 * agrees. Negative stock is allowed and highlighted (plan 3.3 item 17). A retract row is a copy of
 * the row it corrects with `retracts` set, and the corrected row carries `retracted_by`: neither
 * counts, so a correction cancels exactly once.
 */

import { lineCost } from "./money.ts";

/** What the stock needs of a movement row; the other columns are free to differ. */
export interface StockMovement {
  part_id: string;
  storeroom_id: string;
  delta: number;
  /** Set on a retract row (the correction itself). */
  retracts?: string | null;
  /** Set on a row a retract cancelled (`AppendRow.retracted_by` in @lkup/sync). */
  retracted_by?: string | null;
}

/** What `belowMinimum` needs of a part. */
export interface StockPart {
  id: string;
  /** Null = no minimum: the part never lists as below it. */
  min_qty: number | null;
}

/** `part_id` → `storeroom_id` → quantity (Σ delta of the live rows). */
export type StockByPart = Map<string, Map<string, number>>;

/** True for a row that counts: neither a correction nor corrected. */
export function isLiveMovement(m: StockMovement): boolean {
  return (m.retracts ?? null) === null && (m.retracted_by ?? null) === null;
}

/** Whole numbers stay whole; fractions (a length, a volume) are rounded to 6 places against drift. */
function tidy(sum: number): number {
  const rounded = Math.round(sum * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** The stock of every part in every storeroom over the live movements. */
export function stockByPart(movements: Iterable<StockMovement>): StockByPart {
  const out: StockByPart = new Map();
  for (const m of movements) {
    if (!isLiveMovement(m) || !Number.isFinite(m.delta)) continue;
    let rooms = out.get(m.part_id);
    if (!rooms) {
      rooms = new Map();
      out.set(m.part_id, rooms);
    }
    rooms.set(m.storeroom_id, (rooms.get(m.storeroom_id) ?? 0) + m.delta);
  }
  for (const rooms of out.values()) {
    for (const [room, qty] of rooms) rooms.set(room, tidy(qty));
  }
  return out;
}

/** The stock of one part across its storerooms (a site has one; the sum is its stock). */
export function partStock(partId: string, movements: Iterable<StockMovement>): number {
  let sum = 0;
  for (const m of movements) {
    if (m.part_id !== partId || !isLiveMovement(m) || !Number.isFinite(m.delta)) continue;
    sum += m.delta;
  }
  return tidy(sum);
}

/** The stock of one part from a computed `stockByPart` (every storeroom summed); 0 when none. */
export function stockOf(stock: StockByPart, partId: string): number {
  let sum = 0;
  for (const qty of stock.get(partId)?.values() ?? []) sum += qty;
  return tidy(sum);
}

/**
 * The parts with a minimum whose stock is below it (a null minimum never lists; stock at the
 * minimum is not below it). Order as given.
 */
export function belowMinimum<P extends StockPart>(parts: Iterable<P>, stock: StockByPart): P[] {
  const out: P[] = [];
  for (const p of parts) {
    if (p.min_qty === null || !Number.isFinite(p.min_qty)) continue;
    if (stockOf(stock, p.id) < p.min_qty) out.push(p);
  }
  return out;
}

/** How a stock reads against its minimum: `stop` below, `warn` at it, `ok` above or without one. */
export type StockLevel = "ok" | "warn" | "stop";

export function stockLevel(qty: number, minQty: number | null): StockLevel {
  if (minQty === null || !Number.isFinite(minQty)) return "ok";
  if (qty < minQty) return "stop";
  return qty === minQty ? "warn" : "ok";
}

// ----- contracts §100: several storerooms per site -----

/** What the storeroom rules need of a storeroom row. */
export interface StoreroomRef {
  id: string;
  site_id: string;
}

/** The stock of one part in one storeroom from a computed `stockByPart`; 0 when it never moved. */
export function stockIn(stock: StockByPart, partId: string, storeroomId: string): number {
  return stock.get(partId)?.get(storeroomId) ?? 0;
}

/** The stock of one part summed over the given storerooms (a site's: live and removed alike). */
export function stockInRooms(
  stock: StockByPart,
  partId: string,
  storeroomIds: Iterable<string>,
): number {
  const rooms = stock.get(partId);
  if (!rooms) return 0;
  let sum = 0;
  for (const id of storeroomIds) sum += rooms.get(id) ?? 0;
  return tidy(sum);
}

/**
 * The default storeroom of a site (contracts §100.1): its live storeroom with the greatest id —
 * the one phones ≤ build 22 take, since they map the site's storerooms in id order and keep the
 * last. Hand in live rows only. Undefined when the site has none.
 */
export function defaultStoreroomOf<R extends StoreroomRef>(
  rooms: Iterable<R>,
  siteId: string,
): R | undefined {
  let best: R | undefined;
  for (const r of rooms) {
    if (r.site_id !== siteId) continue;
    if (!best || r.id > best.id) best = r;
  }
  return best;
}

/**
 * A site's live storerooms for a picker: the default first, then by `name` (then id), so «the
 * first one» is always the default.
 */
export function storeroomsInOrder<R extends StoreroomRef & { name: string }>(
  rooms: Iterable<R>,
  siteId: string,
): R[] {
  const mine = [...rooms].filter((r) => r.site_id === siteId);
  const def = defaultStoreroomOf(mine, siteId);
  return mine.sort((a, b) => {
    if (a.id === def?.id) return -1;
    if (b.id === def?.id) return 1;
    const byName = a.name.localeCompare(b.name);
    return byName !== 0 ? byName : a.id < b.id ? -1 : 1;
  });
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The time part (unix ms) of a ULID. */
function ulidTimeOf(id: string): number {
  let time = 0;
  for (let i = 0; i < 10; i++) {
    const v = CROCKFORD.indexOf(id.charAt(i).toUpperCase());
    if (v < 0) throw new RangeError(`not a ULID: ${id}`);
    time = time * 32 + v;
  }
  return time;
}

/**
 * The id of a storeroom a manager adds (contracts §100.1): a ULID whose time part is one
 * millisecond before the site's default's, with random bits after it — so it sorts below the
 * default whatever the random part, and the default (the greatest id) never changes.
 */
export function storeroomIdBelow(defaultId: string, random: () => number = Math.random): string {
  let time = ulidTimeOf(defaultId) - 1;
  if (time < 0) throw new RangeError(`no id sorts below ${defaultId}`);
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD.charAt(time % 32) + head;
    time = Math.floor(time / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) {
    tail += CROCKFORD.charAt(Math.min(31, Math.max(0, Math.floor(random() * 32))));
  }
  return head + tail;
}

/** What the valuation needs of a part. */
export interface ValuedPart {
  id: string;
  unit_cost: number | null;
}

/**
 * The value of an on-hand quantity (contracts §100.7): max(on-hand, 0) × the unit cost, to the
 * cent (§67 `lineCost`); null without a unit cost (the part is «without a cost»). Negative stock
 * is worth nothing.
 */
export function stockValue(onHand: number, unitCost: number | null): number | null {
  if (unitCost === null || !Number.isFinite(unitCost)) return null;
  if (!Number.isFinite(onHand) || onHand <= 0) return 0;
  return lineCost(onHand, unitCost);
}

/** One storeroom's line of the Stock value block (contracts §100.7). */
export interface StoreroomValue {
  storeroom_id: string;
  /** Parts with on-hand above zero there. */
  parts_in_stock: number;
  /** Of those, the ones without a unit cost (they add nothing to `value`). */
  without_cost: number;
  /** Σ of the parts' values, to the cent. */
  value: number;
}

/**
 * The value of each storeroom over the given parts (contracts §100.7): every part's on-hand there
 * (> 0) × its unit cost, summed per storeroom to the cent. Storerooms without stock get a zero line
 * when they are named in `rooms`.
 */
export function valueByStoreroom(
  parts: Iterable<ValuedPart>,
  stock: StockByPart,
  rooms: Iterable<string>,
): Map<string, StoreroomValue> {
  const out = new Map<string, StoreroomValue>();
  for (const id of rooms) {
    out.set(id, { storeroom_id: id, parts_in_stock: 0, without_cost: 0, value: 0 });
  }
  for (const p of parts) {
    for (const [room, qty] of stock.get(p.id) ?? []) {
      const line = out.get(room);
      if (!line || qty <= 0) continue;
      line.parts_in_stock += 1;
      const v = stockValue(qty, p.unit_cost);
      if (v === null) line.without_cost += 1;
      else line.value = Math.round((line.value + v) * 100) / 100;
    }
  }
  return out;
}
