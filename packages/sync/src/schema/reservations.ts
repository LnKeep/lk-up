// Reservations of parts for a work order (contracts §105.7), checked on the authority only (plan
// 5.2). What a reservation still holds is a projection (`@lkup/schema` `reservationLines`), so the
// rules here are about the row alone — no rule on the work order's status (a reservation made for
// a work order closed meanwhile is accepted and holds nothing) and none on stock:
// - `reservation_scope`: on create, the work order, the storeroom and the part belong to the row's
//   site (the part may be org-wide, §76); a missing or removed one is the foreign-key rule's
//   (`fk_missing` / `parent_deleted`);
// - `reservation_fixed`: an update never moves a reservation to another work order, part,
//   storeroom or site — a different one is a new reservation;
// - `reservation_qty_invalid`: the total is finite and above zero, whole for a count unit (§72.3,
//   the BOM's rule `bomQtyValid`), judged on a create and on an update that writes it.

import { bomQtyValid } from "@lkup/schema";
import { entityFields } from "../op.ts";
import type { Invariant } from "../policy.ts";

export const RESERVATION_SCOPE = "reservation_scope";
export const RESERVATION_FIXED = "reservation_fixed";
export const RESERVATION_QTY_INVALID = "reservation_qty_invalid";

/** The columns a reservation keeps for life. */
const FIXED = ["site_id", "work_order_id", "part_id", "storeroom_id"] as const;

/** On create: the work order and the storeroom of the row's site, the part of it or org-wide. */
export const reservationScopeInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "create") return null;
  const fields = entityFields(op.payload);
  const site = fields.site_id;
  const wo =
    typeof fields.work_order_id === "string"
      ? lookup("work_order", fields.work_order_id)
      : undefined;
  if (wo?.cls === "editable" && wo.fields.site_id !== site) return RESERVATION_SCOPE;
  const room =
    typeof fields.storeroom_id === "string" ? lookup("storeroom", fields.storeroom_id) : undefined;
  if (room?.cls === "editable" && room.fields.site_id !== site) return RESERVATION_SCOPE;
  const part = typeof fields.part_id === "string" ? lookup("part", fields.part_id) : undefined;
  if (part?.cls === "editable" && part.fields.site_id != null && part.fields.site_id !== site) {
    return RESERVATION_SCOPE;
  }
  return null;
};

/** An update keeps the work order, the part, the storeroom and the site. */
export const reservationFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable") return null;
  const fields = entityFields(op.payload);
  for (const column of FIXED) {
    if (column in fields && fields[column] !== current.fields[column]) return RESERVATION_FIXED;
  }
  return null;
};

/** The total: finite, above zero, whole for a count unit of the part as stored. */
export const reservationQtyInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (op.kind === "update" && !("qty" in fields)) return null;
  const qty = fields.qty;
  const partId =
    "part_id" in fields
      ? fields.part_id
      : current?.cls === "editable"
        ? current.fields.part_id
        : undefined;
  const part = typeof partId === "string" ? lookup("part", partId) : undefined;
  const unit = part?.cls === "editable" ? part.fields.unit : undefined;
  return bomQtyValid(qty, typeof unit === "string" ? unit : null) ? null : RESERVATION_QTY_INVALID;
};
