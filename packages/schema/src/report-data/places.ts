// Where a record is, for the list filters (contracts §56): "this asset and everything under it"
// (sub-assemblies, positions) and "this location and everything under it" (a line holds its
// cells, an asset stands where its machine is). Pure; the child maps are built once per replica
// version and the subtrees are memoized per pick.

import {
  type AssetRow,
  buildAssetTree,
  buildLocationTree,
  effectiveLocation,
  type LocationRow,
  type SiteRow,
} from "./asset-tree.ts";

export interface PlaceIndex {
  /** The picked assets and every asset below them. */
  assetSet(ids: readonly string[]): ReadonlySet<string>;
  /** The picked locations and every location below them. */
  locationSet(ids: readonly string[]): ReadonlySet<string>;
  /** Where an asset stands: its location, else the nearest ancestor asset's; null when unplaced. */
  locationOfAsset(assetId: string | null): string | null;
  /** `A-0042 · Press 4`, or the name alone; `""` for an asset not on this device. */
  assetLabel(assetId: string | null): string;
  locationName(locationId: string | null): string;
}

interface Parented {
  id: string;
  parent_id: string | null;
}

function childrenOf(records: readonly Parented[]): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const r of records) {
    if (!r.parent_id || r.parent_id === r.id) continue;
    const list = children.get(r.parent_id);
    if (list) list.push(r.id);
    else children.set(r.parent_id, [r.id]);
  }
  return children;
}

function subtree(ids: readonly string[], children: ReadonlyMap<string, string[]>): Set<string> {
  const out = new Set<string>();
  const stack = [...ids];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (out.has(id)) continue;
    out.add(id);
    for (const c of children.get(id) ?? []) stack.push(c);
  }
  return out;
}

/** `A-0042 · Press 4`, or the name alone while the asset has no code. */
export function assetText(asset: Pick<AssetRow, "code" | "name"> | undefined): string {
  if (!asset) return "";
  return asset.code ? `${asset.code} · ${asset.name}` : asset.name;
}

export function placeIndex(
  assets: readonly AssetRow[],
  locations: readonly LocationRow[],
): PlaceIndex {
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const locationById = new Map(locations.map((l) => [l.id, l]));
  const assetChildren = childrenOf(assets);
  const locationChildren = childrenOf(locations);
  const assetMemo = new Map<string, Set<string>>();
  const locationMemo = new Map<string, Set<string>>();
  const whereMemo = new Map<string, string | null>();
  const memo = (m: Map<string, Set<string>>, ids: readonly string[], ch: Map<string, string[]>) => {
    const key = [...ids].sort().join(",");
    let set = m.get(key);
    if (!set) {
      set = subtree(ids, ch);
      m.set(key, set);
    }
    return set;
  };
  return {
    assetSet: (ids) => memo(assetMemo, ids, assetChildren),
    locationSet: (ids) => memo(locationMemo, ids, locationChildren),
    locationOfAsset(assetId) {
      if (!assetId) return null;
      if (whereMemo.has(assetId)) return whereMemo.get(assetId) ?? null;
      const asset = assetById.get(assetId);
      const where = asset ? effectiveLocation(asset, assetById) : null;
      whereMemo.set(assetId, where);
      return where;
    },
    assetLabel: (assetId) => (assetId ? assetText(assetById.get(assetId)) : ""),
    locationName: (locationId) => (locationId ? (locationById.get(locationId)?.name ?? "") : ""),
  };
}

export interface TreeOption {
  value: string;
  label: string;
  depth: number;
  group?: string;
}

/** The assets in tree order (machine, then its parts, indented), per site. */
export function assetOptions(sites: readonly SiteRow[], assets: readonly AssetRow[]): TreeOption[] {
  const out: TreeOption[] = [];
  const several = sites.length > 1;
  for (const s of buildAssetTree(sites, assets)) {
    const walk = (nodes: typeof s.roots, depth: number) => {
      for (const n of nodes) {
        out.push({
          value: n.asset.id,
          label: assetText(n.asset),
          depth,
          group: several ? s.site.name : undefined,
        });
        walk(n.children, depth + 1);
      }
    };
    walk(s.roots, 0);
  }
  return out;
}

/** The locations in tree order (hall, then its lines, indented), per site. */
export function locationOptions(
  sites: readonly SiteRow[],
  locations: readonly LocationRow[],
): TreeOption[] {
  const out: TreeOption[] = [];
  const several = sites.length > 1;
  for (const s of buildLocationTree(sites, locations, [])) {
    const walk = (nodes: typeof s.locations, depth: number) => {
      for (const n of nodes) {
        out.push({
          value: n.location.id,
          label: n.location.name,
          depth,
          group: several ? s.site.name : undefined,
        });
        walk(n.children, depth + 1);
      }
    };
    walk(s.locations, 0);
  }
  return out;
}
