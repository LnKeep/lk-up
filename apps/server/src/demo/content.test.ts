import { describe, expect, it } from "vitest";
import {
  DEMO_ASSET_CATEGORIES,
  DEMO_ASSETS,
  DEMO_FAULTS,
  DEMO_LOCATIONS,
  DEMO_MANUAL,
  DEMO_PEOPLE,
  DEMO_PM,
  DEMO_PROCEDURE,
  DEMO_STOPS,
  DEMO_TASKS,
  DEMO_WO_CATEGORIES,
} from "./content.ts";
import { DEMO_PART_CATEGORIES, DEMO_PARTS } from "./parts.ts";

function keysUnique(rows: readonly { key: string }[]): boolean {
  return new Set(rows.map((r) => r.key)).size === rows.length;
}

describe("demo plant content (contracts §33)", () => {
  it("has unique keys everywhere", () => {
    expect(keysUnique(DEMO_ASSETS)).toBe(true);
    expect(keysUnique(DEMO_LOCATIONS)).toBe(true);
    expect(keysUnique(DEMO_PEOPLE)).toBe(true);
    expect(keysUnique(DEMO_PM)).toBe(true);
    expect(keysUnique([...DEMO_ASSET_CATEGORIES])).toBe(true);
    expect(keysUnique([...DEMO_WO_CATEGORIES])).toBe(true);
    expect(keysUnique([...DEMO_PART_CATEGORIES])).toBe(true);
    expect(keysUnique(DEMO_PARTS)).toBe(true);
  });

  it("lists parents before their children", () => {
    const seen = new Set<string>();
    for (const l of DEMO_LOCATIONS) {
      if (l.parent) expect(seen.has(l.parent), l.key).toBe(true);
      seen.add(l.key);
    }
    const assets = new Set<string>();
    for (const a of DEMO_ASSETS) {
      if (a.parent) expect(assets.has(a.parent), a.key).toBe(true);
      assets.add(a.key);
    }
  });

  it("points only at things that exist", () => {
    const locations = new Set(DEMO_LOCATIONS.map((l) => l.key));
    const assets = new Set(DEMO_ASSETS.map((a) => a.key));
    const partCategories = new Set<string>(DEMO_PART_CATEGORIES.map((c) => c.key));
    for (const part of DEMO_PARTS) {
      expect(partCategories.has(part.category), part.key).toBe(true);
      for (const fit of part.fits) expect(assets.has(fit), `${part.key} fits ${fit}`).toBe(true);
      expect(part.opening, part.key).toBeGreaterThanOrEqual(1);
      if (part.min_qty !== null)
        expect(part.opening, part.key).toBeGreaterThanOrEqual(part.min_qty);
    }
    const people = new Set(DEMO_PEOPLE.map((p) => p.key));
    const assetCategories = new Set(DEMO_ASSET_CATEGORIES.map((c) => c.key));
    const woCategories = new Set<string>(DEMO_WO_CATEGORIES.map((c) => c.key));
    for (const a of DEMO_ASSETS) {
      expect(locations.has(a.location), a.key).toBe(true);
      expect(assetCategories.has(a.category), a.key).toBe(true);
    }
    for (const f of DEMO_FAULTS) {
      expect(assets.has(f.asset), f.asset).toBe(true);
      expect(woCategories.has(f.category), f.wo_title).toBe(true);
    }
    for (const pm of DEMO_PM) {
      expect(assets.has(pm.asset), pm.key).toBe(true);
      expect(people.has(pm.assignee), pm.key).toBe(true);
      expect(pm.checklist.length).toBeGreaterThan(0);
    }
    expect(assets.has(DEMO_MANUAL.asset)).toBe(true);
    expect(assets.has(DEMO_PROCEDURE.asset)).toBe(true);
    for (const task of DEMO_TASKS) {
      expect(assets.has(task.asset), task.key).toBe(true);
      expect(people.has(task.assignee), task.key).toBe(true);
      expect(woCategories.has(task.category), task.key).toBe(true);
      expect(task.state === "on_hold", task.key).toBe(task.hold !== undefined);
      if (task.state === "done") expect(task.cause && task.action, task.key).toBeTruthy();
    }
    for (const stop of DEMO_STOPS) {
      expect(assets.has(stop.asset), stop.note).toBe(true);
      expect(people.has(stop.reporter), stop.note).toBe(true);
    }
    expect(keysUnique(DEMO_TASKS)).toBe(true);
  });

  it("is about 150 assets with the owner's machine first", () => {
    expect(DEMO_ASSETS.length).toBeGreaterThanOrEqual(140);
    expect(DEMO_ASSETS.length).toBeLessThanOrEqual(170);
    expect(DEMO_ASSETS[0]?.name).toContain("RCF-100");
    const pl = DEMO_ASSETS.filter((a) => a.key.startsWith("pl"));
    expect(pl.length).toBeGreaterThanOrEqual(25);
  });

  it("has one person per role at least and Spanish readers", () => {
    for (const role of ["admin", "manager", "technician", "operator"] as const)
      expect(DEMO_PEOPLE.some((p) => p.role === role)).toBe(true);
    expect(DEMO_PEOPLE.some((p) => p.locale === "es")).toBe(true);
  });
});
