// Parts tidy-up (contracts §94), checked on the authority only (plan 5.2), and the merge planner the
// web runs on its replica:
// - 94.1 an org-wide part's limits at a site (`part_site_limits`): one live row per part and site
//   (`part_site_limits_duplicate`), only for an org-wide part (`part_site_limits_not_shared`), the
//   maximum never below the minimum (`part_max_below_min`, the part's own rule);
// - 94.2 a part merged into another (`part.merged_into_id`): the kept part is a live part that is
//   not itself merged and not the part (`part_merge_invalid`). The merge itself is plain ops —
//   history is never rewritten: the duplicate is marked, every compatibility row, component and
//   site limit is re-pointed (or folded into the kept part's), its stock moves by one pair of
//   adjustment movements per storeroom (the duplicate's −S, the kept part's +S), then the
//   duplicate is soft-deleted; an asset template's bill of materials (§85, §96.1) names the kept
//   part instead (one update per template, the quantities added when both are on it). `planPartMerge` builds those ops in `writeMany` chunks of at most
//   `PART_MERGE_CHUNK` ops; planning again on the result plans nothing (an interrupted merge is
//   finished by planning it again, a late movement of a merged part moved by another pair).
// - 109.7 the duplicate's vendor offers (§101) are re-pointed, or folded into the kept part's offer
//   of the same vendor and scope (its empty fields filled), an offer of a removed vendor deleted;
//   what its reservations (§105) still hold moves as a new reservation of the kept part (a
//   reservation's part never changes), the duplicate's rows deleted.

import {
  limitsAt,
  limitsDiffer,
  type ReorderPart,
  type ReservationMovement,
  type ReservationRef,
  reservationLines,
  siteLimitsIndex,
} from "@lkup/schema";
import type { LocalWrite } from "../client.ts";
import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";
import { partCodeKey } from "./parts.ts";

type Fields = Readonly<Record<string, unknown>>;

export const PART_SITE_LIMITS_DUPLICATE = "part_site_limits_duplicate";
export const PART_SITE_LIMITS_NOT_SHARED = "part_site_limits_not_shared";
export const PART_MERGE_INVALID = "part_merge_invalid";

/** At most this many ops in one `writeMany` of a merge (contracts §94.2). */
export const PART_MERGE_CHUNK = 25;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isLive = (s: EntityState | undefined): s is EntityState & { cls: "editable" } =>
  s?.cls === "editable" && s.fields.deleted_at == null;

