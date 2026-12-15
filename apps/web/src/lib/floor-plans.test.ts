// Contracts §102.6–§102.7 on the web, pure: which pins a plan draws (and which are stale), the
// lamps, the assets that may still get a pin, the writes, and the pan / zoom arithmetic — the
// view never leaves a gap, a zoom keeps the point under the fingers where it is, a tap's per cent
// is the place a pin drawn there would have (properties).

import type { EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AssetRow, LocationRow } from "./asset-tree.ts";
import {
  clampView,
  fitScale,
  fitView,
  isPlanImage,
  movePinWrite,
  openWorkByAsset,
  type PlanBox,
  panBy,
  percentAt,
  pinCandidates,
  pinsOf,
  placePinWrite,
  planPins,
  removePlanWrites,
  ZOOM_MAX,
  zoomAt,
} from "./floor-plans.ts";

function editable(entity: string, id: string, fields: Record<string, unknown>): EntityState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} } as never;
}

function asset(id: string, extra: Partial<AssetRow>): AssetRow {
  return {
    id,
    site_id: "S1",
    location_id: null,
    parent_id: null,
    name: id,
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

const hall: LocationRow = { id: "hall", site_id: "S1", parent_id: null, name: "Hall", code: null };
const line: LocationRow = {
  id: "line",
  site_id: "S1",
  parent_id: "hall",
  name: "Line",
  code: null,
};
const yard: LocationRow = { id: "yard", site_id: "S1", parent_id: null, name: "Yard", code: null };
const locationById = new Map([hall, line, yard].map((l) => [l.id, l]));
const assets = [
  asset("press", { location_id: "line", status: "operational", code: "A-1" }),
  asset("motor", { parent_id: "press", status: "down" }),
  asset("oven", { location_id: "hall", status: "degraded" }),
  asset("tank", { location_id: "yard" }),
  asset("old", { location_id: "hall", status: "retired" }),
];
const assetById = new Map(assets.map((a) => [a.id, a]));

describe("the pins of a plan (contracts §102.6, §102.7)", () => {
  const states = [
    editable("floor_plan_pin", "p1", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "press",
      x: 10,
      y: 20,
    }),
    editable("floor_plan_pin", "p2", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "motor",
      x: 30,
      y: 40,
    }),
    editable("floor_plan_pin", "p3", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "oven",
      x: 50,
      y: 60,
    }),
    editable("floor_plan_pin", "p4", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "old",
      x: 70,
      y: 80,
    }),
    // the tank stands in the yard now; a pin of a deleted asset; another plan's; a deleted pin
    editable("floor_plan_pin", "p5", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "tank",
      x: 1,
      y: 1,
    }),
    editable("floor_plan_pin", "p6", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "gone",
      x: 2,
      y: 2,
    }),
    editable("floor_plan_pin", "p7", {
      site_id: "S1",
      location_id: "line",
      asset_id: "press",
      x: 3,
      y: 3,
    }),
    editable("floor_plan_pin", "p8", {
      site_id: "S1",
      location_id: "hall",
      asset_id: "press",
      x: 4,
      y: 4,
      deleted_at: 9,
    }),
  ];
  const workOrders = [
    editable("work_order", "w1", { asset_id: "press", status: "in_progress" }),
    editable("work_order", "w2", { asset_id: "press", status: "done" }),
    editable("work_order", "w3", { asset_id: "oven", status: "open", deleted_at: 3 }),
  ];

  it("draws the live pins of assets still here with their lamps; lists the stale ones", () => {
    const pins = pinsOf(states, "hall");
    expect(pins.map((p) => p.id).sort()).toEqual(["p1", "p2", "p3", "p4", "p5", "p6"]);
    const open = openWorkByAsset(workOrders);
    expect(open.get("press")).toBe(1);
    expect(open.has("oven")).toBe(false);
    const { shown, stale } = planPins(pins, hall, assetById, locationById, open);
    const lamps = Object.fromEntries(shown.map((p) => [p.asset_id, p.lamp]));
    expect(lamps).toEqual({ press: "warn", motor: "stop", oven: "warn", old: "off" });
    expect(stale.map((p) => p.id).sort()).toEqual(["p5", "p6"]);
  });

  it("offers the assets of the location or below without a pin here", () => {
    const pinned = new Set(["press"]);
    const candidates = pinCandidates(assets, hall, assetById, locationById, pinned);
    expect(candidates.map((a) => a.id).sort()).toEqual(["motor", "old", "oven"]);
    expect(
      pinCandidates(assets, line, assetById, locationById, new Set()).map((a) => a.id),
    ).toEqual(["press", "motor"]);
  });

  it("writes: a create in per cent, a drag of x and y only, Remove plan clears it with its pins", () => {
    expect(placePinWrite(hall, "press", 12.345, 140)).toEqual({
      entity: "floor_plan_pin",
      kind: "create",
      payload: { site_id: "S1", location_id: "hall", asset_id: "press", x: 12.35, y: 100 },
    });
    expect(movePinWrite("p1", -3, 50.5)).toEqual({
      entity: "floor_plan_pin",
      entity_id: "p1",
      kind: "update",
      payload: { x: 0, y: 50.5 },
    });
    const writes = removePlanWrites("hall", pinsOf(states, "hall").slice(0, 2));
    expect(writes[0]).toEqual({
      entity: "location",
      entity_id: "hall",
      kind: "update",
      payload: { plan_blob_sha: null },
    });
    expect(writes.slice(1).map((w) => [w.entity, w.kind])).toEqual([
      ["floor_plan_pin", "delete"],
      ["floor_plan_pin", "delete"],
    ]);
    expect(isPlanImage({ type: "image/png" })).toBe(true);
    expect(isPlanImage({ type: "application/pdf", name: "plan.pdf" })).toBe(false);
    expect(isPlanImage({ type: "", name: "Plan.JPG" })).toBe(true);
  });
});

