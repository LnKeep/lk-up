// Tool invariants (contracts §106), checked on the authority only (plan 5.2). Offline races never
// lose a fact (§106.4): a checkout of a tool that is already out, a second check-in of the same
// checkout and a checkout of an asset whose `tool` row was deleted meanwhile are all accepted —
// the tool then reads "out twice" and the later checkout gets a Needs attention card on the
// client (`toolConflictsFor` of @lkup/schema). Refused is only what is malformed:
// - `tool_duplicate`: a second live `tool` row for one asset;
// - `tool_site`: a tool row, a checkout or a check-in whose site is not its asset's (or its
//   checkout's), or a checkout for a work order of another site;
// - `tool_checkin_mismatch`: a check-in naming a checkout of another asset;
// - `tool_holder_out_of_site`: a checkout for a person without a live membership at its site.
// What is not in state at all is the FK invariant's (`fk_missing`), which runs first.

import { entityFields } from "../op.ts";
import type { Invariant } from "../policy.ts";
import { personSites } from "./rows.ts";

export const TOOL_DUPLICATE = "tool_duplicate";
export const TOOL_SITE = "tool_site";
export const TOOL_CHECKIN_MISMATCH = "tool_checkin_mismatch";
export const TOOL_HOLDER_OUT_OF_SITE = "tool_holder_out_of_site";

/**
 * One live `tool` row per asset, on the asset's site. Judged on the create (an update changes only
 * `loan_hours`: the update schema has neither `asset_id` nor `site_id`).
 */
export const toolInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "create") return null;
  const fields = entityFields(op.payload);
  const assetId = fields.asset_id;
  if (typeof assetId !== "string") return null;
  const asset = lookup("asset", assetId);
  if (asset?.cls === "editable" && asset.fields.site_id !== fields.site_id) return TOOL_SITE;
  for (const t of scan("tool")) {
    if (t.cls !== "editable" || t.entity_id === op.entity_id) continue;
    if (t.fields.deleted_at != null) continue;
    if (t.fields.asset_id === assetId) return TOOL_DUPLICATE;
  }
  return null;
};

/**
 * A checkout sits on its asset's site, for a person of that site and a work order of that site.
 * Only the append is judged; a retract copies the row it corrects.
 */
export const toolCheckoutInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  const site = fields.site_id;
  if (typeof fields.asset_id === "string") {
    const asset = lookup("asset", fields.asset_id);
    if (asset?.cls === "editable" && asset.fields.site_id !== site) return TOOL_SITE;
  }
  if (typeof fields.work_order_id === "string") {
    const wo = lookup("work_order", fields.work_order_id);
    if (wo?.cls === "editable" && wo.fields.site_id !== site) return TOOL_SITE;
  }
  if (typeof fields.person_id === "string" && typeof site === "string") {
    if (!personSites(fields.person_id, scan).includes(site)) return TOOL_HOLDER_OUT_OF_SITE;
  }
  return null;
};

/** A check-in closes a checkout of the same asset and site. Only the append is judged. */
export const toolCheckinInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  if (typeof fields.checkout_id !== "string") return null;
  const checkout = lookup("tool_checkout", fields.checkout_id);
  if (checkout?.cls !== "row") return null;
  if (checkout.fields.asset_id !== fields.asset_id) return TOOL_CHECKIN_MISMATCH;
  if (checkout.fields.site_id !== fields.site_id) return TOOL_SITE;
  return null;
};
