// Several storerooms per site (contracts §100), what the screens share: the writes (a storeroom a
// manager adds — its id below the site's default, `storeroomIdBelow` —, a part's limits in a
// storeroom, the two halves of a transfer), the lone out half of a transfer whose in half was
// refused, and the value of each storeroom (§100.7).

import {
  type Actor,
  canWrite,
  moneyText,
  type StockByPart,
  type StoreroomValue,
  stockValue,
  storeroomIdBelow,
  ulid,
  type ValuedPart,
  valueByStoreroom,
} from "@lkup/schema";
import type { ReportTable } from "@lkup/schema/report-data";
import type { LocalWrite } from "@lkup/sync";
import {
  isLiveMovementRow,
  type MovementRow,
  movementWrite,
  type PartData,
  type PartRow,
  type StoreroomRow,
} from "./parts.tsx";

/** A storeroom's label: its name, with its code when the name does not say it. */
export function roomLabel(room: Pick<StoreroomRow, "name" | "code">): string {
  return room.code && room.code !== room.name ? `${room.name} (${room.code})` : room.name;
}

/** Whether the person may add, edit or remove storerooms at this site (a manager there). */
export function mayKeepStorerooms(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "storeroom", "create", { site_id: siteId }).ok;
}

/** Whether the person may set a part's limits in a storeroom of this site (a manager there). */
export function mayLimitRoom(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "part_storeroom_limits", "create", { site_id: siteId }).ok;
}

/** Whether the person may write a transfer half at this site (a manager there, §100.4). */
export function mayTransferAt(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "inventory_movement", "append", { site_id: siteId, reason: "transfer" })
    .ok;
}

export interface NewStoreroom {
  site_id: string;
  name: string;
  code: string;
  location_id: string | null;
}

/**
 * A storeroom a manager adds (contracts §100.1): its id sorts below the site's default, so the
 * default never changes and old phones keep taking it.
 */
export function storeroomCreateWrite(defaultId: string, input: NewStoreroom): LocalWrite {
  return {
    entity: "storeroom",
    entity_id: storeroomIdBelow(defaultId),
    kind: "create",
    payload: {
      site_id: input.site_id,
      name: input.name.trim(),
      code: input.code.trim(),
      location_id: input.location_id,
    },
  };
}

/** A code as the storeroom rule compares it: trimmed, in any case. */
export function roomCodeKey(code: string): string {
  return code.trim().toUpperCase();
}

/** Whether another live storeroom of the site holds the code (`storeroom_code_taken`). */
export function roomCodeTaken(
  rooms: readonly StoreroomRow[],
  siteId: string,
  code: string,
  except?: string,
): boolean {
  const key = roomCodeKey(code);
  return rooms.some(
    (r) => !r.deleted && r.site_id === siteId && r.id !== except && roomCodeKey(r.code) === key,
  );
}

export interface TransferInput {
  part: Pick<PartRow, "id" | "unit_cost">;
  from: { site_id: string; storeroom_id: string };
  to: { site_id: string; storeroom_id: string };
  qty: number;
  note?: string | null;
}

/**
 * The two halves of a transfer (contracts §100.4), to be written by one `writeMany`: the out half
 * (−qty at the source) first, then the in half (+qty at the destination), both naming one new
 * `transfer_id`, `unit_cost_at` the part's cost now.
 */
export function transferWrites(input: TransferInput): LocalWrite[] {
  const transferId = ulid();
  const base = {
    part_id: input.part.id,
    reason: "transfer" as const,
    transfer_id: transferId,
    unit_cost_at: input.part.unit_cost,
    note: input.note ?? null,
  };
  return [
    movementWrite({
      ...base,
      site_id: input.from.site_id,
      storeroom_id: input.from.storeroom_id,
      delta: -input.qty,
    }),
    movementWrite({
      ...base,
      site_id: input.to.site_id,
      storeroom_id: input.to.storeroom_id,
      delta: input.qty,
    }),
  ];
}

/**
 * The out halves of a part's transfers with no live in half on this device (contracts §100.4: a
 * role lost between the two writes) — «Transfer not received», with Undo.
 */
export function loneTransfers(movements: readonly MovementRow[], partId: string): MovementRow[] {
  const ins = new Set<string>();
  for (const m of movements) {
    if (m.part_id !== partId || m.reason !== "transfer" || !isLiveMovementRow(m)) continue;
    if (m.delta > 0 && m.transfer_id) ins.add(m.transfer_id);
  }
  return movements.filter(
    (m) =>
      m.part_id === partId &&
      m.reason === "transfer" &&
      isLiveMovementRow(m) &&
      m.delta < 0 &&
      m.transfer_id != null &&
      !ins.has(m.transfer_id),
  );
}

/** The retract of a movement row (Undo of a lone out half): a copy with `retracts` set. */
export function retractWrite(m: MovementRow): LocalWrite {
  const payload: Record<string, unknown> = {
    site_id: m.site_id,
    part_id: m.part_id,
    storeroom_id: m.storeroom_id,
    delta: m.delta,
    reason: m.reason,
    retracts: m.id,
  };
  if (m.note) payload.note = m.note;
  if (m.unit_cost_at !== null) payload.unit_cost_at = m.unit_cost_at;
  if (m.work_order_id) payload.work_order_id = m.work_order_id;
  if (m.transfer_id) payload.transfer_id = m.transfer_id;
  return { entity: "inventory_movement", kind: "retract", payload };
}

