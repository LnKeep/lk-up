// Rounds on the device (contracts §62): a work order with several assets. The work order's own
// `asset_id` is the main asset; the others are live `work_order_asset` rows in `position` order —
// `roundSlots` of `@lkup/sync`, the function the authority's Done rule reads, so the page and the
// server agree on which assets still need answers. Pure functions here: the round's list as the
// form edits it, the writes an edit of the list makes, and what the lists of work orders and an
// asset's page read.

import { WORK_ORDER_ASSETS_MAX } from "@lkup/schema";
import {
  type EntityState,
  type LocalWrite,
  type RoundSlot,
  roundAssetRows,
  roundSlots,
} from "@lkup/sync";

export { WORK_ORDER_ASSETS_MAX };

/** A scan over the replica's `work_order_asset` states (what `roundSlots` reads). */
function scanOf(rows: readonly EntityState[]) {
  return (entity: string): Iterable<EntityState> => (entity === "work_order_asset" ? rows : []);
}

/** The assets of a work order: the main one first, then its live listed ones in order. */
export function roundSlotsOf(
  rows: readonly EntityState[],
  workOrderId: string,
  mainAssetId: string | null,
): RoundSlot[] {
  return roundSlots(workOrderId, mainAssetId, scanOf(rows));
}

/** The extra assets of a work order in order (live rows only). */
export function listedAssetIds(rows: readonly EntityState[], workOrderId: string): string[] {
  return roundAssetRows(workOrderId, scanOf(rows))
    .map((r) => r.fields.asset_id)
    .filter((id): id is string => typeof id === "string");
}

/** Work order id → its extra assets in order, for every round in the replica. */
export function roundsByWorkOrder(rows: readonly EntityState[]): Map<string, string[]> {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.cls !== "editable" || r.fields.deleted_at != null) continue;
    const wo = r.fields.work_order_id;
    if (typeof wo === "string") ids.add(wo);
  }
  const out = new Map<string, string[]>();
  for (const wo of ids) out.set(wo, listedAssetIds(rows, wo));
  return out;
}

/** The work orders that list `assetId` among their extra assets (live rows). */
export function workOrdersListingAsset(rows: readonly EntityState[], assetId: string): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.cls !== "editable" || r.fields.deleted_at != null) continue;
    if (r.fields.asset_id !== assetId) continue;
    const wo = r.fields.work_order_id;
    if (typeof wo === "string") out.add(wo);
  }
  return out;
}

/**
 * A round's list as a form keeps it: distinct ids, never the main asset, at most 50, and (when
 * `onSite` is given) only assets it accepts — the work order's or the schedule's site.
 */
export function cleanRound(
  ids: readonly string[],
  mainAssetId: string,
  onSite?: (assetId: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (id === "" || id === mainAssetId || out.includes(id)) continue;
    if (onSite && !onSite(id)) continue;
    out.push(id);
  }
  return out.slice(0, WORK_ORDER_ASSETS_MAX);
}

/** Moves the item at `index` one place up (`-1`) or down (`+1`); out of range changes nothing. */
export function moveInRound(ids: readonly string[], index: number, by: -1 | 1): string[] {
  const to = index + by;
  if (index < 0 || index >= ids.length || to < 0 || to >= ids.length) return [...ids];
  const out = [...ids];
  const [moved] = out.splice(index, 1);
  if (moved !== undefined) out.splice(to, 0, moved);
  return out;
}

/** The writes of a round's list, split by when they must run around the work order's own write. */
export interface RoundWrites {
  /** Removed assets: before the work order's update (its new main asset may be one of them). */
  before: LocalWrite[];
  /** New assets and moved ones: after the work order's create or update. */
  after: LocalWrite[];
}

/**
 * What an edit of a round's list writes (contracts §62.5): a delete per live row whose asset left
 * the list, a create per new asset, a `position` update per row whose place changed — positions
 * 1, 2, 3 … after the main asset. `rows` are the replica's `work_order_asset` states (none for a
 * new work order).
 */
export function roundWrites(
  rows: readonly EntityState[],
  workOrder: { id: string; site_id: string },
  next: readonly string[],
): RoundWrites {
  const live = roundAssetRows(workOrder.id, scanOf(rows));
  const before: LocalWrite[] = [];
  const after: LocalWrite[] = [];
  for (const row of live) {
    if (!next.includes(String(row.fields.asset_id))) {
      before.push({
        entity: "work_order_asset",
        entity_id: row.entity_id,
        kind: "delete",
        payload: {},
      });
    }
  }
  next.forEach((assetId, i) => {
    const position = i + 1;
    const row = live.find((r) => r.fields.asset_id === assetId);
    if (!row) {
      after.push({
        entity: "work_order_asset",
        kind: "create",
        payload: {
          site_id: workOrder.site_id,
          work_order_id: workOrder.id,
          asset_id: assetId,
          position,
        },
      });
    } else if (row.fields.position !== position) {
      after.push({
        entity: "work_order_asset",
        entity_id: row.entity_id,
        kind: "update",
        payload: { position },
      });
    }
  });
  return { before, after };
}
