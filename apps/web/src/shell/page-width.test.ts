// Contracts §188.5: a record or a form holds to 1 100 px of text; Home, the lists, the calendar, the
// reports, the imports and the label sheets take the whole content width. One table of route
// patterns, read the way `parents.test.ts` reads the router.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NARROW_ROUTES, pageWidth, WIDE_ROUTES } from "./page-width.ts";

const ROUTER = readFileSync(resolve(import.meta.dirname, "../router.tsx"), "utf8");

/** Every route pattern of `router.tsx` (read as `help/help.test.ts` reads it). */
function routerPaths(): string[] {
  const paths = [...ROUTER.matchAll(/\bpath:\s*"([^"]*)"/g)].map((m) => m[1] ?? "");
  const out = paths.filter((p) => p !== "/").map((p) => p.replace(/^\//, ""));
  if (/\bindex:\s*true\b/.test(ROUTER)) out.push("");
  return out;
}

/** A concrete URL for a pattern (`assets/:id/edit` → `/assets/X1/edit`). */
function sample(pattern: string): string {
  return `/${pattern.replace(/:[a-zA-Z]+/g, "X1")}`;
}

describe("the page width table (contracts §188.5)", () => {
  it("the router is read: it has the pages we know", () => {
    const paths = routerPaths();
    expect(paths).toContain("work-orders/:id");
    expect(paths).toContain("settings/people/:id");
    expect(paths).toContain("parts/import");
  });

  it("every pattern is a route of router.tsx, and none is in the table twice", () => {
    const routed = new Set(routerPaths());
    const all = [...NARROW_ROUTES, ...WIDE_ROUTES];
    expect(all.filter((p) => !routed.has(p))).toEqual([]);
    expect(all.filter((p, i) => all.indexOf(p) !== i)).toEqual([]);
  });

  it("a record is narrow, its list is wide", () => {
    expect(pageWidth("/work-orders/X1")).toBe("narrow");
    expect(pageWidth("/work-orders")).toBe("wide");
    expect(pageWidth("/assets/X1")).toBe("narrow");
    expect(pageWidth("/assets")).toBe("wide");
    expect(pageWidth("/parts/counts/X1")).toBe("narrow");
    expect(pageWidth("/documents/restricted/X1")).toBe("narrow");
    expect(pageWidth("/certificates/X1")).toBe("narrow");
  });

  it("the forms are narrow, and so is every :id/edit", () => {
    for (const path of [
      "/assets/new",
      "/assets/from-template",
      "/work-orders/new",
      "/requests/new",
      "/remarks/new",
      "/assets/X1/edit",
      "/work-orders/X1/edit",
      "/parts/X1/edit",
    ]) {
      expect(pageWidth(path), path).toBe("narrow");
    }
  });

  it("Settings and the screens of one task are narrow", () => {
    expect(pageWidth("/settings")).toBe("narrow");
    expect(pageWidth("/settings/people/X1")).toBe("narrow");
    expect(pageWidth("/settings/people")).toBe("narrow");
    for (const path of ["/sign-in", "/trust", "/connect", "/scan", "/sync", "/whats-new"]) {
      expect(pageWidth(path), path).toBe("narrow");
    }
  });

  it("Home, the lists, the reports, the imports and the label sheets are wide", () => {
    for (const path of [
      "/",
      "/free",
      "/search",
      "/notifications",
      "/calendar",
      "/reports",
      "/reports/new",
      "/reports/saved/X1",
      "/reports/dashboards/X1",
      "/parts/import",
      "/assets/import",
      "/work-orders/import",
      "/pm/import",
      "/downtime/import",
      "/settings/people/import",
      "/assets/labels",
      "/locations/labels",
      "/parts/labels",
      "/parts/counts",
      "/purchase-orders",
      "/no-such-page",
    ]) {
      expect(pageWidth(path), path).toBe("wide");
    }
  });

  it("a static wide page wins over the :id page beside it", () => {
    for (const pattern of WIDE_ROUTES) expect(pageWidth(sample(pattern)), pattern).toBe("wide");
    for (const pattern of NARROW_ROUTES) expect(pageWidth(sample(pattern)), pattern).toBe("narrow");
  });

  it("no record, form or settings page of the router is left wide by mistake", () => {
    const forgotten: string[] = [];
    for (const pattern of routerPaths()) {
      const first = pattern.split("/")[0] ?? "";
      // outside the shell's frame, or reports (tables and charts): wide on purpose
      if (["reports", "c", "s", "*"].includes(first) || pattern === "") continue;
      const last = pattern.split("/").at(-1) ?? "";
      const form = last === "new" || last === "edit";
      const record = last.startsWith(":");
      const settings = first === "settings";
      if (!(form || record || settings)) continue;
      if (!NARROW_ROUTES.includes(pattern) && !WIDE_ROUTES.includes(pattern))
        forgotten.push(pattern);
    }
    expect(forgotten, "decide narrow or wide in src/shell/page-width.ts").toEqual([]);
  });
});
