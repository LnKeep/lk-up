// «Same as last time» on the device (contracts §154): the replica's work orders moved to their
// machines for the shared rule of @lkup/schema (`findRepeat`, `repeatCount`), what the button copies
// from the earlier work order, and the writes a new work order carries with it — the `related` link
// to the earlier one and the reservations of the parts it used. Everything reads the replica, so it
// works offline; nothing here calls the server.

import {
  byMachine,
  machineOf,
  type ReliabilityAsset,
  type ReliabilityPeriod,
  type ReliabilityWorkOrder,
  repeatCount,
} from "@lkup/schema";
import type { EditableState, LocalWrite } from "@lkup/sync";
import { fieldString } from "../sync/replica.ts";
import type { MovementRow } from "./parts.tsx";
import { reliabilityAsset, reliabilityWorkOrder } from "./reliability.ts";
import { reserveWrites } from "./reservations.ts";
import { estimateOf } from "./timer.ts";

/** The assets of the replica as the machine tree reads them (deleted ones too). */
export function assetTree(assets: readonly EditableState[]): Map<string, ReliabilityAsset> {
  return new Map(assets.map((a) => [a.entity_id, reliabilityAsset(a)]));
}

/** The machine an asset belongs to (`machineOf`, the owner's totals-by-machine rule). */
export function machineOfAsset(assetId: string, assets: readonly EditableState[]): string {
  return machineOf(assetId, assetTree(assets));
}

/**
 * The work orders as the rule reads them, each moved to its machine. `assetId` null = every work
 * order of the given sites (the create forms); an asset = that card's scope (`byMachine`: a machine
 * with everything under it, a part with its own).
 */
export function machineHistory(
  workOrders: readonly EditableState[],
  assets: readonly EditableState[],
  assetId: string | null,
): ReliabilityWorkOrder[] {
  return byMachine([], workOrders.map(reliabilityWorkOrder), assets.map(reliabilityAsset), assetId)
    .workOrders;
}

/** The «Repeats» figure of a card (`assetId`) or a site (null) over the period (contracts §154.4). */
export function deviceRepeats(
  workOrders: readonly EditableState[],
  assets: readonly EditableState[],
  assetId: string | null,
  period: ReliabilityPeriod,
  now: number,
): number {
  return repeatCount(machineHistory(workOrders, assets, assetId), period, now);
}

// ----- the parts of the earlier work order -----

/** A part and the storeroom it was issued from, with the quantity the work order used. */
export interface RepeatPart {
  part_id: string;
  storeroom_id: string;
  qty: number;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/**
 * What the earlier work order used: per part and storeroom, the net of its live `consumption`
 * and `return` movements (Σ −delta, kept when > 0), by part then storeroom. Only a live part of
 * `siteId` or an org-wide one, in a live storeroom of `siteId`, can be reserved on the new work
 * order (`reservation_scope`, §105.7); the rest is left out.
 */
export function repeatPartLines(
  workOrderId: string,
  movements: readonly MovementRow[],
  scope: {
    siteId: string;
    parts: ReadonlyArray<{ id: string; site_id: string | null }>;
    storerooms: ReadonlyArray<{ id: string; site_id: string }>;
  },
): RepeatPart[] {
  const usable = new Set(
    scope.parts.filter((p) => p.site_id === null || p.site_id === scope.siteId).map((p) => p.id),
  );
  const rooms = new Set(
    scope.storerooms.filter((r) => r.site_id === scope.siteId).map((r) => r.id),
  );
  const net = new Map<string, RepeatPart>();
  for (const m of movements) {
    if (m.work_order_id !== workOrderId) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    if (m.retracts !== null || m.retracted_by !== null || !Number.isFinite(m.delta)) continue;
    const key = `${m.part_id}\u0000${m.storeroom_id}`;
    const line = net.get(key) ?? { part_id: m.part_id, storeroom_id: m.storeroom_id, qty: 0 };
    line.qty -= m.delta;
    net.set(key, line);
  }
  return [...net.values()]
    .map((l) => ({ ...l, qty: tidy(l.qty) }))
    .filter((l) => l.qty > 0 && usable.has(l.part_id) && rooms.has(l.storeroom_id))
    .sort(
      (a, b) =>
        (a.part_id < b.part_id ? -1 : a.part_id > b.part_id ? 1 : 0) ||
        (a.storeroom_id < b.storeroom_id ? -1 : a.storeroom_id > b.storeroom_id ? 1 : 0),
    );
}

// ----- the copy -----

/** What «Same as last time» takes from the earlier work order (contracts §154.2). */
export interface RepeatCopy {
  earlier_id: string;
  /** The earlier work order's number, for the sentence. */
  number: string | null;
  /** The asset the form was on when it was pressed: a changed asset drops the copy. */
  asset_id: string;
  problem_code_id: string | null;
  cause_code_id: string | null;
  cause: string | null;
  /** Minutes; null when the earlier work order had no estimate. */
  estimate_min: number | null;
  parts: RepeatPart[];
}

export function repeatCopyOf(
  earlier: EditableState,
  assetId: string,
  parts: readonly RepeatPart[],
): RepeatCopy {
  return {
    earlier_id: earlier.entity_id,
    number: fieldString(earlier, "number"),
    asset_id: assetId,
    problem_code_id: fieldString(earlier, "problem_code_id"),
    cause_code_id: fieldString(earlier, "cause_code_id"),
    cause: fieldString(earlier, "cause"),
    estimate_min: estimateOf(earlier.fields),
    parts: [...parts],
  };
}

/** The create payload's extra columns: the codes and the cause, whichever the earlier one had. */
export function repeatPayload(copy: RepeatCopy): Record<string, string> {
  const out: Record<string, string> = {};
  if (copy.problem_code_id) out.problem_code_id = copy.problem_code_id;
  if (copy.cause_code_id) out.cause_code_id = copy.cause_code_id;
  if (copy.cause) out.cause = copy.cause;
  return out;
}

/**
 * The rows that ride with the new work order (its id fixed up front) in one `writeMany`: the
 * `related` link from it to the earlier one (its own site on the row, as `childWorkOrderWrites`),
 * then one reservation per part line. Reservations hold stock, never consume it (§105).
 */
export function repeatRiders(input: {
  newId: string;
  siteId: string;
  copy: RepeatCopy;
}): LocalWrite[] {
  const { newId, siteId, copy } = input;
  return [
    {
      entity: "wo_link",
      kind: "append",
      payload: { from_id: newId, to_id: copy.earlier_id, kind: "related", site_id: siteId },
    },
    ...copy.parts.flatMap((p) =>
      reserveWrites(
        {
          site_id: siteId,
          work_order_id: newId,
          part: { id: p.part_id },
          storeroom_id: p.storeroom_id,
          qty: p.qty,
        },
        undefined,
      ),
    ),
  ];
}
