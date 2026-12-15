// The ancestors of a machine for `useCrumbs` (contracts §182.2): Assets › the places above it ›
// the machines it is part of. The pages that hang under a machine — its meter, its check, a
// component's position — add the machine itself.

import {
  type AssetRow,
  effectiveLocation,
  type LocationRow,
  locationPath,
} from "../lib/asset-tree.ts";
import type { Crumb } from "./crumbs.tsx";

/** What a machine is called in the chain: its name (the code stays on the machine's own page). */
function machineCrumb(asset: AssetRow): Crumb {
  return { label: asset.name, to: `/assets/${asset.id}` };
}

/**
 * Assets › Hall A › Line 1 — cups › the machine it is part of, root first; the machine itself is
 * not in it. The places are those of its location (a sub-assembly stands where its machine stands),
 * the machines are found up `parent_id` (a seen-set stops a cycle).
 */
export function assetAncestors(
  asset: AssetRow,
  assetById: ReadonlyMap<string, AssetRow>,
  locationById: ReadonlyMap<string, LocationRow>,
  assetsLabel: string,
): Crumb[] {
  const places = locationPath(effectiveLocation(asset, assetById), locationById).map((l) => ({
    label: l.name,
    to: `/locations/${l.id}`,
  }));
  const machines: Crumb[] = [];
  const seen = new Set<string>([asset.id]);
  let cursor = asset.parent_id ? assetById.get(asset.parent_id) : undefined;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    machines.unshift(machineCrumb(cursor));
    cursor = cursor.parent_id ? assetById.get(cursor.parent_id) : undefined;
  }
  return [{ label: assetsLabel, to: "/assets" }, ...places, ...machines];
}

/** The same, then the machine itself: the chain of a page that is about a machine's meter, check or part. */
export function assetChain(
  asset: AssetRow,
  assetById: ReadonlyMap<string, AssetRow>,
  locationById: ReadonlyMap<string, LocationRow>,
  assetsLabel: string,
): Crumb[] {
  return [...assetAncestors(asset, assetById, locationById, assetsLabel), machineCrumb(asset)];
}
