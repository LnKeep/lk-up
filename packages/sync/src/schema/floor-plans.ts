// Floor plan invariants (contracts §102.6), checked on the authority only (plan 5.2): a pin's asset
// stands at the pin's location or below it, all three of the pin's site
// (`floor_plan_pin_out_of_scope`, the rule `pinPlaceOk` of @lkup/schema the web asks too), and one
// live pin per asset on one plan (`floor_plan_pin_taken`).

import { pinPlaceOk } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const FLOOR_PLAN_PIN_OUT_OF_SCOPE = "floor_plan_pin_out_of_scope";
export const FLOOR_PLAN_PIN_TAKEN = "floor_plan_pin_taken";

/** The fields of an editable record in state, or undefined. */
function fieldsOf(lookup: InvariantCtx["lookup"], entity: string, id: string): Fields | undefined {
  const s = lookup(entity, id);
  return s?.cls === "editable" ? s.fields : undefined;
}

/** The merged record of a create or update, and whether the op should be judged. */
function judged(ctx: InvariantCtx, keys: readonly string[]): Fields | null {
  const { op, current } = ctx;
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
    if (!keys.some(changes)) return null;
  }
  const merged: Fields = { ...now, ...patch };
  return merged.deleted_at != null ? null : merged;
}

/**
 * A create of a pin, or an update that changes its site, location or asset, is refused
 * `floor_plan_pin_out_of_scope` unless the location and the asset are of the pin's site and the
 * asset stands (its own location, else its machine's) at the location or below it. The same values
 * again pass (a resend), so an asset moved away later never refuses dragging its pin. A location
 * or asset that is not in state is the FK invariant's.
 */
export const floorPlanPinScopeInvariant: Invariant = (ctx) => {
  const merged = judged(ctx, ["site_id", "location_id", "asset_id"]);
  if (!merged) return null;
  const { lookup } = ctx;
  const { site_id, location_id, asset_id } = merged;
  if (typeof location_id !== "string" || typeof asset_id !== "string") return null;
  if (!lookup("location", location_id) || !lookup("asset", asset_id)) return null;
  return pinPlaceOk(
    site_id,
    location_id,
    asset_id,
    (id) => fieldsOf(lookup, "asset", id),
    (id) => fieldsOf(lookup, "location", id),
  )
    ? null
    : FLOOR_PLAN_PIN_OUT_OF_SCOPE;
};

/** Whether a live pin other than `exceptId` holds `assetId` on the plan of `locationId`. */
export function floorPlanPinTaken(
  scan: StateScan,
  locationId: unknown,
  assetId: unknown,
  exceptId: string,
): boolean {
  for (const s of scan("floor_plan_pin")) {
    if (s.cls !== "editable" || s.entity_id === exceptId || s.fields.deleted_at != null) continue;
    if (s.fields.location_id === locationId && s.fields.asset_id === assetId) return true;
  }
  return false;
}

/**
 * A create of a pin, or an update that changes its location or asset, is refused
 * `floor_plan_pin_taken` while another live pin holds the same asset on the same plan.
 */
export const floorPlanPinTakenInvariant: Invariant = (ctx) => {
  const merged = judged(ctx, ["location_id", "asset_id"]);
  if (!merged) return null;
  return floorPlanPinTaken(ctx.scan, merged.location_id, merged.asset_id, ctx.op.entity_id)
    ? FLOOR_PLAN_PIN_TAKEN
    : null;
};
