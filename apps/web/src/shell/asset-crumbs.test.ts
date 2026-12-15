import { describe, expect, it } from "vitest";
import type { AssetRow, LocationRow } from "../lib/asset-tree.ts";
import { assetAncestors, assetChain } from "./asset-crumbs.ts";

const loc = (id: string, name: string, parent_id: string | null): LocationRow =>
  ({ id, name, parent_id, site_id: "S", code: null }) as LocationRow;
const asset = (id: string, name: string, over: Partial<AssetRow> = {}): AssetRow =>
  ({ id, name, site_id: "S", location_id: null, parent_id: null, code: null, ...over }) as AssetRow;

const LOCATIONS = new Map(
  [loc("L1", "Hall A", null), loc("L2", "Line 1 — cups", "L1")].map((l) => [l.id, l]),
);
const filler = asset("A1", "Rotary cup filler-sealer", { location_id: "L2" });
const head = asset("A2", "Filling head", { parent_id: "A1" });
const nozzle = asset("A3", "Nozzle", { parent_id: "A2" });
const ASSETS = new Map([filler, head, nozzle].map((a) => [a.id, a]));

describe("the ancestors of a machine (contracts §182.2)", () => {
  it("Assets › its places, root first", () => {
    expect(assetAncestors(filler, ASSETS, LOCATIONS, "Assets")).toEqual([
      { label: "Assets", to: "/assets" },
      { label: "Hall A", to: "/locations/L1" },
      { label: "Line 1 — cups", to: "/locations/L2" },
    ]);
  });

  it("a sub-assembly stands where its machine stands, and the machines above it follow the places", () => {
    expect(assetAncestors(nozzle, ASSETS, LOCATIONS, "Assets")).toEqual([
      { label: "Assets", to: "/assets" },
      { label: "Hall A", to: "/locations/L1" },
      { label: "Line 1 — cups", to: "/locations/L2" },
      { label: "Rotary cup filler-sealer", to: "/assets/A1" },
      { label: "Filling head", to: "/assets/A2" },
    ]);
  });

  it("the chain of a page under a machine ends with the machine", () => {
    expect(assetChain(head, ASSETS, LOCATIONS, "Assets").map((c) => c.label)).toEqual([
      "Assets",
      "Hall A",
      "Line 1 — cups",
      "Rotary cup filler-sealer",
      "Filling head",
    ]);
  });

  it("a machine nowhere placed has only Assets above it", () => {
    const loose = asset("A9", "Loose");
    expect(assetAncestors(loose, new Map([["A9", loose]]), LOCATIONS, "Assets")).toEqual([
      { label: "Assets", to: "/assets" },
    ]);
  });

  it("a cycle of parents ends at the first repeat", () => {
    const a = asset("C1", "One", { parent_id: "C2" });
    const b = asset("C2", "Two", { parent_id: "C1" });
    const byId = new Map([a, b].map((x) => [x.id, x]));
    expect(assetAncestors(a, byId, LOCATIONS, "Assets").map((c) => c.label)).toEqual([
      "Assets",
      "Two",
    ]);
  });
});
