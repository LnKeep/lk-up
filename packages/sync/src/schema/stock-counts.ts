// Inventory count sessions (contracts §104), checked on the authority only (plan 5.2):
// - 104.1 a session counts a storeroom of its own site (`stock_count_site`), one open session per
//   storeroom (`stock_count_open`), and a closed or cancelled session is final
//   (`stock_count_final`: any update of it is refused);
// - 104.2 a count line sits on its session's site (`stock_count_site`) and counts a part of that
//   site or an org-wide one (`stock_count_line_part`); a line is accepted whatever the session's
//   status — a phone that counted offline never loses the fact;
// - 104.5 a `count` movement names an open session (`stock_count_not_open`: a second close from
//   another device, a close after a cancel) of its site and storeroom (`stock_count_room`), once
//   per part (`stock_count_duplicate`).
// What is not in state at all is the FK invariant's (`fk_missing`), which runs first.

import { entityFields } from "../op.ts";
import type { Invariant } from "../policy.ts";
import type { EntityState } from "../state.ts";

export const STOCK_COUNT_SITE = "stock_count_site";
export const STOCK_COUNT_OPEN = "stock_count_open";
export const STOCK_COUNT_FINAL = "stock_count_final";
export const STOCK_COUNT_LINE_PART = "stock_count_line_part";
export const STOCK_COUNT_NOT_OPEN = "stock_count_not_open";
export const STOCK_COUNT_ROOM = "stock_count_room";
export const STOCK_COUNT_DUPLICATE = "stock_count_duplicate";

const isLive = (s: EntityState | undefined): s is EntityState & { cls: "editable" } =>
  s?.cls === "editable" && s.fields.deleted_at == null;

/** A session's status as stored; a row written without one is open (the column's default). */
function statusOf(s: EntityState): string {
  return typeof s.fields.status === "string" ? s.fields.status : "open";
}

/**
 * Contracts §104.1: a create counts a live storeroom of its own site while no other live session
 * of that storeroom is open; an update of a closed or cancelled session is refused.
 */
export const stockCountInvariant: Invariant = ({ op, current, lookup, scan }) => {
  if (op.kind === "update" || op.kind === "delete") {
    if (current?.cls === "editable" && statusOf(current) !== "open") return STOCK_COUNT_FINAL;
    return null;
  }
  if (op.kind !== "create") return null;
  const fields = entityFields(op.payload);
  const roomId = fields.storeroom_id;
  if (typeof roomId !== "string") return null;
  const room = lookup("storeroom", roomId);
  if (!isLive(room) || room.fields.site_id !== fields.site_id) return STOCK_COUNT_SITE;
  for (const s of scan("stock_count")) {
    if (!isLive(s) || s.entity_id === op.entity_id) continue;
    if (s.fields.storeroom_id === roomId && statusOf(s) === "open") return STOCK_COUNT_OPEN;
  }
  return null;
};

/** Contracts §104.2: a line on its session's site, of a part of that site or an org-wide one. */
export const stockCountLineInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  if (typeof fields.count_id !== "string") return null;
  const session = lookup("stock_count", fields.count_id);
  if (session?.cls !== "editable") return null;
  if (session.fields.site_id !== fields.site_id) return STOCK_COUNT_SITE;
  if (typeof fields.part_id === "string") {
    const part = lookup("part", fields.part_id);
    if (part?.cls === "editable" && part.fields.site_id != null) {
      if (part.fields.site_id !== session.fields.site_id) return STOCK_COUNT_LINE_PART;
    }
  }
  return null;
};

/**
 * Contracts §104.5: a `count` movement names an open session of its site and storeroom, and the
 * session has no other live `count` movement of the part. Only the append is judged; a retract
 * (a manager undoing one) copies its row.
 */
export const countMovementInvariant: Invariant = ({ op, lookup, scan }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  if (fields.reason !== "count" || typeof fields.count_id !== "string") return null;
  const session = lookup("stock_count", fields.count_id);
  if (session?.cls !== "editable") return null;
  if (session.fields.deleted_at != null || statusOf(session) !== "open") {
    return STOCK_COUNT_NOT_OPEN;
  }
  if (
    session.fields.site_id !== fields.site_id ||
    session.fields.storeroom_id !== fields.storeroom_id
  ) {
    return STOCK_COUNT_ROOM;
  }
  for (const m of scan("inventory_movement")) {
    if (m.cls !== "row" || m.entity_id === op.entity_id) continue;
    if (m.retracted_by !== null || m.fields.retracts != null) continue;
    if (m.fields.reason !== "count" || m.fields.count_id !== fields.count_id) continue;
    if (m.fields.part_id === fields.part_id) return STOCK_COUNT_DUPLICATE;
  }
  return null;
};
