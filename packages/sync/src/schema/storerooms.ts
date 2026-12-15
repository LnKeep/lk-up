// Several storerooms per site, transfers and valuation by storeroom (contracts §100), checked on the
// authority only (plan 5.2):
// - 100.1/100.2 storerooms: the default of a site is its live storeroom with the greatest id (the
//   one phones ≤ build 22 take), so a create must sort below it (`storeroom_above_default`); a
//   storeroom keeps its site (`storeroom_site_fixed`), a code unique among the site's live
//   storerooms (`storeroom_code_taken`), a location of its site (`storeroom_location_site`); the
//   default and a storeroom holding stock are never deleted (`storeroom_default`,
//   `storeroom_not_empty`);
// - 100.5 a part's limits in a storeroom (`part_storeroom_limits`): one live row per part and
//   storeroom, the storeroom of the row's site and the part of that site or org-wide;
// - 100.3 every new movement names a storeroom of its own site (`movement_storeroom_site`);
// - 100.4 transfers: the in half (+q) follows a live out half (−q) of the same `transfer_id`, part
//   and quantity in another storeroom; one of each per transfer; a site part's halves at its site;
//   a half is never retracted while its partner is live.

import { entityFields } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const STOREROOM_ABOVE_DEFAULT = "storeroom_above_default";
export const STOREROOM_SITE_FIXED = "storeroom_site_fixed";
export const STOREROOM_CODE_TAKEN = "storeroom_code_taken";
export const STOREROOM_LOCATION_SITE = "storeroom_location_site";
export const STOREROOM_DEFAULT = "storeroom_default";
export const STOREROOM_NOT_EMPTY = "storeroom_not_empty";
export const PART_STOREROOM_LIMITS_DUPLICATE = "part_storeroom_limits_duplicate";
export const PART_STOREROOM_LIMITS_SITE = "part_storeroom_limits_site";
export const MOVEMENT_STOREROOM_SITE = "movement_storeroom_site";
export const TRANSFER_UNPAIRED = "transfer_unpaired";
export const TRANSFER_MISMATCH = "transfer_mismatch";
export const TRANSFER_DUPLICATE = "transfer_duplicate";
export const TRANSFER_SITE_MISMATCH = "transfer_site_mismatch";
export const TRANSFER_PAIRED = "transfer_paired";

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isLive = (s: EntityState | undefined): s is EntityState & { cls: "editable" } =>
  s?.cls === "editable" && s.fields.deleted_at == null;

/** A movement that counts: neither a retract row nor one a retract cancelled. */
function isLiveMovement(s: EntityState): s is EntityState & { cls: "row" } {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** Whole numbers stay whole; fractions are rounded to six places against drift (as `stock.ts`). */
function tidy(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

/** The id of a site's default storeroom (its live storeroom with the greatest id), or null. */
export function defaultStoreroomId(scan: StateScan, siteId: string): string | null {
  let best: string | null = null;
  for (const s of scan("storeroom")) {
    if (!isLive(s) || s.fields.site_id !== siteId) continue;
    if (best === null || s.entity_id > best) best = s.entity_id;
  }
  return best;
}

/** A code as the storeroom rule compares it: trimmed, in any case. */
export function storeroomCodeKey(code: unknown): string | null {
  return typeof code === "string" && code.trim() !== "" ? code.trim().toUpperCase() : null;
}

/** The live stock of every part in one storeroom (part → quantity, zeros left out). */
export function storeroomStock(scan: StateScan, storeroomId: string): Map<string, number> {
  const sums = new Map<string, number>();
  for (const m of scan("inventory_movement")) {
    if (!isLiveMovement(m) || m.fields.storeroom_id !== storeroomId) continue;
    const part = str(m.fields.part_id);
    const delta = num(m.fields.delta);
    if (!part || delta === null) continue;
    sums.set(part, (sums.get(part) ?? 0) + delta);
  }
  for (const [part, qty] of sums) {
    const t = tidy(qty);
    if (t === 0) sums.delete(part);
    else sums.set(part, t);
  }
  return sums;
}

// ----- 100.1/100.2 storerooms -----

/**
 * A storeroom created at a site that already has one must sort below the site's default (the
 * greatest id): the default never changes, so old phones keep taking it. The site's first
 * storeroom (the server's keeper) is fine.
 */
export const storeroomOrderInvariant: Invariant = ({ op, scan }) => {
  if (op.kind !== "create") return null;
  const site = str(entityFields(op.payload).site_id);
  if (!site) return null;
  const def = defaultStoreroomId(scan, site);
  return def !== null && op.entity_id > def ? STOREROOM_ABOVE_DEFAULT : null;
};

/** A storeroom never moves to another site (its movements and limits are that site's). */
export const storeroomSiteFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable") return null;
  const fields = entityFields(op.payload);
  if (!("site_id" in fields)) return null;
  return fields.site_id === current.fields.site_id ? null : STOREROOM_SITE_FIXED;
};

/** A code unique among the live storerooms of the site, compared trimmed in any case. */
export const storeroomCodeInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("code" in fields)) return null;
  const key = storeroomCodeKey(fields.code);
  if (key === null) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const site = "site_id" in fields ? fields.site_id : now.site_id;
  for (const s of scan("storeroom")) {
    if (!isLive(s) || s.entity_id === op.entity_id || s.fields.site_id !== site) continue;
    if (storeroomCodeKey(s.fields.code) === key) return STOREROOM_CODE_TAKEN;
  }
  return null;
};

/** The storeroom's location, when it names one, is a live location of the storeroom's site. */
export const storeroomLocationInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("location_id" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const locationId = "location_id" in fields ? fields.location_id : now.location_id;
  if (locationId == null) return null;
  const site = "site_id" in fields ? fields.site_id : now.site_id;
  const location = typeof locationId === "string" ? lookup("location", locationId) : undefined;
  return isLive(location) && location.fields.site_id === site ? null : STOREROOM_LOCATION_SITE;
};

