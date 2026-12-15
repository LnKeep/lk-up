// Rounds (contracts §62; decisions 1–3 of part XI): a work order with several assets. The work
// order's own `asset_id` stays the main asset; the others are live `work_order_asset` rows in
// `position` order. The checklist is answered per asset (`checklist_result.asset_id`, null = the
// main asset), so every reader of the answers — the authority's `checklist_incomplete`, the web's
// checklist and Done sheet, the server's out-of-limits rule — splits the rows by **slot**: the main
// asset (key null) or a listed asset (its id). A skipped asset (`skipped_reason` set) needs no
// answers to close. One pure module for all of them, so they agree.

import { WORK_ORDER_ASSETS_MAX } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EditableState, EntityState } from "../state.ts";

/** Why a round's asset is refused (`round_asset_invalid: <why>`). */
export type RoundAssetWhy = "site" | "main" | "duplicate";

/** The asset of a round a row of the work order's answers is for: null = the main asset. */
export function answerAssetKey(assetId: unknown, mainAssetId: unknown): string | null {
  if (typeof assetId !== "string" || assetId === "") return null;
  return assetId === mainAssetId ? null : assetId;
}

/** Whether an answer row (its fields) belongs to the slot `slot` of a work order. */
export function inSlot(
  fields: Readonly<Record<string, unknown>>,
  slot: string | null,
  mainAssetId: unknown,
): boolean {
  return answerAssetKey(fields.asset_id, mainAssetId) === slot;
}

/** One asset of a work order as the checklist reads it: the main one first, then the listed. */
export interface RoundSlot {
  /** The answers' key: null for the main asset, else the listed asset's id. */
  key: string | null;
  /** The asset's id (the main asset's may be null on a work order without an asset). */
  asset_id: string | null;
  /** The `work_order_asset` row; null for the main asset. */
  row_id: string | null;
  /** Set = skipped with this reason (never on the main asset). */
  skipped_reason: string | null;
}

function isLive(state: EntityState): state is EditableState {
  return state.cls === "editable" && state.fields.deleted_at == null;
}

function positionOf(state: EditableState): number {
  const p = state.fields.position;
  return typeof p === "number" && Number.isFinite(p) ? p : 0;
}

/** The live `work_order_asset` rows of a work order in order: `position`, then the row id. */
export function roundAssetRows(workOrderId: string, scan: StateScan): EditableState[] {
  const rows: EditableState[] = [];
  for (const s of scan("work_order_asset")) {
    if (isLive(s) && s.fields.work_order_id === workOrderId) rows.push(s);
  }
  return rows.sort(
    (a, b) =>
      positionOf(a) - positionOf(b) ||
      (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0),
  );
}

/**
 * The slots of a work order (contracts §62.3): the main asset first, then every live listed asset
 * in order. A work order with no extra assets has exactly one slot — the main one, as before §62.
 */
export function roundSlots(
  workOrderId: string,
  mainAssetId: unknown,
  scan: StateScan,
): RoundSlot[] {
  const main = typeof mainAssetId === "string" ? mainAssetId : null;
  const slots: RoundSlot[] = [{ key: null, asset_id: main, row_id: null, skipped_reason: null }];
  for (const row of roundAssetRows(workOrderId, scan)) {
    const assetId = row.fields.asset_id;
    if (typeof assetId !== "string" || assetId === main) continue;
    const reason = row.fields.skipped_reason;
    slots.push({
      key: assetId,
      asset_id: assetId,
      row_id: row.entity_id,
      skipped_reason: typeof reason === "string" && reason !== "" ? reason : null,
    });
  }
  return slots;
}

/** The key of a generated round's asset row (contracts §62.2): its work order and position. */
export function roundAssetRowKey(workOrderId: string, position: number): string {
  return `round|${workOrderId}|${position}|work_order_asset`;
}

function workOrderOf(lookup: StateLookup, id: unknown): EditableState | undefined {
  if (typeof id !== "string") return undefined;
  const wo = lookup("work_order", id);
  return wo?.cls === "editable" ? wo : undefined;
}

function isFinished(wo: EditableState): boolean {
  const status = wo.fields.status ?? "open";
  return status === "done" || status === "closed";
}

/**
 * A round's asset (contracts §62.1), on the authority:
 * - its work order is not done or closed — the list of a finished work order does not change
 *   (`round_locked`; a create, an update — a skip or a move — and a delete alike);
 * - on a create: the asset sits on the work order's site and on the row's (`round_asset_invalid:
 *   site`), it is not the work order's main asset (`… main`), not listed twice among the live rows
 *   (`… duplicate`), and the work order lists at most 50 (`round_assets_max`). A deleted asset is
 *   the FK invariant's (`parent_deleted: asset`).
 * The work order, the asset and the site of a row never change (the update schema is strict).
 */
