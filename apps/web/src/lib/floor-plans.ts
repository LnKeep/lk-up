// Floor plans on the location page (plan 6.1 П3; contracts §102.6, §102.7), pure: which pins a plan
// shows and which are stale (their asset deleted or no longer at the location or below), which
// assets may still get a pin, each pin's lamp, the writes of placing, moving and removing, and the
// pan / zoom arithmetic of the plan view (pinch, wheel, the buttons) — all in plain numbers, so the
// component only measures and draws.

import { type PinLamp, pinLamp, pinPlaceOk, planPercent } from "@lkup/schema";
import type { EntityState, LocalWrite } from "@lkup/sync";
import type { AssetRow, LocationRow } from "./asset-tree.ts";

/** A live pin as the plan reads it. */
export interface PlanPin {
  id: string;
  site_id: string;
  location_id: string;
  asset_id: string;
  x: number;
  y: number;
}

/** A pin with its asset and lamp, ready to draw. */
export interface ShownPin extends PlanPin {
  asset: AssetRow;
  lamp: PinLamp;
}

/** The statuses of an open work order (contracts §102.7: open, in progress, on hold). */
const OPEN = new Set(["open", "in_progress", "on_hold"]);

/** The live pins of the plan of `locationId`. */
export function pinsOf(states: Iterable<EntityState>, locationId: string): PlanPin[] {
  const out: PlanPin[] = [];
  for (const s of states) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const f = s.fields;
    if (f.location_id !== locationId) continue;
    if (typeof f.asset_id !== "string" || typeof f.site_id !== "string") continue;
    if (typeof f.x !== "number" || typeof f.y !== "number") continue;
    out.push({
      id: s.entity_id,
      site_id: f.site_id,
      location_id: locationId,
      asset_id: f.asset_id,
      x: planPercent(f.x),
      y: planPercent(f.y),
    });
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
}

/** Open work orders by their main asset (open, in progress, on hold; deleted ones left out). */
export function openWorkByAsset(workOrders: Iterable<EntityState>): Map<string, number> {
  const out = new Map<string, number>();
  for (const wo of workOrders) {
    if (wo.cls !== "editable" || wo.fields.deleted_at != null) continue;
    const asset = wo.fields.asset_id;
    if (typeof asset !== "string" || !OPEN.has(String(wo.fields.status ?? "open"))) continue;
    out.set(asset, (out.get(asset) ?? 0) + 1);
  }
  return out;
}

/** The place rule's lookups over the live trees. */
export function placeLookups(
  assetById: ReadonlyMap<string, AssetRow>,
  locationById: ReadonlyMap<string, LocationRow>,
) {
  return {
    assetOf: (id: string) => assetById.get(id),
    locationOf: (id: string) => locationById.get(id),
  };
}

/**
 * The pins a plan draws (their asset live and still at the location or below, on the pin's site)
 * with their lamps, and the stale ones a manager may remove.
 */
export function planPins(
  pins: readonly PlanPin[],
  location: LocationRow,
  assetById: ReadonlyMap<string, AssetRow>,
  locationById: ReadonlyMap<string, LocationRow>,
  openWork: ReadonlyMap<string, number>,
): { shown: ShownPin[]; stale: PlanPin[] } {
  const { assetOf, locationOf } = placeLookups(assetById, locationById);
  const shown: ShownPin[] = [];
  const stale: PlanPin[] = [];
  for (const pin of pins) {
    const asset = assetById.get(pin.asset_id);
    if (!asset || !pinPlaceOk(pin.site_id, location.id, pin.asset_id, assetOf, locationOf)) {
      stale.push(pin);
      continue;
    }
    shown.push({ ...pin, asset, lamp: pinLamp(asset.status, openWork.get(asset.id) ?? 0) });
  }
  return { shown, stale };
}

/**
 * The assets that may still get a pin on the plan of `location`: live, of its site, standing at
 * the location or below, and without a live pin on this plan.
 */
export function pinCandidates(
  assets: readonly AssetRow[],
  location: LocationRow,
  assetById: ReadonlyMap<string, AssetRow>,
  locationById: ReadonlyMap<string, LocationRow>,
  pinned: ReadonlySet<string>,
): AssetRow[] {
  const { assetOf, locationOf } = placeLookups(assetById, locationById);
  return assets.filter(
    (a) =>
      !pinned.has(a.id) && pinPlaceOk(location.site_id, location.id, a.id, assetOf, locationOf),
  );
}