/** The default storeroom and a storeroom holding stock are never deleted (contracts §100.2). */
export const storeroomDeleteInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "delete" || !isLive(current)) return null;
  const site = str(current.fields.site_id);
  if (site && defaultStoreroomId(scan, site) === op.entity_id) return STOREROOM_DEFAULT;
  return storeroomStock(scan, op.entity_id).size > 0 ? STOREROOM_NOT_EMPTY : null;
};

// ----- 100.5 a part's limits in a storeroom -----

/** One live `part_storeroom_limits` row per `(part_id, storeroom_id)`. */
export const partStoreroomLimitsDuplicateInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("part_id" in fields) && !("storeroom_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const partId = "part_id" in fields ? fields.part_id : now.part_id;
  const roomId = "storeroom_id" in fields ? fields.storeroom_id : now.storeroom_id;
  for (const s of scan("part_storeroom_limits")) {
    if (!isLive(s) || s.entity_id === op.entity_id) continue;
    if (s.fields.part_id === partId && s.fields.storeroom_id === roomId) {
      return PART_STOREROOM_LIMITS_DUPLICATE;
    }
  }
  return null;
};

/** The row's storeroom is of the row's site, and its part of that site or org-wide. */
export const partStoreroomLimitsSiteInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("part_id" in fields) && !("storeroom_id" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const site = "site_id" in fields ? fields.site_id : now.site_id;
  const roomId = "storeroom_id" in fields ? fields.storeroom_id : now.storeroom_id;
  const partId = "part_id" in fields ? fields.part_id : now.part_id;
  const room = typeof roomId === "string" ? lookup("storeroom", roomId) : undefined;
  if (room?.cls === "editable" && room.fields.site_id !== site) return PART_STOREROOM_LIMITS_SITE;
  const part = typeof partId === "string" ? lookup("part", partId) : undefined;
  if (part?.cls === "editable" && part.fields.site_id != null && part.fields.site_id !== site) {
    return PART_STOREROOM_LIMITS_SITE;
  }
  return null;
};

// ----- 100.3 / 100.4 movements and transfers -----

/** A new movement names a storeroom of its own site (a retract copies its row: not judged). */
export const movementStoreroomSiteInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "append") return null;
  const fields = entityFields(op.payload);
  const roomId = str(fields.storeroom_id);
  if (!roomId) return null;
  const room = lookup("storeroom", roomId);
  // An unknown storeroom is the foreign-key invariant's (`fk_missing: storeroom_id`).
  if (room?.cls !== "editable") return null;
  return room.fields.site_id === fields.site_id ? null : MOVEMENT_STOREROOM_SITE;
};

/** The live halves of one transfer: the out half (delta < 0) and the in half (delta > 0). */
export function transferHalves(
  scan: StateScan,
  transferId: string,
  except?: string,
): { out: EntityState | null; in: EntityState | null } {
  let out: EntityState | null = null;
  let into: EntityState | null = null;
  for (const m of scan("inventory_movement")) {
    if (!isLiveMovement(m) || m.entity_id === except) continue;
    if (m.fields.reason !== "transfer" || m.fields.transfer_id !== transferId) continue;
    const delta = num(m.fields.delta) ?? 0;
    if (delta < 0) out = out ?? m;
    else into = into ?? m;
  }
  return { out, in: into };
}

/** Both halves of a site part at its site; an org-wide part's at any sites. */
function transferSiteOk(lookup: StateLookup, partId: string | null, siteId: unknown): boolean {
  if (!partId) return true;
  const part = lookup("part", partId);
  if (part?.cls !== "editable" || part.fields.site_id == null) return true;
  return part.fields.site_id === siteId;
}

/**
 * Contracts §100.4: the halves of a transfer. An out half (−q) is fine alone and unique per
 * transfer; an in half (+q) needs the live out half of its transfer already in state, with the
 * same part and exactly −its quantity, in another storeroom, and is unique per transfer. A retract
 * of a half is refused while its partner is live (undo a transfer by a transfer back).
 */
export const transferInvariant: Invariant = ({ op, scan, lookup }) => {
  const fields = entityFields(op.payload);
  if (op.kind === "retract") {
    const targetId = str(fields.retracts);
    const target = targetId ? lookup("inventory_movement", targetId) : undefined;
    if (target?.cls !== "row" || target.fields.reason !== "transfer") return null;
    const transferId = str(target.fields.transfer_id);
    if (!transferId) return null;
    const halves = transferHalves(scan, transferId, target.entity_id);
    return halves.out || halves.in ? TRANSFER_PAIRED : null;
  }
  if (op.kind !== "append" || fields.reason !== "transfer") return null;
  const transferId = str(fields.transfer_id);
  const delta = num(fields.delta);
  if (!transferId || delta === null) return TRANSFER_MISMATCH;
  const partId = str(fields.part_id);
  if (!transferSiteOk(lookup, partId, fields.site_id)) return TRANSFER_SITE_MISMATCH;
  const halves = transferHalves(scan, transferId);
  if (delta < 0) return halves.out ? TRANSFER_DUPLICATE : null;
  if (halves.in) return TRANSFER_DUPLICATE;
  const out = halves.out;
  if (out?.cls !== "row") return TRANSFER_UNPAIRED;
  if (out.fields.part_id !== partId) return TRANSFER_MISMATCH;
  if (out.fields.storeroom_id === fields.storeroom_id) return TRANSFER_MISMATCH;
  if (tidy((num(out.fields.delta) ?? 0) + delta) !== 0) return TRANSFER_MISMATCH;
  return null;
};
