// Reservations of parts for a work order (contracts §105), what the screens share: the rows from
// the replica, the lines and what they hold through the pure projection of @lkup/schema (held =
// reserved − issued while the work order is open, in progress or on hold; nothing once it is done,
// closed or removed — the release needs no write), available = on-hand − Σ held per storeroom and
// per site, and the writes — Reserve (a create, or the total set on the line's oldest row with
// the others released), Release, the BOM's Reserve N lines.

import {
  type Actor,
  canWrite,
  type HeldByPart,
  heldByPart,
  heldInRooms,
  type ReservationLine,
  reservationLines,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";
import type { PartData, PartRow } from "./parts.tsx";

export interface ReservationRow {
  id: string;
  site_id: string;
  work_order_id: string;
  part_id: string;
  storeroom_id: string;
  qty: number;
  note: string | null;
}

export function toReservationRow(s: EditableState): ReservationRow {
  const qty = s.fields.qty;
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    work_order_id: fieldString(s, "work_order_id") ?? "",
    part_id: fieldString(s, "part_id") ?? "",
    storeroom_id: fieldString(s, "storeroom_id") ?? "",
    qty: typeof qty === "number" && Number.isFinite(qty) ? qty : 0,
    note: fieldString(s, "note"),
  };
}

/** A work order as the reservations need it: its status and whether it was removed. */
export interface ReservationWorkOrder {
  id: string;
  site_id: string | null;
  number: string | null;
  title: string;
  status: string | null;
  deleted: boolean;
}

export interface ReservationData {
  /** The live reservation rows. */
  rows: ReservationRow[];
  /** Every line (a work order, a part, a storeroom with a live row), held or released. */
  lines: ReservationLine[];
  held: HeldByPart;
  /** The work orders the lines name (removed ones too). */
  workOrders: Map<string, ReservationWorkOrder>;
  /** What the open work orders hold of a part in one storeroom. */
  heldIn(partId: string, storeroomId: string): number;
  /** … at one site (its storerooms, removed ones too), or everywhere (null). */
  heldAt(partId: string, siteId: string | null): number;
  /** On-hand − held in one storeroom (contracts §105.2); may be negative. */
  availableIn(partId: string, storeroomId: string): number;
  /** On-hand − held at one site (`stockAt` minus `heldAt`), or everywhere (null). */
  availableAt(partId: string, siteId: string | null): number;
  /** The lines of one work order, by part code then storeroom. */
  linesOf(workOrderId: string): ReservationLine[];
}

/** Whole numbers stay whole; fractions are rounded to six places against drift. */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** The reservations of the replica's view, projected over the parts' movements (`usePartData`). */
export function useReservationData(data: PartData): ReservationData {
  const states = useLive("part_reservation");
  const woStates = useReplica("work_order");
  return useMemo(() => {
    const rows = states.map(toReservationRow);
    const named = new Set(rows.map((r) => r.work_order_id));
    const workOrders = new Map<string, ReservationWorkOrder>();
    for (const s of woStates) {
      if (s.cls !== "editable" || !named.has(s.entity_id)) continue;
      workOrders.set(s.entity_id, {
        id: s.entity_id,
        site_id: fieldString(s, "site_id"),
        number: fieldString(s, "number"),
        title: fieldString(s, "title") ?? "",
        status: fieldString(s, "status") ?? "open",
        deleted: Boolean(s.fields.deleted_at),
      });
    }
    const lines = reservationLines(rows, data.movements, (id) => workOrders.get(id));
    const held = heldByPart(lines);
    const roomsAt = (siteId: string) =>
      data.allStorerooms.filter((r) => r.site_id === siteId).map((r) => r.id);
    const heldAt = (partId: string, siteId: string | null) =>
      heldInRooms(held, partId, siteId === null ? null : roomsAt(siteId));
    const byWo = new Map<string, ReservationLine[]>();
    for (const l of lines) {
      const list = byWo.get(l.work_order_id) ?? [];
      list.push(l);
      byWo.set(l.work_order_id, list);
    }
    return {
      rows,
      lines,
      held,
      workOrders,
      heldIn: (partId, storeroomId) => held.get(partId)?.get(storeroomId) ?? 0,
      heldAt,
      availableIn: (partId, storeroomId) =>
        tidy(data.stockIn(partId, storeroomId) - (held.get(partId)?.get(storeroomId) ?? 0)),
      availableAt: (partId, siteId) => {
        // `stockAt` sums a site's part everywhere it moved (its storerooms are its site's); an
        // org-wide part at one site. Held follows the same scope.
        const part = data.partById.get(partId);
        const scope = siteId !== null && part?.site_id === null ? siteId : null;
        return tidy(data.stockAt(partId, siteId) - heldAt(partId, scope));
      },
      linesOf: (workOrderId) => byWo.get(workOrderId) ?? [],
    };
  }, [states, woStates, data]);
}