export const roundAssetInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind !== "create" && op.kind !== "update" && op.kind !== "delete") return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const fields = op.kind === "create" ? entityFields(op.payload) : now;
  const wo = workOrderOf(lookup, fields.work_order_id);
  if (!wo) return null; // the FK invariant's
  if (isFinished(wo)) {
    // A delete of a row already deleted changes nothing (a retry) and passes.
    if (op.kind === "delete" && now.deleted_at != null) return null;
    return "round_locked";
  }
  if (op.kind !== "create") return null;
  const assetId = fields.asset_id;
  const asset = typeof assetId === "string" ? lookup("asset", assetId) : undefined;
  if (asset?.cls !== "editable") return null; // the FK invariant's
  if (asset.fields.site_id !== wo.fields.site_id || fields.site_id !== wo.fields.site_id)
    return "round_asset_invalid: site";
  if (assetId === wo.fields.asset_id) return "round_asset_invalid: main";
  const rows = roundAssetRows(wo.entity_id, scan).filter((r) => r.entity_id !== op.entity_id);
  if (rows.some((r) => r.fields.asset_id === assetId)) return "round_asset_invalid: duplicate";
  return rows.length >= WORK_ORDER_ASSETS_MAX ? "round_assets_max" : null;
};

/**
 * The main asset of a round is never one of its listed assets (contracts §62.1): an update that
 * moves `work_order.asset_id` onto a live listed asset is refused `round_asset_invalid: main`.
 */
export const roundMainInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update" || !("asset_id" in op.payload)) return null;
  const next = op.payload.asset_id;
  if (typeof next !== "string") return null;
  if (current?.cls === "editable" && current.fields.asset_id === next) return null;
  const listed = roundAssetRows(op.entity_id, scan).some((r) => r.fields.asset_id === next);
  return listed ? "round_asset_invalid: main" : null;
};

/**
 * A checklist answer for an asset of a round (contracts §62.1) names the work order's main asset
 * or one of its live listed assets, else `checklist_asset_unknown`. Null is the main asset, as
 * before §62. Appends only: a correction (retract) repeats the row it corrects.
 */
export const checklistAssetInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const assetId = op.payload.asset_id;
  if (assetId === undefined || assetId === null) return null;
  const wo = workOrderOf(lookup, op.payload.work_order_id);
  if (!wo) return null;
  if (assetId === wo.fields.asset_id) return null;
  const listed = roundAssetRows(wo.entity_id, scan).some((r) => r.fields.asset_id === assetId);
  return listed ? null : "checklist_asset_unknown";
};

/** The schedule fields a round depends on (contracts §62.1). */
const PM_ROUND_KEYS = ["asset_ids", "asset_id", "site_id"] as const;

/**
 * A PM schedule's extra assets (contracts §62.1): after a create, or an update that touches
 * `asset_ids`, `asset_id` or `site_id`, every listed asset exists, is not deleted, sits on the
 * schedule's site and is not its main asset — else `pm_assets_invalid`. At most 50 and distinct
 * is the payload schema's.
 */
export const pmAssetsInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  if (op.kind === "update" && !PM_ROUND_KEYS.some((k) => k in patch)) return null;
  const now = current?.cls === "editable" ? current.fields : {};
  const merged = { ...now, ...patch };
  const ids = merged.asset_ids;
  if (!Array.isArray(ids) || ids.length === 0) return null;
  for (const id of ids) {
    if (typeof id !== "string" || id === merged.asset_id) return "pm_assets_invalid";
    const asset = lookup("asset", id);
    if (asset?.cls !== "editable" || asset.fields.deleted_at != null) return "pm_assets_invalid";
    if (asset.fields.site_id !== merged.site_id) return "pm_assets_invalid";
  }
  return null;
};

/** The ids of the work orders that list `assetId` among their live extra assets. */
export function workOrdersListing(assetId: string, scan: StateScan): Set<string> {
  const out = new Set<string>();
  for (const s of scan("work_order_asset")) {
    if (!isLive(s) || s.fields.asset_id !== assetId) continue;
    const wo = s.fields.work_order_id;
    if (typeof wo === "string") out.add(wo);
  }
  return out;
}

/** Whether a schedule's fields list `assetId` among its extra assets (`asset_ids`). */
export function scheduleLists(fields: Readonly<Record<string, unknown>>, assetId: string): boolean {
  const ids = fields.asset_ids;
  return Array.isArray(ids) && ids.includes(assetId);
}
