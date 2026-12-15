/**
 * Reservations of parts for a work order (contracts §105), pure, for the web (the work order's
 * Reserved block, the part page, Reorder), the authority's tests and the export. A reservation row
 * says how much of a part a work order needs from one storeroom **in total**; what it still holds is
 * a projection over the rows, the work order's movements and its status — never stored, so closing,
 * cancelling, reopening and a late offline issue change it by the same function everywhere and the
 * release needs no write (§105.1):
 *
 *   held(w, p, r) = open(w) ? max(0, Σ qty of the live rows of (w, p, r) − max(0, issued(w, p, r))) : 0
 *   issued(w, p, r) = −Σ delta of the live consumption / return movements naming w, p and r
 *   available(p, r) = on-hand(p, r) − Σ_w held(w, p, r)
 */

import { isLiveMovement, type StockByPart, type StockMovement, stockIn } from "./stock.ts";

/** What the projection needs of a reservation row. */
export interface ReservationRef {
  id: string;
  work_order_id: string;
  part_id: string;
  storeroom_id: string;
  qty: number;
  /** A released (soft-deleted) row counts for nothing. */
  deleted?: boolean;
}

/** What the projection needs of a movement: a stock row with its reason and work order. */
export interface ReservationMovement extends StockMovement {
  reason: string;
  work_order_id?: string | null;
}

/** The statuses whose reservations still hold (contracts §105.1): not done, not closed. */
export const RESERVATION_HOLDING_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "in_progress",
  "on_hold",
]);

/**
 * Whether a work order's reservations hold: it is live (not soft-deleted) and open, in progress or
 * on hold. A work order this device does not hold (`undefined`) holds nothing.
 */
export function reservationHolds(
  wo: { status: string | null; deleted?: boolean } | undefined,
): boolean {
  return wo !== undefined && !wo.deleted && RESERVATION_HOLDING_STATUSES.has(wo.status ?? "");
}

/** One line of a work order's reservations: a part in a storeroom (contracts §105.8). */
export interface ReservationLine {
  work_order_id: string;
  part_id: string;
  storeroom_id: string;
  /** The live rows of the line, oldest id first (Change… keeps the first). */
  rows: string[];
  /** Σ qty of the live rows: the total the work order needs from the storeroom. */
  reserved: number;
  /** −Σ delta of the work order's live consumption / return movements of the part there. */
  issued: number;
  /** What the line still holds: 0 once the work order is done, closed or removed. */
  held: number;
  /** Whether the work order still holds anything at all (open, in progress or on hold). */
  holding: boolean;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

const key = (w: string, p: string, r: string) => `${w}|${p}|${r}`;

/**
 * Every reservation line (a work order, a part, a storeroom with at least one live row), with what
 * it reserved, issued and still holds. `statusOf` answers a work order's status and removal (or
 * undefined when the device does not hold it).
 */
export function reservationLines(
  reservations: Iterable<ReservationRef>,
  movements: Iterable<ReservationMovement>,
  statusOf: (workOrderId: string) => { status: string | null; deleted?: boolean } | undefined,
): ReservationLine[] {
  const lines = new Map<string, ReservationLine>();
  for (const r of reservations) {
    if (r.deleted || !Number.isFinite(r.qty)) continue;
    const k = key(r.work_order_id, r.part_id, r.storeroom_id);
    let line = lines.get(k);
    if (!line) {
      line = {
        work_order_id: r.work_order_id,
        part_id: r.part_id,
        storeroom_id: r.storeroom_id,
        rows: [],
        reserved: 0,
        issued: 0,
        held: 0,
        holding: false,
      };
      lines.set(k, line);
    }
    line.rows.push(r.id);
    line.reserved += r.qty;
  }
  if (lines.size === 0) return [];
  for (const m of movements) {
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    if (!m.work_order_id || !isLiveMovement(m) || !Number.isFinite(m.delta)) continue;
    const line = lines.get(key(m.work_order_id, m.part_id, m.storeroom_id));
    if (line) line.issued -= m.delta;
  }
  const out: ReservationLine[] = [];
  for (const line of lines.values()) {
    line.rows.sort();
    line.reserved = tidy(line.reserved);
    line.issued = tidy(line.issued);
    line.holding = reservationHolds(statusOf(line.work_order_id));
    // A return beyond what was issued gives nothing back beyond the reserved total.
    line.held = line.holding ? Math.max(0, tidy(line.reserved - Math.max(0, line.issued))) : 0;
    out.push(line);
  }
  return out;
}

/** `part_id` → `storeroom_id` → what the open work orders hold there (zeros left out). */
export type HeldByPart = Map<string, Map<string, number>>;

/** What the lines hold, per part and storeroom. */
export function heldByPart(lines: Iterable<ReservationLine>): HeldByPart {
  const out: HeldByPart = new Map();
  for (const l of lines) {
    if (l.held <= 0) continue;
    let rooms = out.get(l.part_id);
    if (!rooms) {
      rooms = new Map();
      out.set(l.part_id, rooms);
    }
    rooms.set(l.storeroom_id, tidy((rooms.get(l.storeroom_id) ?? 0) + l.held));
  }
  return out;
}

/** What is held of a part in one storeroom; 0 when nothing. */
export function heldIn(held: HeldByPart, partId: string, storeroomId: string): number {
  return held.get(partId)?.get(storeroomId) ?? 0;
}

/** What is held of a part over the given storerooms (a site's), or over every storeroom (null). */
export function heldInRooms(
  held: HeldByPart,
  partId: string,
  storeroomIds: Iterable<string> | null,
): number {
  const rooms = held.get(partId);
  if (!rooms) return 0;
  let sum = 0;
  if (storeroomIds === null) for (const q of rooms.values()) sum += q;
  else for (const id of storeroomIds) sum += rooms.get(id) ?? 0;
  return tidy(sum);
}

/**
 * Available in one storeroom (contracts §105.2): on-hand − what the open work orders hold there.
 * May be negative (more reserved than on the shelf).
 */
export function availableIn(
  stock: StockByPart,
  held: HeldByPart,
  partId: string,
  storeroomId: string,
): number {
  return tidy(stockIn(stock, partId, storeroomId) - heldIn(held, partId, storeroomId));
}

/**
 * The shortage of a held line (the §103 ETA hook, §105.8): how much of what it holds the storeroom
 * cannot cover when every open work order's hold there is counted — max(0, held − max(0, on-hand
 * minus the others' holds)). 0 when the shelf covers it.
 */
export function shortBy(line: ReservationLine, stock: StockByPart, held: HeldByPart): number {
  if (line.held <= 0) return 0;
  const others = heldIn(held, line.part_id, line.storeroom_id) - line.held;
  const left = Math.max(0, stockIn(stock, line.part_id, line.storeroom_id) - others);
  return Math.max(0, tidy(line.held - left));
}