/** Whether the person may reserve at this site (a technician and up there, §105.7). */
export function mayReserve(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "part_reservation", "create", { site_id: siteId }).ok;
}

export interface ReserveInput {
  site_id: string;
  work_order_id: string;
  part: Pick<PartRow, "id">;
  storeroom_id: string;
  /** The total the work order needs from the storeroom. */
  qty: number;
  note?: string | null;
}

/**
 * Reserve (contracts §105.5): a create when the work order has no live reservation of the part in
 * the storeroom on this device; else the total set on the line's oldest row and the line's other
 * rows (two offline reservations, §105.6) released — one `writeMany`.
 */
export function reserveWrites(
  input: ReserveInput,
  existing: ReservationLine | undefined,
): LocalWrite[] {
  const note = input.note?.trim() ? input.note.trim() : null;
  const [first, ...others] = existing?.rows ?? [];
  if (!first) {
    return [
      {
        entity: "part_reservation",
        kind: "create",
        payload: {
          site_id: input.site_id,
          work_order_id: input.work_order_id,
          part_id: input.part.id,
          storeroom_id: input.storeroom_id,
          qty: input.qty,
          ...(note ? { note } : {}),
        },
      },
    ];
  }
  return [
    {
      entity: "part_reservation",
      entity_id: first,
      kind: "update",
      payload: { qty: input.qty, ...(note ? { note } : {}) },
    },
    ...others.map((id) => releaseWrite(id)),
  ];
}

function releaseWrite(id: string): LocalWrite {
  return { entity: "part_reservation", entity_id: id, kind: "delete", payload: {} };
}

/** Release (contracts §105.4): the live rows of the line, soft-deleted in one `writeMany`. */
export function releaseWrites(line: Pick<ReservationLine, "rows">): LocalWrite[] {
  return line.rows.map(releaseWrite);
}

/** The line of a work order, a part and a storeroom, or undefined. */
export function lineOf(
  lines: readonly ReservationLine[],
  workOrderId: string,
  partId: string,
  storeroomId: string,
): ReservationLine | undefined {
  return lines.find(
    (l) =>
      l.work_order_id === workOrderId && l.part_id === partId && l.storeroom_id === storeroomId,
  );
}

/**
 * The BOM's Reserve N lines (contracts §105.5): per ticked line a reservation of its quantity as
 * the total in the given storeroom (the default) — a create or the line's total set — so reserving
 * the BOM twice does not double it.
 */
export function bomReserveWrites(
  picks: ReadonlyArray<{ part: Pick<PartRow, "id">; qty: number }>,
  where: { site_id: string; storeroom_id: string; work_order_id: string },
  lines: readonly ReservationLine[],
): LocalWrite[] {
  return picks.flatMap((p) =>
    reserveWrites(
      { ...where, part: p.part, qty: p.qty },
      lineOf(lines, where.work_order_id, p.part.id, where.storeroom_id),
    ),
  );
}