/** The create of a pin of `asset` at x / y per cent on the plan of `location`. */
export function placePinWrite(
  location: LocationRow,
  assetId: string,
  x: number,
  y: number,
): LocalWrite {
  return {
    entity: "floor_plan_pin",
    kind: "create",
    payload: {
      site_id: location.site_id,
      location_id: location.id,
      asset_id: assetId,
      x: planPercent(x),
      y: planPercent(y),
    },
  };
}

/** The update of a dragged pin: only x and y. */
export function movePinWrite(pinId: string, x: number, y: number): LocalWrite {
  return {
    entity: "floor_plan_pin",
    entity_id: pinId,
    kind: "update",
    payload: { x: planPercent(x), y: planPercent(y) },
  };
}

/** The delete of a pin. */
export function removePinWrite(pinId: string): LocalWrite {
  return { entity: "floor_plan_pin", entity_id: pinId, kind: "delete", payload: {} };
}

/** Remove plan: the location forgets its image and every pin of the plan goes, one `writeMany`. */
export function removePlanWrites(locationId: string, pins: readonly PlanPin[]): LocalWrite[] {
  return [
    { entity: "location", entity_id: locationId, kind: "update", payload: { plan_blob_sha: null } },
    ...pins.map((p) => removePinWrite(p.id)),
  ];
}

/** The plan images a browser draws: PNG, JPEG, WebP. */
export const PLAN_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

/** Whether a picked file may be a plan (by its type; an untyped file by its name). */
export function isPlanImage(file: { type: string; name?: string }): boolean {
  if (PLAN_MIMES.includes(file.type)) return true;
  return file.type === "" && /\.(png|jpe?g|webp)$/i.test(file.name ?? "");
}

// ----- the view: pan and zoom -----

/** The plan's transform: `translate(tx, ty) scale(s)` of a canvas `cw` × `ch` at scale 1. */
export interface PlanView {
  s: number;
  tx: number;
  ty: number;
}

/** The viewport and the canvas at scale 1 (the canvas is as wide as the viewport). */
export interface PlanBox {
  vw: number;
  vh: number;
  cw: number;
  ch: number;
}

export const ZOOM_MAX = 8;

/** The smallest scale: the whole plan in the viewport (never above 1). */
export function fitScale(box: PlanBox): number {
  if (box.cw <= 0 || box.ch <= 0 || box.vw <= 0 || box.vh <= 0) return 1;
  return Math.min(1, box.vw / box.cw, box.vh / box.ch);
}

/**
 * A view kept sensible: the scale between the fit and `ZOOM_MAX`; a side smaller than the
 * viewport is centred, a larger one never leaves a gap at its edges.
 */
export function clampView(view: PlanView, box: PlanBox): PlanView {
  const min = fitScale(box);
  const s = Math.min(ZOOM_MAX, Math.max(min, Number.isFinite(view.s) ? view.s : min));
  const axis = (t: number, viewport: number, content: number): number => {
    const size = content * s;
    if (size <= viewport) return (viewport - size) / 2;
    return Math.min(0, Math.max(viewport - size, Number.isFinite(t) ? t : 0));
  };
  return { s, tx: axis(view.tx, box.vw, box.cw), ty: axis(view.ty, box.vh, box.ch) };
}

/** The fitted view: the whole plan, centred. */
export function fitView(box: PlanBox): PlanView {
  return clampView({ s: fitScale(box), tx: 0, ty: 0 }, box);
}

/**
 * Zoom by `factor` keeping the canvas point under (`px`, `py`) — viewport coordinates — where it
 * is (a pinch's midpoint, the wheel's cursor, the viewport's centre for the buttons).
 */
export function zoomAt(
  view: PlanView,
  box: PlanBox,
  factor: number,
  px: number,
  py: number,
): PlanView {
  const target = clampView({ ...view, s: view.s * factor }, box).s;
  const k = target / view.s;
  return clampView({ s: target, tx: px - (px - view.tx) * k, ty: py - (py - view.ty) * k }, box);
}

/** Pan by (`dx`, `dy`) viewport pixels. */
export function panBy(view: PlanView, box: PlanBox, dx: number, dy: number): PlanView {
  return clampView({ ...view, tx: view.tx + dx, ty: view.ty + dy }, box);
}

/**
 * The per cent of the plan under a viewport point (`px`, `py`), clamped to the image: what a tap
 * or a dragged pin's new place is.
 */
export function percentAt(
  view: PlanView,
  box: PlanBox,
  px: number,
  py: number,
): { x: number; y: number } {
  if (box.cw <= 0 || box.ch <= 0) return { x: 0, y: 0 };
  const cx = (px - view.tx) / view.s;
  const cy = (py - view.ty) / view.s;
  return { x: planPercent((cx / box.cw) * 100), y: planPercent((cy / box.ch) * 100) };
}
