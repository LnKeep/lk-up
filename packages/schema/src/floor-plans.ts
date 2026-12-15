// Floor plans (plan 6.1 П3; contracts §102.6, §102.7): where a pin may stand and what lamp it
// shows. Pure: the authority's invariant and the web's plan view ask the same questions.

/** An asset as the place rule reads it. */
export interface PlaceAsset {
  site_id?: unknown;
  location_id?: unknown;
  parent_id?: unknown;
}

/** A location as the place rule reads it. */
export interface PlaceLocation {
  site_id?: unknown;
  parent_id?: unknown;
}

/**
 * Where an asset stands (contracts §21): its own location, else the nearest ancestor asset's.
 * Null when nothing up the chain is placed. Cycle-safe.
 */
export function placeOfAsset(
  assetId: string,
  assetOf: (id: string) => PlaceAsset | undefined,
): string | null {
  const seen = new Set<string>();
  let cursor: string | null = assetId;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    const a = assetOf(cursor);
    if (!a) return null;
    if (typeof a.location_id === "string" && a.location_id !== "") return a.location_id;
    cursor = typeof a.parent_id === "string" && a.parent_id !== "" ? a.parent_id : null;
  }
  return null;
}

/** Whether `locationId` is `ancestorId` or a location below it. Cycle-safe. */
export function locationWithin(
  locationId: string,
  ancestorId: string,
  locationOf: (id: string) => PlaceLocation | undefined,
): boolean {
  const seen = new Set<string>();
  let cursor: string | null = locationId;
  while (cursor !== null && !seen.has(cursor)) {
    if (cursor === ancestorId) return true;
    seen.add(cursor);
    const loc = locationOf(cursor);
    cursor =
      loc && typeof loc.parent_id === "string" && loc.parent_id !== "" ? loc.parent_id : null;
  }
  return false;
}

/**
 * Contracts §102.6: whether asset `assetId` may have a pin on the plan of `locationId` at site
 * `siteId` — the location and the asset of that site, and the asset standing at the location or
 * below it.
 */
export function pinPlaceOk(
  siteId: unknown,
  locationId: unknown,
  assetId: unknown,
  assetOf: (id: string) => PlaceAsset | undefined,
  locationOf: (id: string) => PlaceLocation | undefined,
): boolean {
  if (typeof siteId !== "string" || typeof locationId !== "string" || typeof assetId !== "string")
    return false;
  const location = locationOf(locationId);
  const asset = assetOf(assetId);
  if (!location || !asset || location.site_id !== siteId || asset.site_id !== siteId) return false;
  const place = placeOfAsset(assetId, assetOf);
  return place !== null && locationWithin(place, locationId, locationOf);
}

/** A pin's lamp (contracts §102.7): the three andon lamps, or unlit. */
export type PinLamp = "stop" | "warn" | "run" | "off";

/**
 * The lamp of an asset on a plan: down → stop; degraded or any open work order → warn;
 * operational → run; retired (or anything unknown) → unlit.
 */
export function pinLamp(status: unknown, openWorkOrders: number): PinLamp {
  if (status === "down") return "stop";
  if (status === "retired") return "off";
  if (status === "degraded" || openWorkOrders > 0) return "warn";
  return status === "operational" ? "run" : "off";
}

/** A per cent kept on the plan: 0–100, two decimals. */
export function planPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(100, Math.max(0, n)) * 100) / 100;
}
