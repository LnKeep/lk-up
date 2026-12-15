// Contracts §182.2: every routed page has a parent in the one map, every static parent is a named
// screen, no chain loops, and the chains the desktop's breadcrumb line shows (§182.4) are the ones
// of the mockups.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { NOT_PAGES } from "../help/routes.ts";
import { activateLocale, i18n } from "../i18n.ts";
import { ancestorsFor, entryFor, PARENT_ROUTES, parentFor } from "./parents.ts";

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
  if (pattern === "*") return "/no-such-page/at-all";
  return `/${pattern.replace(/:[a-zA-Z]+/g, "X1")}`;
}

const words = (pathname: string) => ancestorsFor(pathname).map((a) => i18n._(a.title));

beforeAll(async () => {
  await activateLocale("en");
});

describe("the map of parents (contracts §182.2)", () => {
  it("the router is read: it has the pages we know", () => {
    const paths = routerPaths();
    expect(paths).toContain("work-orders/:id");
    expect(paths).toContain("settings/people/:id");
    expect(paths).toContain("*");
  });

  it("every routed page has an entry, and the entry is the one its URL matches", () => {
    const missing: string[] = [];
    for (const pattern of routerPaths()) {
      if (NOT_PAGES.has(pattern)) continue;
      const entry = PARENT_ROUTES[pattern];
      if (!entry) {
        missing.push(pattern);
        continue;
      }
      expect(entryFor(sample(pattern)), pattern).toBe(entry);
    }
    expect(missing, "routes without an entry in src/shell/parents.ts").toEqual([]);
  });

  it("no entry names a page the router does not have", () => {
    const routed = new Set(routerPaths());
    expect(Object.keys(PARENT_ROUTES).filter((p) => !routed.has(p))).toEqual([]);
  });

  it("every static parent is a screen of the router with a title", () => {
    for (const [pattern, entry] of Object.entries(PARENT_ROUTES)) {
      if (entry.parent === null || entry.parent === "back") continue;
      const target = PARENT_ROUTES[entry.parent.to.replace(/^\//, "")];
      expect(target, `${pattern} → ${entry.parent.to}`).toBeDefined();
      expect(target?.title, `${pattern} → ${entry.parent.to}`).toBeDefined();
      expect(entryFor(entry.parent.to), entry.parent.to).toBe(target);
    }
  });

  it("no chain loops: walking up from every page ends at a root within the map's depth", () => {
    for (const pattern of Object.keys(PARENT_ROUTES)) {
      let at = sample(pattern);
      const seen = new Set<string>();
      for (;;) {
        const parent = parentFor(at);
        if (parent === null || parent.kind === "back") break;
        expect(seen.has(parent.to), `${pattern} loops at ${parent.to}`).toBe(false);
        seen.add(parent.to);
        at = parent.to;
      }
    }
  });

  it("roots have no parent: Home, Scan and the sign-in pages; search and the not-found page go back", () => {
    for (const path of ["/", "/scan", "/sign-in", "/sign-in/reset", "/sign-in/sso"]) {
      expect(parentFor(path), path).toBeNull();
    }
    expect(parentFor("/search")).toEqual({ kind: "back" });
    expect(parentFor("/notifications")).toEqual({ kind: "back" });
    expect(parentFor("/no/such/page")).toEqual({ kind: "back" });
  });

  it("a page sits under the list it is in; the top-level screens under Home", () => {
    expect(parentFor("/work-orders/X1")).toMatchObject({ kind: "to", to: "/work-orders" });
    expect(parentFor("/work-orders/new")).toMatchObject({ kind: "to", to: "/work-orders" });
    expect(parentFor("/requests/X1")).toMatchObject({ kind: "to", to: "/requests" });
    expect(parentFor("/remarks/new")).toMatchObject({ kind: "to", to: "/requests" });
    expect(parentFor("/locations/X1")).toMatchObject({ kind: "to", to: "/assets" });
    expect(parentFor("/components/X1")).toMatchObject({ kind: "to", to: "/assets" });
    expect(parentFor("/meters/X1")).toMatchObject({ kind: "to", to: "/assets" });
    expect(parentFor("/inspections/X1")).toMatchObject({ kind: "to", to: "/assets" });
    expect(parentFor("/downtime/import")).toMatchObject({ kind: "to", to: "/reports" });
    expect(parentFor("/certificates/P1")).toMatchObject({ kind: "to", to: "/settings" });
    expect(parentFor("/whats-new")).toMatchObject({ kind: "to", to: "/settings/about" });
    expect(parentFor("/features")).toMatchObject({ kind: "to", to: "/settings/about" });
    for (const path of ["/assets", "/work-orders", "/parts", "/settings", "/free", "/sync"]) {
      expect(parentFor(path), path).toMatchObject({ kind: "to", to: "/" });
    }
    const up = parentFor("/work-orders/X1");
    expect(up?.kind === "to" ? i18n._(up.title) : null).toBe("Work orders");
  });

  it("the chains of the mockups (contracts §182.4)", () => {
    expect(words("/work-orders/X1")).toEqual(["Work orders"]);
    expect(words("/settings/people/X1")).toEqual(["Settings", "People"]);
    expect(words("/parts/counts/X1")).toEqual(["Parts", "Stock counts"]);
    expect(words("/purchase-orders/X1")).toEqual(["Parts", "Purchase orders"]);
    expect(words("/locations/X1")).toEqual(["Assets"]);
    expect(words("/whats-new")).toEqual(["Settings", "About"]);
    // a sidebar screen has nothing above it but Home, which never shows
    expect(words("/work-orders")).toEqual([]);
    expect(words("/")).toEqual([]);
    expect(words("/search")).toEqual([]);
  });

  it("the chain keeps the paths of its screens, root first", () => {
    expect(ancestorsFor("/settings/people/X1").map((a) => a.to)).toEqual([
      "/settings",
      "/settings/people",
    ]);
  });
});