describe("pan and zoom (contracts §102.7)", () => {
  const arbBox: fc.Arbitrary<PlanBox> = fc
    .record({
      vw: fc.integer({ min: 200, max: 1600 }),
      vh: fc.integer({ min: 200, max: 900 }),
      aspect: fc.double({ min: 0.2, max: 3, noNaN: true }),
    })
    .map(({ vw, vh, aspect }) => ({ vw, vh, cw: vw, ch: vw * aspect }));
  const arbView = fc.record({
    s: fc.double({ min: 0.05, max: 12, noNaN: true }),
    tx: fc.double({ min: -5000, max: 5000, noNaN: true }),
    ty: fc.double({ min: -5000, max: 5000, noNaN: true }),
  });
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

  it("the fitted view shows the whole plan, centred", () => {
    const box = { vw: 400, vh: 300, cw: 400, ch: 800 };
    expect(fitScale(box)).toBe(0.375);
    expect(fitView(box)).toEqual({ s: 0.375, tx: 125, ty: 0 });
  });

  it("a clamped view keeps the scale in range and leaves no gap at an edge (property)", () => {
    fc.assert(
      fc.property(arbBox, arbView, (box, view) => {
        const v = clampView(view, box);
        const w = box.cw * v.s;
        const h = box.ch * v.s;
        const axisOk = (t: number, size: number, viewport: number) =>
          size <= viewport + 1e-9
            ? close(t, (viewport - size) / 2)
            : t <= 1e-9 && t + size >= viewport - 1e-6;
        return (
          v.s >= fitScale(box) - 1e-12 &&
          v.s <= ZOOM_MAX &&
          axisOk(v.tx, w, box.vw) &&
          axisOk(v.ty, h, box.vh)
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("a zoom keeps the plan point under the fingers where it is, unless an edge stops it (property)", () => {
    let judged = 0;
    fc.assert(
      fc.property(
        arbBox,
        fc.double({ min: 1, max: 6, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (box, s, factor, fx, fy) => {
          // a view zoomed in far enough that no edge is near: the point stays put exactly
          const start = clampView({ s: fitScale(box) * s * 4, tx: -box.vw, ty: -box.vh }, box);
          const px = box.vw * (0.25 + fx / 2);
          const py = box.vh * (0.25 + fy / 2);
          const before = percentAt(start, box, px, py);
          const after = zoomAt(start, box, factor, px, py);
          const unclamped =
            after.s === start.s * factor &&
            after.tx === px - (px - start.tx) * factor &&
            after.ty === py - (py - start.ty) * factor;
          if (!unclamped) return true;
          judged += 1;
          const p = percentAt(after, box, px, py);
          return Math.abs(p.x - before.x) <= 0.011 && Math.abs(p.y - before.y) <= 0.011;
        },
      ),
      { numRuns: 1000 },
    );
    // most runs are far from an edge: the property is judged, not skipped
    expect(judged).toBeGreaterThan(200);
  });

  it("a tap's per cent is where a pin drawn there stands (property)", () => {
    fc.assert(
      fc.property(
        arbBox,
        arbView,
        fc.double({ min: 0, max: 100, noNaN: true }),
        fc.double({ min: 0, max: 100, noNaN: true }),
        (box, raw, x, y) => {
          const v = clampView(raw, box);
          // where the pin at (x %, y %) is drawn in the viewport
          const px = v.tx + (x / 100) * box.cw * v.s;
          const py = v.ty + (y / 100) * box.ch * v.s;
          const p = percentAt(v, box, px, py);
          return Math.abs(p.x - x) <= 0.006 && Math.abs(p.y - y) <= 0.006;
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("a pan never escapes the clamp, and panning back returns", () => {
    const box = { vw: 400, vh: 300, cw: 400, ch: 300 };
    const zoomed = zoomAt(fitView(box), box, 3, 200, 150);
    expect(zoomed.s).toBe(3);
    const moved = panBy(zoomed, box, -50, 30);
    expect(panBy(moved, box, 50, -30)).toEqual(zoomed);
    expect(panBy(zoomed, box, 10_000, 10_000)).toEqual({ s: 3, tx: 0, ty: 0 });
  });
});
