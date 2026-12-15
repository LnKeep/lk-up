// Rounds from a PM schedule (contracts §62.2): a schedule with extra assets (`asset_ids`)
// generates **one** work order for all of them — its `work_order_asset` rows come in the same
// batch as the work order's create, right after it. Their ids and op ids are derived from the
// work order and the position (`roundAssetRowKey`), so a replay, a restart or a second runner
// proposes the very same ops, like `pmWorkOrderId`. An asset deleted, moved to another site or
// made the main one since the schedule was saved is left out (the authority would refuse its row).

import { type Payload, roundAssetRowKey } from "@lkup/sync";
import { derivedUlid, type PmStateView, type PmWrite } from "./pm.ts";

/** The extra assets a schedule's next work order lists, in order (live, same site, not main). */
export function pmRoundAssets(
  state: PmStateView,
  fields: Readonly<Record<string, unknown>>,
): string[] {
  const ids = fields.asset_ids;
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id === fields.asset_id || out.includes(id)) continue;
    const asset = state.get("asset", id);
    if (asset?.cls !== "editable" || asset.fields.deleted_at != null) continue;
    if (asset.fields.site_id !== fields.site_id) continue;
    out.push(id);
  }
  return out;
}

/**
 * The `work_order_asset` creates of a generated round: position 1, 2, … after the main asset (0).
 * `time` is the moment of the work order's own derived ids (the due date, or the meter crossing).
 */
export function pmRoundWrites(
  state: PmStateView,
  fields: Readonly<Record<string, unknown>>,
  workOrderId: string,
  time: number,
  now: number,
): PmWrite[] {
  const siteId = fields.site_id;
  if (typeof siteId !== "string") return [];
  return pmRoundAssets(state, fields).map((assetId, i) => {
    const position = i + 1;
    const key = roundAssetRowKey(workOrderId, position);
    const payload: Payload = {
      site_id: siteId,
      work_order_id: workOrderId,
      asset_id: assetId,
      position,
      created_at: now,
      updated_at: now,
    };
    return {
      op_id: derivedUlid(time, `${key}|create`),
      entity: "work_order_asset",
      entity_id: derivedUlid(time, key),
      kind: "create",
      payload,
    };
  });
}
