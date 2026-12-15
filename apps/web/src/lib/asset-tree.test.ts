import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AssetNode,
  type AssetRow,
  buildAssetTree,
  buildLocationTree,
  countAssets,
  descendantsOf,
  effectiveLocation,
  formatPath,
  type LocationNode,
  type LocationRow,
  locationPath,
  searchAssets,
  treeParent,
  wouldCycle,
} from "./asset-tree.ts";

const S1 = { id: "S1", name: "Plant 1", code: "P1" };
const S2 = { id: "S2", name: "Plant 2", code: null };

function asset(id: string, extra: Partial<AssetRow> = {}): AssetRow {
  return {
    id,
    site_id: "S1",
    location_id: null,
    parent_id: null,
    name: `Asset ${id}`,
    code: null,
    kind: "machine",
    status: "operational",
    criticality: null,
    manufacturer: null,
    model: null,
    serial: null,
    photo_blob_sha: null,
    ...extra,
  };
}

function loc(id: string, name: string, parent: string | null = null, site = "S1"): LocationRow {
  return { id, site_id: site, parent_id: parent, name, code: null };
}

/** `name(child, child(…))` rendering of a tree, for compact expectations. */
function shape(nodes: AssetNode[]): string {
  return nodes
    .map((n) => (n.children.length ? `${n.asset.id}(${shape(n.children)})` : n.asset.id))
    .join(",");
}

function locShape(nodes: LocationNode[]): string {
  return nodes
    .map((n) => {
      const inner = [
        n.assets.length ? `[${shape(n.assets)}]` : "",
        n.children.length ? locShape(n.children) : "",
      ]
        .filter(Boolean)
        .join(" ");
      return inner ? `${n.location.name}{${inner}}` : n.location.name;
    })
    .join(",");
}