/** A movement that counts: neither a retract row nor one a retract cancelled. */
function isLiveMovement(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

// ----- 94.1 the limits of an org-wide part at a site -----

/**
 * One live `part_site_limits` row per `(part_id, site_id)`: a create or an update that would leave
 * a second one is refused `part_site_limits_duplicate` (two managers setting B's limits offline:
 * the second edits the first's row instead, after a sync).
 */
export const partSiteLimitsDuplicateInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("part_id" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const partId = "part_id" in fields ? fields.part_id : now.part_id;
  const siteId = "site_id" in fields ? fields.site_id : now.site_id;
  for (const s of scan("part_site_limits")) {
    if (!isLive(s) || s.entity_id === op.entity_id) continue;
    if (s.fields.part_id === partId && s.fields.site_id === siteId) {
      return PART_SITE_LIMITS_DUPLICATE;
    }
  }
  return null;
};

/**
 * Site limits are for an org-wide part only (contracts §94.1): a site's part holds its limits
 * itself. Judged when the op names the part (a create, or an update of `part_id`).
 */
export const partSiteLimitsSharedInvariant: Invariant = ({ op, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const partId = entityFields(op.payload).part_id;
  if (typeof partId !== "string") return null;
  const part = lookup("part", partId);
  return part?.cls === "editable" && part.fields.site_id != null
    ? PART_SITE_LIMITS_NOT_SHARED
    : null;
};

// ----- 94.2 merging -----

/**
 * `merged_into_id` names a live part other than this one that is not merged itself (no chains
 * are started: a part merged into P-0042 is never the kept part of another merge), else
 * `part_merge_invalid`. Null (undoing an unfinished merge) is always fine.
 */
export const partMergeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const target = fields.merged_into_id;
  if (target === undefined || target === null) {
    // a live part merged into this one cannot be merged anywhere: checked from the other side
    return null;
  }
  if (typeof target !== "string" || target === op.entity_id) return PART_MERGE_INVALID;
  const kept = lookup("part", target);
  if (!isLive(kept) || kept.fields.merged_into_id != null) return PART_MERGE_INVALID;
  if (current?.cls === "editable" && current.fields.deleted_at != null) return PART_MERGE_INVALID;
  return null;
};

/** Whether a part is merged into another (its code then no longer blocks across scopes). */
export function isMergedPart(s: EntityState): boolean {
  return s.cls === "editable" && typeof s.fields.merged_into_id === "string";
}

export type PartMergeBlocker =
  | { code: "not_found"; part_id: string }
  | { code: "same_part" }
  | { code: "kept_merged" }
  | { code: "merged_elsewhere"; part_id: string }
  | { code: "unit_mismatch"; part_id: string; unit: string; kept_unit: string }
  | { code: "code_taken"; part_code: string };

/** One storeroom the merge moves stock in: the stock there before and what moves. */
export interface PartMergeStock {
  site_id: string;
  storeroom_id: string;
  /** The kept part's stock there before the merge. */
  kept: number;
  /** The duplicates' stock there before the merge (what moves to the kept part). */
  moved: number;
}

export interface PartMergePlan {
  blockers: PartMergeBlocker[];
  /** The kept part becomes org-wide (a duplicate is org-wide or of another site). */
  makesShared: boolean;
  /** The sites the merge writes at, sorted; `null` stands for the organization (org-wide rows). */
  sites: Array<string | null>;
  stock: PartMergeStock[];
  counts: {
    compatibility: number;
    components: number;
    limits: number;
    movements: number;
    /** Asset templates whose bill of materials is re-pointed (contracts §96.1). */
    templates: number;
    /** Vendor offers re-pointed, folded or removed (contracts §109.7). */
    offers: number;
    /** Reservation lines moved or released (contracts §109.7). */
    reservations: number;
  };
  /** The ops, in order, at most `PART_MERGE_CHUNK` per `writeMany`; a pair never split. */
  chunks: LocalWrite[][];
}

export interface PartMergeInput {
  keptId: string;
  duplicateIds: readonly string[];
  scan: StateScan;
  /** The movement notes; English by default (the web passes its translations). */
  notes?: { into(kept: string): string; from(duplicate: string): string };
}

/** Whole numbers stay whole; fractions are rounded to six places against drift. */
function tidy(n: number): number {
  const r = Math.round(n * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

const unitKey = (u: unknown) =>
  (typeof u === "string" && u.trim() !== "" ? u : "pc").trim().toLowerCase();

const label = (s: EntityState) => str(s.fields.code) ?? str(s.fields.name) ?? s.entity_id;

const ownLimits = (s: EntityState): ReorderPart => ({
  min_qty: num(s.fields.min_qty),
  max_qty: num(s.fields.max_qty),
});

/**
 * An asset template's bill of materials with every duplicate's line naming the kept part (contracts
 * §96.1): lines of the same part become one at the first one's place, their quantities added; the
 * other lines are kept as they are, in order.
 */
export function mergeBomLines(
  bom: ReadonlyArray<Record<string, unknown>>,
  keptId: string,
  duplicateIds: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const at = new Map<string, number>();
  for (const line of bom) {
    if (line === null || typeof line !== "object") continue;
    const raw = String(line.part_id);
    const partId = duplicateIds.has(raw) ? keptId : raw;
    const i = at.get(partId);
    if (i === undefined) {
      at.set(partId, out.length);
      out.push({ ...line, part_id: partId });
      continue;
    }
    const prev = out[i] as Record<string, unknown>;
    out[i] = { ...prev, qty: tidy((num(prev.qty) ?? 0) + (num(line.qty) ?? 0)) };
  }
  return out;
}

/**
 * The ops that merge `duplicateIds` into `keptId` on the state `scan` reads (contracts §94.2), or
 * the reasons it cannot. Order: the duplicates marked `merged_into_id` (and the kept part made
 * org-wide when a duplicate is org-wide or of another site — after the marks, so a duplicate's
 * code no longer blocks it); the site limits a duplicate held that the kept part does not (moved
 * or created, so every site keeps its minimum and maximum); compatibility rows re-pointed, or
 * folded into the kept part's row for the same machine (a BOM quantity kept when the kept row has
 * none); components re-pointed; the bill of materials of every live asset template naming a
 * duplicate re-pointed in one update per template (contracts §96.1: when the kept part is on it too,
 * or several duplicates are, the lines become one with the quantities added, at the first line's
 * place); per storeroom with stock, the duplicate's −S and the kept part's
 * +S adjustments; last the duplicates soft-deleted. A part already merged into the kept one is
 * finished, not refused.
 */
export function planPartMerge(input: PartMergeInput): PartMergePlan {
  const { keptId, scan } = input;
  const notes = input.notes ?? {
    into: (k: string) => `Merged into ${k}`,
    from: (d: string) => `Merged from ${d}`,
  };
  const parts = new Map<string, EntityState>();
  for (const s of scan("part")) if (s.cls === "editable") parts.set(s.entity_id, s);
  const blockers: PartMergeBlocker[] = [];
  const kept = parts.get(keptId);
  const dupIds = [...new Set(input.duplicateIds)].filter((id) => id !== keptId);
  const empty: PartMergePlan = {
    blockers,
    makesShared: false,
    sites: [],
    stock: [],
    counts: {
      compatibility: 0,
      components: 0,
      limits: 0,
      movements: 0,
      templates: 0,
      offers: 0,
      reservations: 0,
    },
    chunks: [],
  };
  if (input.duplicateIds.includes(keptId)) blockers.push({ code: "same_part" });
  if (!isLive(kept)) {
    blockers.push({ code: "not_found", part_id: keptId });
    return empty;
  }
  if (kept.fields.merged_into_id != null) blockers.push({ code: "kept_merged" });
  const dups: EntityState[] = [];
  for (const id of dupIds) {
    const d = parts.get(id);
    if (!d) {
      blockers.push({ code: "not_found", part_id: id });
      continue;
    }
    const into = d.fields.merged_into_id;
    // a deleted part is a duplicate only when it was merged into the kept one (a late movement)
    if (d.fields.deleted_at != null && into !== keptId) {
      blockers.push({ code: "not_found", part_id: id });
      continue;
    }
    if (into != null && into !== keptId) {
      blockers.push({ code: "merged_elsewhere", part_id: id });
      continue;
    }
    if (unitKey(d.fields.unit) !== unitKey(kept.fields.unit)) {
      blockers.push({
        code: "unit_mismatch",
        part_id: id,
        unit: String(d.fields.unit ?? "pc"),
        kept_unit: String(kept.fields.unit ?? "pc"),
      });
      continue;
    }
    dups.push(d);
  }
  const keptSite = str(kept.fields.site_id);
  const dupIdSet = new Set(dups.map((d) => d.entity_id));

  // Where each duplicate is used: its site, or for an org-wide one every site it has rows at.
  const movements = [...scan("inventory_movement")].filter(
    (m) => m.cls === "row" && dupIdSet.has(String(m.fields.part_id)),
  );
  const keptMovements = [...scan("inventory_movement")].filter(
    (m) => m.cls === "row" && m.fields.part_id === keptId,
  );
  const compat = [...scan("part_compatibility")].filter(isLive);
  const limits = [...scan("part_site_limits")].filter(isLive);
  const components = [...scan("component_instance")].filter(
    (c) => isLive(c) && dupIdSet.has(String(c.fields.part_id)),
  );
  const dupSites = new Set<string>();
  let dupOrgWide = false;
  for (const d of dups) {
    const s = str(d.fields.site_id);
    if (s === null) dupOrgWide = true;
    else dupSites.add(s);
  }
  const makesShared =
    keptSite !== null && (dupOrgWide || [...dupSites].some((s) => s !== keptSite));
  if (makesShared) {
    const key = partCodeKey(kept.fields.code);
    if (key !== null) {
      for (const p of parts.values()) {
        if (p.entity_id === keptId || dupIdSet.has(p.entity_id) || isMergedPart(p)) continue;
        if (partCodeKey(p.fields.code) === key) {
          blockers.push({ code: "code_taken", part_code: String(kept.fields.code) });
          break;
        }
      }
    }
  }
  if (blockers.length > 0) return empty;

  const ops: LocalWrite[][] = [];
  const sites = new Set<string | null>();
  const counts = {
    compatibility: 0,
    components: 0,
    limits: 0,
    movements: 0,
    templates: 0,
    offers: 0,
    reservations: 0,
  };
  const keptShared = keptSite === null || makesShared;

  // 1. Mark the duplicates, then make the kept part org-wide if it must be.
  const marks: LocalWrite[] = [];
  for (const d of dups) {
    if (d.fields.merged_into_id === keptId) continue;
    marks.push({
      entity: "part",
      entity_id: d.entity_id,
      kind: "update",
      payload: { merged_into_id: keptId },
    });
    sites.add(str(d.fields.site_id));
  }
  if (makesShared) {
    marks.push({ entity: "part", entity_id: keptId, kind: "update", payload: { site_id: null } });
    sites.add(keptSite);
    sites.add(null);
  }

  // 2. Site limits: every site a duplicate is used at keeps the minimum and maximum it had there.
  const limitOps: LocalWrite[] = [];
  if (keptShared) {
    const index = siteLimitsIndex(
      limits.map((r) => ({
        part_id: String(r.fields.part_id),
        site_id: String(r.fields.site_id),
        min_qty: num(r.fields.min_qty),
        max_qty: num(r.fields.max_qty),
      })),
    );
    const keptHas = new Set(
      limits.filter((r) => r.fields.part_id === keptId).map((r) => String(r.fields.site_id)),
    );
    const keptDefaults = ownLimits(kept);
    for (const d of dups) {
      // a merged and deleted duplicate (a late movement) took its limits along already
      if (d.fields.deleted_at != null) continue;
      const dSite = str(d.fields.site_id);
      const usedAt = new Set<string>();
      if (dSite !== null) usedAt.add(dSite);
      else {
        for (const m of movements) {
          if (m.fields.part_id === d.entity_id && isLiveMovement(m))
            usedAt.add(String(m.fields.site_id));
        }
        for (const c of compat)
          if (c.fields.part_id === d.entity_id) usedAt.add(String(c.fields.site_id));
        for (const r of limits)
          if (r.fields.part_id === d.entity_id) usedAt.add(String(r.fields.site_id));
      }
      const own = new Map(
        limits
          .filter((r) => r.fields.part_id === d.entity_id)
          .map((r) => [String(r.fields.site_id), r]),
      );
      for (const site of [...usedAt].sort()) {
        const want = limitsAt({ id: d.entity_id, site_id: dSite, ...ownLimits(d) }, site, index);
        const row = own.get(site);
        if (!keptHas.has(site) && site !== keptSite && limitsDiffer(want, keptDefaults)) {
          keptHas.add(site);
          sites.add(site);
          counts.limits++;
          limitOps.push(
            row
              ? {
                  entity: "part_site_limits",
                  entity_id: row.entity_id,
                  kind: "update",
                  payload: { part_id: keptId, min_qty: want.min_qty, max_qty: want.max_qty },
                }
              : {
                  entity: "part_site_limits",
                  kind: "create",
                  payload: {
                    site_id: site,
                    part_id: keptId,
                    min_qty: want.min_qty,
                    max_qty: want.max_qty,
                  },
                },
          );
          own.delete(site);
        }
      }
      // whatever the duplicate still holds goes with it
      for (const row of own.values()) {
        sites.add(String(row.fields.site_id));
        counts.limits++;
        limitOps.push({
          entity: "part_site_limits",
          entity_id: row.entity_id,
          kind: "delete",
          payload: {},
        });
      }
    }
  } else {
    for (const r of limits) {
      if (!dupIdSet.has(String(r.fields.part_id))) continue;
      sites.add(String(r.fields.site_id));
      counts.limits++;
      limitOps.push({
        entity: "part_site_limits",
        entity_id: r.entity_id,
        kind: "delete",
        payload: {},
      });
    }
  }

  // 2b. Contracts §100.5: a duplicate's limits in a storeroom go to the kept part where it has
  // none there, and are removed where it has its own.
  const roomLimits = [...scan("part_storeroom_limits")].filter(isLive);
  const keptRooms = new Set(
    roomLimits.filter((r) => r.fields.part_id === keptId).map((r) => String(r.fields.storeroom_id)),
  );
  for (const r of roomLimits) {
    if (!dupIdSet.has(String(r.fields.part_id))) continue;
    const room = String(r.fields.storeroom_id);
    sites.add(String(r.fields.site_id));
    counts.limits++;
    if (keptRooms.has(room)) {
      limitOps.push({
        entity: "part_storeroom_limits",
        entity_id: r.entity_id,
        kind: "delete",
        payload: {},
      });
    } else {
      keptRooms.add(room);
      limitOps.push({
        entity: "part_storeroom_limits",
        entity_id: r.entity_id,
        kind: "update",
        payload: { part_id: keptId },
      });
    }
  }

  // 2c. Contracts §109.7: the duplicates' vendor offers.
  const offerOps = planOfferMoves(scan, keptId, dupIdSet, sites, counts);

  // 2d. Contracts §109.7: what the duplicates' reservations still hold, as the kept part's.
  const reservationUnits = planReservationMoves(scan, keptId, dups, notes, label, sites, counts);

  // 3. Compatibility rows: re-pointed, or folded into the kept part's row for that machine.
  const compatOps: LocalWrite[] = [];
  const keptByAsset = new Map<string, { id: string; qty: number | null }>();
  for (const c of compat) {
    if (c.fields.part_id === keptId) {
      keptByAsset.set(String(c.fields.asset_id), { id: c.entity_id, qty: num(c.fields.qty) });
    }
  }
  for (const c of compat) {
    if (!dupIdSet.has(String(c.fields.part_id))) continue;
    const asset = String(c.fields.asset_id);
    const qty = num(c.fields.qty);
    sites.add(String(c.fields.site_id));
    counts.compatibility++;
    const there = keptByAsset.get(asset);
    if (there) {
      compatOps.push({
        entity: "part_compatibility",
        entity_id: c.entity_id,
        kind: "delete",
        payload: {},
      });
      if (there.qty === null && qty !== null) {
        compatOps.push({
          entity: "part_compatibility",
          entity_id: there.id,
          kind: "update",
          payload: { qty },
        });
        there.qty = qty;
      }
    } else {
      compatOps.push({
        entity: "part_compatibility",
        entity_id: c.entity_id,
        kind: "update",
        payload: { part_id: keptId },
      });
      keptByAsset.set(asset, { id: c.entity_id, qty });
    }
  }

  // 4. Components: the catalog part of an instance.
  const componentOps: LocalWrite[] = components.map((c) => {
    sites.add(str(c.fields.site_id));
    counts.components++;
    return {
      entity: "component_instance",
      entity_id: c.entity_id,
      kind: "update",
      payload: { part_id: keptId },
    };
  });

  // 4b. Asset templates (contracts §96.1): one update per template, the lines folded into one.
  const templateOps: LocalWrite[] = [];
  for (const t of scan("asset_template")) {
    if (!isLive(t) || !Array.isArray(t.fields.bom)) continue;
    const bom = t.fields.bom as ReadonlyArray<Record<string, unknown>>;
    if (!bom.some((l) => dupIdSet.has(String(l?.part_id)))) continue;
    const next = mergeBomLines(bom, keptId, dupIdSet);
    sites.add(str(t.fields.site_id));
    counts.templates++;
    templateOps.push({
      entity: "asset_template",
      entity_id: t.entity_id,
      kind: "update",
      payload: { bom: next },
    });
  }

  // 5. Stock: per duplicate and storeroom, a pair of adjustments.
  const stockBy = new Map<string, PartMergeStock>();
  const roomOf = (m: EntityState) => String(m.fields.storeroom_id);
  for (const m of keptMovements) {
    if (!isLiveMovement(m)) continue;
    const key = roomOf(m);
    const row = stockBy.get(key) ?? {
      site_id: String(m.fields.site_id),
      storeroom_id: key,
      kept: 0,
      moved: 0,
    };
    row.kept = tidy(row.kept + (num(m.fields.delta) ?? 0));
    stockBy.set(key, row);
  }
  const pairs: LocalWrite[][] = [];
  for (const d of dups) {
    const byRoom = new Map<string, { site: string; qty: number }>();
    for (const m of movements) {
      if (m.fields.part_id !== d.entity_id || !isLiveMovement(m)) continue;
      const key = roomOf(m);
      const cur = byRoom.get(key) ?? { site: String(m.fields.site_id), qty: 0 };
      cur.qty = tidy(cur.qty + (num(m.fields.delta) ?? 0));
      byRoom.set(key, cur);
    }
    const cost = num(d.fields.unit_cost);
    for (const [room, { site, qty }] of [...byRoom].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const row = stockBy.get(room) ?? { site_id: site, storeroom_id: room, kept: 0, moved: 0 };
      row.moved = tidy(row.moved + qty);
      stockBy.set(room, row);
      if (qty === 0) continue;
      sites.add(site);
      counts.movements += 2;
      const base = { site_id: site, storeroom_id: room, reason: "adjustment" as const };
      const withCost = cost === null ? {} : { unit_cost_at: cost };
      pairs.push([
        {
          entity: "inventory_movement",
          kind: "append",
          payload: {
            ...base,
            part_id: d.entity_id,
            delta: -qty,
            note: notes.into(label(kept)),
            ...withCost,
          },
        },
        {
          entity: "inventory_movement",
          kind: "append",
          payload: {
            ...base,
            part_id: keptId,
            delta: qty,
            note: notes.from(label(d)),
            ...withCost,
          },
        },
      ]);
    }
  }

  // 6. The duplicates go, «Merged into P-0042».
  const deletes: LocalWrite[] = dups
    .filter((d) => d.fields.deleted_at == null)
    .map((d) => ({ entity: "part", entity_id: d.entity_id, kind: "delete", payload: {} }));

  // Chunks: the marks first, then everything else in order, a pair never split.
  const units: LocalWrite[][] = [
    ...marks.map((w) => [w]),
    ...limitOps.map((w) => [w]),
    ...offerOps.map((w) => [w]),
    ...reservationUnits,
    ...compatOps.map((w) => [w]),
    ...componentOps.map((w) => [w]),
    ...templateOps.map((w) => [w]),
    ...pairs,
    ...deletes.map((w) => [w]),
  ];
  let chunk: LocalWrite[] = [];
  for (const unit of units) {
    if (chunk.length + unit.length > PART_MERGE_CHUNK) {
      ops.push(chunk);
      chunk = [];
    }
    chunk.push(...unit);
  }
  if (chunk.length > 0) ops.push(chunk);

  return {
    blockers,
    makesShared,
    sites: [...sites].sort((a, b) => (a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)),
    stock: [...stockBy.values()]
      .filter((s) => s.moved !== 0 || s.kept !== 0)
      .sort((a, b) => (a.site_id < b.site_id ? -1 : a.site_id > b.site_id ? 1 : 0)),
    counts,
    chunks: ops,
  };
}

const OFFER_FILLS = ["vendor_part_no", "unit_price", "lead_time_days", "min_order_qty"] as const;

/**
 * The duplicates' live vendor offers (contracts §109.7): an offer of a vendor that is not live is
 * deleted (it counts for nothing and could not be re-pointed); one whose vendor and scope the kept
 * part already has an offer for is deleted, its non-empty fields filling the kept offer's empty
 * ones (one update); any other is re-pointed, unmarked as preferred when the kept part already has
 * a preferred offer in that scope (the kept part's wins).
 */
function planOfferMoves(
  scan: StateScan,
  keptId: string,
  dupIds: ReadonlySet<string>,
  sites: Set<string | null>,
  counts: { offers: number },
): LocalWrite[] {
  const offers = [...scan("vendor_part")].filter(isLive);
  const mine = offers.filter((o) => dupIds.has(String(o.fields.part_id)));
  if (mine.length === 0) return [];
  const vendors = new Map<string, EntityState>();
  for (const v of scan("vendor")) vendors.set(v.entity_id, v);
  const key = (o: EntityState) => `${o.fields.vendor_id}|${str(o.fields.site_id) ?? ""}`;
  const scopeKey = (o: EntityState) => str(o.fields.site_id) ?? "";
  // the kept part's offers by vendor and scope, with the fields a fold may fill
  const kept = new Map<string, { id: string; fields: Record<string, unknown> }>();
  const preferred = new Set<string>();
  for (const o of offers) {
    if (o.fields.part_id !== keptId) continue;
    kept.set(key(o), { id: o.entity_id, fields: { ...o.fields } });
    // an offer of a removed vendor holds no preferred place (contracts §101 As built)
    if (o.fields.preferred === true && isLive(vendors.get(String(o.fields.vendor_id))))
      preferred.add(scopeKey(o));
  }
  const ops: LocalWrite[] = [];
  const fills = new Map<string, Record<string, unknown>>();
  for (const o of [...mine].sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1))) {
    sites.add(str(o.fields.site_id));
    counts.offers++;
    const vendor = vendors.get(String(o.fields.vendor_id));
    if (!isLive(vendor)) {
      ops.push({ entity: "vendor_part", entity_id: o.entity_id, kind: "delete", payload: {} });
      continue;
    }
    const there = kept.get(key(o));
    if (there) {
      const patch = fills.get(there.id) ?? {};
      for (const f of OFFER_FILLS) {
        const v = o.fields[f];
        if ((there.fields[f] ?? null) === null && v !== null && v !== undefined && v !== "") {
          there.fields[f] = v;
          patch[f] = v;
        }
      }
      if (Object.keys(patch).length > 0) fills.set(there.id, patch);
      ops.push({ entity: "vendor_part", entity_id: o.entity_id, kind: "delete", payload: {} });
      continue;
    }
    const payload: Record<string, unknown> = { part_id: keptId };
    if (o.fields.preferred === true) {
      if (preferred.has(scopeKey(o))) payload.preferred = false;
      else preferred.add(scopeKey(o));
    }
    kept.set(key(o), { id: o.entity_id, fields: { ...o.fields, ...payload } });
    ops.push({ entity: "vendor_part", entity_id: o.entity_id, kind: "update", payload });
  }
  // the fills after the deletes of the folded offers (the kept offer stays as it was otherwise)
  for (const [id, payload] of fills) {
    ops.push({ entity: "vendor_part", entity_id: id, kind: "update", payload });
  }
  return ops;
}

/**
 * What the duplicates' reservations still hold, moved to the kept part (contracts §109.7). A
 * reservation's part never changes (`reservation_fixed`), so per line (work order, duplicate,
 * storeroom) with live rows: `rest = max(0, reserved − max(0, issued))` regardless of the work
 * order's status; when it is above zero and the work order and storeroom are live, a create of the
 * kept part with `rest` plus what the kept part's own line is issued beyond its reservation (so its
 * hold grows by exactly `rest`), then the duplicate's rows deleted — one unit, never split.
 */
function planReservationMoves(
  scan: StateScan,
  keptId: string,
  dups: readonly EntityState[],
  notes: { from(duplicate: string): string },
  labelOf: (s: EntityState) => string,
  sites: Set<string | null>,
  counts: { reservations: number },
): LocalWrite[][] {
  const partIds = new Set([keptId, ...dups.map((d) => d.entity_id)]);
  const rowStates = [...scan("part_reservation")].filter(
    (r) => isLive(r) && partIds.has(String(r.fields.part_id)),
  );
  if (!rowStates.some((r) => r.fields.part_id !== keptId)) return [];
  const rows: ReservationRef[] = rowStates.map((r) => ({
    id: r.entity_id,
    work_order_id: String(r.fields.work_order_id),
    part_id: String(r.fields.part_id),
    storeroom_id: String(r.fields.storeroom_id),
    qty: num(r.fields.qty) ?? Number.NaN,
  }));
  const rowById = new Map(rowStates.map((r) => [r.entity_id, r]));
  const movements: ReservationMovement[] = [];
  for (const m of scan("inventory_movement")) {
    if (!isLiveMovement(m) || !partIds.has(String(m.fields.part_id))) continue;
    const delta = num(m.fields.delta);
    if (delta === null) continue;
    movements.push({
      part_id: String(m.fields.part_id),
      storeroom_id: String(m.fields.storeroom_id),
      delta,
      reason: String(m.fields.reason ?? ""),
      work_order_id: str(m.fields.work_order_id),
    });
  }
  // status-independent: what each line would hold were its work order open
  const lines = reservationLines(rows, movements, () => ({ status: "open" }));
  const keptLine = new Map<string, { reserved: number; issued: number }>();
  for (const l of lines) {
    if (l.part_id === keptId) {
      keptLine.set(`${l.work_order_id}|${l.storeroom_id}`, {
        reserved: l.reserved,
        issued: Math.max(0, l.issued),
      });
    }
  }
  // issues of the kept part to a work order it has no reservation row for
  const issuedKept = new Map<string, number>();
  for (const m of movements) {
    if (m.part_id !== keptId || !m.work_order_id) continue;
    if (m.reason !== "consumption" && m.reason !== "return") continue;
    const k = `${m.work_order_id}|${m.storeroom_id}`;
    issuedKept.set(k, (issuedKept.get(k) ?? 0) - m.delta);
  }
  const liveIds = (entity: string) => {
    const out = new Set<string>();
    for (const s of scan(entity)) if (isLive(s)) out.add(s.entity_id);
    return out;
  };
  const workOrders = liveIds("work_order");
  const rooms = liveIds("storeroom");
  const dupById = new Map(dups.map((d) => [d.entity_id, d]));
  const units: LocalWrite[][] = [];
  const ordered = lines
    .filter((l) => l.part_id !== keptId)
    .sort((a, b) =>
      a.work_order_id !== b.work_order_id
        ? a.work_order_id < b.work_order_id
          ? -1
          : 1
        : a.part_id !== b.part_id
          ? a.part_id < b.part_id
            ? -1
            : 1
          : a.storeroom_id < b.storeroom_id
            ? -1
            : 1,
    );
  for (const l of ordered) {
    const first = rowById.get(l.rows[0] ?? "");
    if (!first) continue;
    const site = String(first.fields.site_id);
    sites.add(site);
    counts.reservations++;
    const unit: LocalWrite[] = [];
    const k = `${l.work_order_id}|${l.storeroom_id}`;
    if (l.held > 0 && workOrders.has(l.work_order_id) && rooms.has(l.storeroom_id)) {
      const own = keptLine.get(k) ?? {
        reserved: 0,
        issued: Math.max(0, tidy(issuedKept.get(k) ?? 0)),
      };
      const qty = tidy(l.held + Math.max(0, own.issued - own.reserved));
      keptLine.set(k, { reserved: tidy(own.reserved + qty), issued: own.issued });
      const dup = dupById.get(l.part_id);
      const note = str(first.fields.note) ?? (dup ? notes.from(labelOf(dup)) : null);
      unit.push({
        entity: "part_reservation",
        kind: "create",
        payload: {
          site_id: site,
          work_order_id: l.work_order_id,
          part_id: keptId,
          storeroom_id: l.storeroom_id,
          qty,
          ...(note ? { note } : {}),
        },
      });
    }
    for (const id of l.rows) {
      unit.push({ entity: "part_reservation", entity_id: id, kind: "delete", payload: {} });
    }
    units.push(unit);
  }
  return units;
}