/** A part's limits in a storeroom: a new row, an update of its row, or (both null) its removal. */
export function roomLimitsWrite(
  data: Pick<PartData, "roomLimitsOf">,
  part: Pick<PartRow, "id">,
  room: Pick<StoreroomRow, "id" | "site_id">,
  limits: { min_qty: number | null; max_qty: number | null } | null,
): LocalWrite | null {
  const row = data.roomLimitsOf(part.id, room.id);
  if (limits === null) {
    return row
      ? { entity: "part_storeroom_limits", entity_id: row.id, kind: "delete", payload: {} }
      : null;
  }
  if (row) {
    return {
      entity: "part_storeroom_limits",
      entity_id: row.id,
      kind: "update",
      payload: { min_qty: limits.min_qty, max_qty: limits.max_qty },
    };
  }
  return {
    entity: "part_storeroom_limits",
    kind: "create",
    payload: {
      site_id: room.site_id,
      part_id: part.id,
      storeroom_id: room.id,
      min_qty: limits.min_qty,
      max_qty: limits.max_qty,
    },
  };
}

/** One line of the Stock value block (contracts §100.7): a storeroom with its site. */
export interface StockValueLine extends StoreroomValue {
  site_id: string;
  name: string;
  code: string;
  deleted: boolean;
  default: boolean;
}

/**
 * The value of every storeroom of the given sites (contracts §100.7), by site then the default
 * first, then by name; a removed storeroom only while it still holds stock.
 */
export function stockValueLines(
  data: Pick<PartData, "parts" | "stock" | "allStorerooms" | "storeroomBySite">,
  siteIds: ReadonlySet<string>,
): StockValueLine[] {
  const order = [...siteIds];
  const isDefault = (r: StoreroomRow) => data.storeroomBySite.get(r.site_id)?.id === r.id;
  const rooms = data.allStorerooms
    .filter((r) => siteIds.has(r.site_id))
    .sort(
      (a, b) =>
        order.indexOf(a.site_id) - order.indexOf(b.site_id) ||
        Number(Boolean(a.deleted)) - Number(Boolean(b.deleted)) ||
        Number(isDefault(b)) - Number(isDefault(a)) ||
        a.name.localeCompare(b.name) ||
        (a.id < b.id ? -1 : 1),
    );
  const values = valueByStoreroom(
    data.parts,
    data.stock,
    rooms.map((r) => r.id),
  );
  const out: StockValueLine[] = [];
  for (const r of rooms) {
    const v = values.get(r.id);
    if (!v) continue;
    if (r.deleted && v.parts_in_stock === 0) continue;
    out.push({
      ...v,
      site_id: r.site_id,
      name: r.name,
      code: r.code,
      deleted: Boolean(r.deleted),
      default: isDefault(r),
    });
  }
  return out;
}

/** The counts of the Stock value total line: parts, not part-and-storeroom pairs. */
export interface StockValueTotals {
  parts_in_stock: number;
  without_cost: number;
}

/**
 * The parts behind the Stock value total (contracts §113.3): a part held in several of the
 * storerooms counts once, where the lines (`valueByStoreroom`) count it in each. «Held» and
 * «without a cost» are the lines' own: on hand above zero in one of `rooms`, and no unit cost.
 */
export function stockValueTotals(
  parts: Iterable<ValuedPart>,
  stock: StockByPart,
  rooms: Iterable<string>,
): StockValueTotals {
  const chosen = new Set(rooms);
  const out: StockValueTotals = { parts_in_stock: 0, without_cost: 0 };
  for (const p of parts) {
    for (const [room, qty] of stock.get(p.id) ?? []) {
      if (!chosen.has(room) || qty <= 0) continue;
      out.parts_in_stock += 1;
      if (stockValue(qty, p.unit_cost) === null) out.without_cost += 1;
      break;
    }
  }
  return out;
}

/** The words of the Stock value table (contracts §100.7). */
export interface StockValueHeaders {
  site: string;
  storeroom: string;
  parts: string;
  withoutCost: string;
  value: string;
  total: string;
  removed: string;
}

/**
 * The Stock value block as a table (contracts §100.7, §70): a line per storeroom — site,
 * storeroom (code; «removed» when it is), parts in stock, parts without a cost, the value to the
 * cent — and a total line. The CSV has the same columns with plain numbers (§59.3, §67.2). The
 * total line's counts are `totals` (distinct parts, §113.3), its value the lines' sum.
 */
export function stockValueTable(
  lines: readonly StockValueLine[],
  siteName: (siteId: string) => string,
  headers: StockValueHeaders,
  totals: StockValueTotals,
): ReportTable {
  const label = (l: StockValueLine) => `${roomLabel(l)}${l.deleted ? ` · ${headers.removed}` : ""}`;
  const rows = lines.map((l) => [
    siteName(l.site_id),
    label(l),
    String(l.parts_in_stock),
    String(l.without_cost),
    moneyText(l.value),
  ]);
  const value = lines.reduce((sum, l) => Math.round((sum + l.value) * 100) / 100, 0);
  if (lines.length > 0) {
    rows.push([
      headers.total,
      "",
      String(totals.parts_in_stock),
      String(totals.without_cost),
      moneyText(value),
    ]);
  }
  return {
    columns: [headers.site, headers.storeroom, headers.parts, headers.withoutCost, headers.value],
    rows,
  };
}
