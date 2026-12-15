// The asset and location trees of `/assets` (plan 4.2, contracts §21), as pure functions over
// flat rows read from the replica. Two views: by location (site → nested locations → the assets
// placed there, each with its sub-assemblies) and by asset (machine → sub-assembly → position).
// Everything is cycle-safe: the matrix does not forbid `parent_id` loops (a location may even
// name itself), so a record whose parent chain comes back to it is shown as a root.

export interface AssetRow {
  id: string;
  site_id: string;
  location_id: string | null;
  parent_id: string | null;
  name: string;
  code: string | null;
  kind: string;
  status: string;
  criticality: string | null;
  manufacturer: string | null;
  model: string | null;
  serial: string | null;
  photo_blob_sha: string | null;
  /** Contracts §28; absent in rows built before categories. */
  category_id?: string | null;
  /** Contracts §84.2: the vendor and the warranty's last moment; absent in rows built before. */
  vendor_id?: string | null;
  warranty_until?: number | null;
  service_contract?: string | null;
  /** Contracts §102.1: the purchase day, its cost and the expected life; absent in rows built before. */
  purchase_date?: string | null;
  purchase_cost?: number | null;
  expected_life_months?: number | null;
}

export interface LocationRow {
  id: string;
  site_id: string;
  parent_id: string | null;
  name: string;
  code: string | null;
  /** Contracts §102.6: the floor plan image; absent in rows built before. */
  plan_blob_sha?: string | null;
}

export interface SiteRow {
  id: string;
  name: string;
  code: string | null;
}

export interface AssetNode {
  asset: AssetRow;
  children: AssetNode[];
}

export interface LocationNode {
  location: LocationRow;
  children: LocationNode[];
  /** Assets placed here (their own `location_id`, or inherited from a parent asset). */
  assets: AssetNode[];
}

export interface SiteTree {
  site: SiteRow;
  locations: LocationNode[];
  /** Assets of the site without a (known) location. */
  unplaced: AssetNode[];
}

interface Parented {
  id: string;
  parent_id: string | null;
}

/**
 * The parent a record hangs under in a tree: its `parent_id` when that record exists and the
 * chain of parents from it never comes back to the record; null otherwise (a root).
 */