describe("asset trees (contracts §21)", () => {
  it("nests assets by parent per site, codes in natural order first", () => {
    const assets = [
      asset("m2", { code: "A-10" }),
      asset("m1", { code: "A-2" }),
      asset("sub", { parent_id: "m1", code: "A-11" }),
      asset("pos", { parent_id: "sub", name: "Position" }),
      asset("free", { name: "Aardvark" }),
      asset("other", { site_id: "S2", code: "B-1" }),
    ];
    const tree = buildAssetTree([S1, S2], assets);
    expect(tree.map((t) => t.site.id)).toEqual(["S1", "S2"]);
    expect(shape(tree[0]?.roots ?? [])).toBe("m1(sub(pos)),m2,free");
    expect(shape(tree[1]?.roots ?? [])).toBe("other");
  });

  it("shows loops and missing parents as roots and never hangs", () => {
    const assets = [
      asset("a", { parent_id: "b" }),
      asset("b", { parent_id: "a" }),
      asset("c", { parent_id: "a" }),
      asset("self", { parent_id: "self" }),
      asset("orphan", { parent_id: "gone" }),
    ];
    const byId = new Map(assets.map((a) => [a.id, a]));
    expect(treeParent(byId.get("a") as AssetRow, byId)).toBeNull();
    expect(treeParent(byId.get("c") as AssetRow, byId)).toBe("a");
    expect(shape(buildAssetTree([S1], assets)[0]?.roots ?? [])).toBe("a(c),b,orphan,self");
    expect(wouldCycle("a", "c", byId)).toBe(true);
    expect(wouldCycle("orphan", "orphan", byId)).toBe(true);
    expect(wouldCycle("orphan", "self", byId)).toBe(false);
    expect([...descendantsOf("a", assets)].sort()).toEqual(["b", "c"]);
  });

  it("places assets under nested locations; a sub-assembly sits where its machine is", () => {
    const locations = [
      loc("hall", "Hall 1"),
      loc("line2", "Line 2", "hall"),
      loc("line1", "Line 1", "hall"),
      loc("store", "Store"),
      loc("far", "Far away", null, "S2"),
    ];
    const assets = [
      asset("press", { location_id: "line2", code: "A-1" }),
      asset("die", { parent_id: "press", code: "A-2" }),
      asset("lathe", { location_id: "line1" }),
      asset("spare", { location_id: "gone" }),
      asset("loose"),
      asset("wrongsite", { location_id: "far" }),
    ];
    const tree = buildLocationTree([S1, S2], locations, assets);
    expect(tree.map((t) => t.site.id)).toEqual(["S1", "S2"]);
    expect(locShape(tree[0]?.locations ?? [])).toBe(
      "Hall 1{Line 1{[lathe]},Line 2{[press(die)]}},Store",
    );
    expect(shape(tree[0]?.unplaced ?? [])).toBe("loose,spare,wrongsite");
    expect(locShape(tree[1]?.locations ?? [])).toBe("Far away");
    expect(countAssets(tree[0]?.locations[0] as LocationNode)).toBe(3);
    const assetById = new Map(assets.map((a) => [a.id, a]));
    expect(effectiveLocation(assetById.get("die") as AssetRow, assetById)).toBe("line2");
  });

  it("spells location paths and survives location loops", () => {
    const locations = [
      loc("hall", "Hall 1"),
      loc("line2", "Line 2", "hall"),
      loc("x", "X", "y"),
      loc("y", "Y", "x"),
    ];
    const byId = new Map(locations.map((l) => [l.id, l]));
    expect(formatPath(locationPath("line2", byId))).toBe("Hall 1 / Line 2");
    expect(formatPath(locationPath("x", byId))).toBe("X");
    expect(locationPath("nope", byId)).toEqual([]);
    expect(locationPath(null, byId)).toEqual([]);
    const tree = buildLocationTree([S1], locations, []);
    expect(locShape(tree[0]?.locations ?? [])).toBe("Hall 1{Line 2},X,Y");
  });

  it("searches name, code, serial, model and maker without case or accents", () => {
    const assets = [
      asset("1", { name: "Compresor de aire", code: "A-1", serial: "SN-777" }),
      asset("2", { name: "Press", model: "Bühler X2", code: "A-2" }),
      asset("3", { name: "Lathe", manufacturer: "Haas" }),
    ];
    expect(searchAssets(assets, "compresor").map((a) => a.id)).toEqual(["1"]);
    expect(searchAssets(assets, "sn-777").map((a) => a.id)).toEqual(["1"]);
    expect(searchAssets(assets, "buhler").map((a) => a.id)).toEqual(["2"]);
    expect(searchAssets(assets, "haas lathe").map((a) => a.id)).toEqual(["3"]);
    expect(searchAssets(assets, "a-").map((a) => a.id)).toEqual(["1", "2"]);
    expect(searchAssets(assets, "  ").map((a) => a.id)).toEqual(["1", "2", "3"]);
  });

  it("every asset appears exactly once in each tree, whatever the parent links (property)", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const arb = fc.array(
      fc.record({
        parent: fc.option(fc.constantFrom(...ids, "gone"), { nil: null }),
        location: fc.option(fc.constantFrom("l1", "l2", "l3", "gone"), { nil: null }),
        site: fc.constantFrom("S1", "S2"),
      }),
      { minLength: ids.length, maxLength: ids.length },
    );
    const locArb = fc.array(fc.option(fc.constantFrom("l1", "l2", "l3"), { nil: null }), {
      minLength: 3,
      maxLength: 3,
    });
    fc.assert(
      fc.property(arb, locArb, (specs, locParents) => {
        const assets = specs.map((s, i) =>
          asset(ids[i] as string, {
            parent_id: s.parent,
            location_id: s.location,
            site_id: s.site,
          }),
        );
        const locations = ["l1", "l2", "l3"].map((id, i) => loc(id, id, locParents[i] ?? null));
        const seen: string[] = [];
        const walk = (nodes: AssetNode[]) => {
          for (const n of nodes) {
            seen.push(n.asset.id);
            walk(n.children);
          }
        };
        for (const s of buildAssetTree([S1, S2], assets)) walk(s.roots);
        expect(seen.sort()).toEqual([...ids].sort());
        seen.length = 0;
        const walkLoc = (nodes: LocationNode[]) => {
          for (const n of nodes) {
            walk(n.assets);
            walkLoc(n.children);
          }
        };
        const byLocation = buildLocationTree([S1, S2], locations, assets);
        for (const s of byLocation) {
          walkLoc(s.locations);
          walk(s.unplaced);
        }
        expect(seen.sort()).toEqual([...ids].sort());
      }),
      { numRuns: 300 },
    );
  });
});
