// The pure parts of the shop-floor pass (contracts §137): the quick picks of the report form
// (§137.2), the work order a part sheet opens on (§137.3), and when Sign out asks (§137.5).

import type { EditableState } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { defaultWorkOrder } from "../components/UseInWorkOrder.tsx";
import { quickTitles } from "../pages/RequestNewPage.tsx";
import { alwaysConfirm } from "../shell/SignOutAction.tsx";

function state(fields: Record<string, unknown>, id = `id-${Math.random()}`): EditableState {
  return { entity: "request", entity_id: id, cls: "editable", fields } as unknown as EditableState;
}

describe("quickTitles (contracts §137.2)", () => {
  const site = "S1";
  const requests = [
    state({ site_id: site, asset_id: "A", title: "Belt slipping", created_at: 10 }),
    state({ site_id: site, asset_id: "B", title: "Leak under the press", created_at: 20 }),
    state({ site_id: site, asset_id: "A", title: "belt slipping", created_at: 30 }),
    state({ site_id: site, asset_id: "A", title: "Guard open", created_at: 40, category_id: "C1" }),
    state({ site_id: "S2", asset_id: "Z", title: "Elsewhere", created_at: 50 }),
    state({ site_id: site, asset_id: null, title: "   ", created_at: 60 }),
  ];

  it("the machine's own titles first, newest first, one per wording, then the site's", () => {
    expect(quickTitles(requests, "A", site).map((p) => p.title)).toEqual([
      "Guard open",
      "belt slipping",
      "Leak under the press",
    ]);
  });

  it("carries the category of the request the wording came from", () => {
    expect(quickTitles(requests, "A", site)[0]).toEqual({ title: "Guard open", category_id: "C1" });
  });

  it("without a machine: the site's titles; another site's never", () => {
    const titles = quickTitles(requests, null, site).map((p) => p.title);
    expect(titles).toEqual(["Guard open", "belt slipping", "Leak under the press"]);
    expect(titles).not.toContain("Elsewhere");
  });

  it("at most five", () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      state({ site_id: site, asset_id: "A", title: `Problem ${i}`, created_at: i }),
    );
    expect(quickTitles(many, "A", site)).toHaveLength(5);
  });
});

describe("defaultWorkOrder (contracts §137.3)", () => {
  const wo = (id: string, status: string) =>
    state({ status, assignee_id: "me", site_id: "S1" }, id);

  it("the work order the timer runs on wins", () => {
    const mine = [wo("w1", "open"), wo("w2", "in_progress"), wo("w3", "in_progress")];
    expect(defaultWorkOrder(mine, "w3")).toBe("w3");
  });

  it("a timer on a work order not in the list is ignored", () => {
    expect(defaultWorkOrder([wo("w1", "open"), wo("w2", "open")], "w9")).toBe("");
  });

  it("the only one in progress, else the only one at all, else nothing", () => {
    expect(defaultWorkOrder([wo("w1", "open"), wo("w2", "in_progress")], null)).toBe("w2");
    expect(defaultWorkOrder([wo("w1", "open")], null)).toBe("w1");
    expect(defaultWorkOrder([wo("w1", "open"), wo("w2", "open")], null)).toBe("");
    expect(defaultWorkOrder([], null)).toBe("");
  });
});

describe("alwaysConfirm (contracts §137.5)", () => {
  const g = globalThis as { matchMedia?: unknown; Capacitor?: unknown };
  const saved = { matchMedia: g.matchMedia, Capacitor: g.Capacitor };
  afterEach(() => {
    g.matchMedia = saved.matchMedia;
    g.Capacitor = saved.Capacitor;
  });

  it("a desktop (fine pointer, no native shell) signs out at once", () => {
    g.matchMedia = (q: string) => ({ matches: q.includes("fine") });
    g.Capacitor = undefined;
    expect(alwaysConfirm()).toBe(false);
  });

  it("a touch screen asks", () => {
    g.matchMedia = (q: string) => ({ matches: q === "(pointer: coarse)" });
    expect(alwaysConfirm()).toBe(true);
  });

  it("the phone app asks whatever the pointer", () => {
    g.matchMedia = () => ({ matches: false });
    g.Capacitor = { isNativePlatform: () => true };
    expect(alwaysConfirm()).toBe(true);
  });

  it("without matchMedia (a test runner) it signs out at once", () => {
    g.matchMedia = undefined;
    g.Capacitor = undefined;
    expect(alwaysConfirm()).toBe(false);
  });
});