export function treeParent<T extends Parented>(
  record: T,
  byId: ReadonlyMap<string, T>,
): string | null {
  const parent = record.parent_id;
  if (!parent || parent === record.id || !byId.has(parent)) return null;
  const seen = new Set<string>([record.id]);
  let cursor: string | null = parent;
  while (cursor) {
    if (seen.has(cursor)) return cursor === record.id ? null : parent;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return parent;
}

/** True when making `parentId` the parent of `id` would close a loop (or name itself). */
export function wouldCycle<T extends Parented>(
  id: string,
  parentId: string | null,
  byId: ReadonlyMap<string, T>,
): boolean {
  const seen = new Set<string>();
  let cursor = parentId;
  while (cursor) {
    if (cursor === id) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return false;
}

/** Ids of every record below `id` (children, grandchildren, …), cycle-safe. */
export function descendantsOf<T extends Parented>(id: string, records: Iterable<T>): Set<string> {
  const children = new Map<string, string[]>();
  for (const r of records) {
    if (!r.parent_id) continue;
    const list = children.get(r.parent_id) ?? [];
    list.push(r.id);
    children.set(r.parent_id, list);
  }
  const out = new Set<string>();
  const stack = [...(children.get(id) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop() as string;
    if (next === id || out.has(next)) continue;
    out.add(next);
    stack.push(...(children.get(next) ?? []));
  }
  return out;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Assets with a code first, in natural code order (`A-2` before `A-10`), then by name. */
export function compareAssets(a: AssetRow, b: AssetRow): number {
  if (a.code && b.code) {
    const byCode = collator.compare(a.code, b.code);
    if (byCode !== 0) return byCode;
  } else if (a.code) return -1;
  else if (b.code) return 1;
  return collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function compareLocations(a: LocationRow, b: LocationRow): number {
  return collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The chain of locations from the site's root down to `id` (empty for an unknown id). */
export function locationPath(
  id: string | null,
  byId: ReadonlyMap<string, LocationRow>,
): LocationRow[] {
  const path: LocationRow[] = [];
  const seen = new Set<string>();
  let cursor = id;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const loc = byId.get(cursor);
    if (!loc) break;
    path.unshift(loc);
    cursor = treeParent(loc, byId);
  }
  return path;
}

/** "Hall 1 / Line 2". */
export function formatPath(path: readonly { name: string }[]): string {
  return path.map((p) => p.name).join(" / ");
}

/**
 * Where an asset stands: its own location, else the nearest ancestor asset's (a sub-assembly
 * sits where its machine is). Null when nothing up the chain is placed.
 */
export function effectiveLocation(
  asset: AssetRow,
  byId: ReadonlyMap<string, AssetRow>,
): string | null {
  const seen = new Set<string>();
  let cursor: AssetRow | undefined = asset;
  while (cursor && !seen.has(cursor.id)) {
    if (cursor.location_id) return cursor.location_id;
    seen.add(cursor.id);
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
  }
  return null;
}

function nest(assets: readonly AssetRow[], byId: ReadonlyMap<string, AssetRow>): AssetNode[] {
  const inGroup = new Set(assets.map((a) => a.id));
  const nodes = new Map<string, AssetNode>(assets.map((a) => [a.id, { asset: a, children: [] }]));
  const roots: AssetNode[] = [];
  for (const a of [...assets].sort(compareAssets)) {
    const node = nodes.get(a.id) as AssetNode;
    const parent = treeParent(a, byId);
    const parentNode =
      parent && inGroup.has(parent) && byId.get(parent)?.site_id === a.site_id
        ? nodes.get(parent)
        : undefined;
    if (parentNode) parentNode.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** Assets nested by `parent_id`, per site in the order of `sites` (sites without assets are left out). */
export function buildAssetTree(
  sites: readonly SiteRow[],
  assets: readonly AssetRow[],
): Array<{ site: SiteRow; roots: AssetNode[] }> {
  const byId = new Map(assets.map((a) => [a.id, a]));
  return sites
    .map((site) => ({
      site,
      roots: nest(
        assets.filter((a) => a.site_id === site.id),
        byId,
      ),
    }))
    .filter((s) => s.roots.length > 0);
}

/**
 * Site → nested locations → the assets placed at each (with their sub-assemblies under them),
 * plus the site's unplaced assets. Every site of `sites` is listed, empty ones too.
 */
export function buildLocationTree(
  sites: readonly SiteRow[],
  locations: readonly LocationRow[],
  assets: readonly AssetRow[],
): SiteTree[] {
  const locById = new Map(locations.map((l) => [l.id, l]));
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const placed = new Map<string, AssetRow[]>();
  const unplaced = new Map<string, AssetRow[]>();
  for (const a of assets) {
    const where = effectiveLocation(a, assetById);
    const loc = where ? locById.get(where) : undefined;
    if (loc && loc.site_id === a.site_id) {
      const list = placed.get(loc.id) ?? [];
      list.push(a);
      placed.set(loc.id, list);
    } else {
      const list = unplaced.get(a.site_id) ?? [];
      list.push(a);
      unplaced.set(a.site_id, list);
    }
  }
  const nodes = new Map<string, LocationNode>(
    locations.map((l) => [
      l.id,
      { location: l, children: [], assets: nest(placed.get(l.id) ?? [], assetById) },
    ]),
  );
  const rootsBySite = new Map<string, LocationNode[]>();
  for (const l of [...locations].sort(compareLocations)) {
    const node = nodes.get(l.id) as LocationNode;
    const parent = treeParent(l, locById);
    const parentNode =
      parent && locById.get(parent)?.site_id === l.site_id ? nodes.get(parent) : undefined;
    if (parentNode) parentNode.children.push(node);
    else {
      const list = rootsBySite.get(l.site_id) ?? [];
      list.push(node);
      rootsBySite.set(l.site_id, list);
    }
  }
  return sites.map((site) => ({
    site,
    locations: rootsBySite.get(site.id) ?? [],
    unplaced: nest(unplaced.get(site.id) ?? [], assetById),
  }));
}

/** Lower case without accents, for search. */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/** What two names compare as: folded, spaces squeezed ("Línea  2" = "linea 2"). */
export function nameKey(name: string): string {
  return fold(name.trim().replace(/\s+/g, " "));
}

/** Assets whose name, code, serial, model or manufacturer contains every word of `query`. */
export function searchAssets(assets: readonly AssetRow[], query: string): AssetRow[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...assets].sort(compareAssets);
  return assets
    .filter((a) => {
      const hay = fold(
        [a.name, a.code, a.serial, a.model, a.manufacturer].filter(Boolean).join(" \u0000 "),
      );
      return words.every((w) => hay.includes(w));
    })
    .sort(compareAssets);
}

/** How many assets a location node holds, sub-locations included. */
export function countAssets(node: LocationNode): number {
  const inside = (n: AssetNode): number => 1 + n.children.reduce((s, c) => s + inside(c), 0);
  return (
    node.assets.reduce((s, a) => s + inside(a), 0) +
    node.children.reduce((s, c) => s + countAssets(c), 0)
  );
}
