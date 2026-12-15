// Contracts §187.1: the screens where a pull syncs are screens of the router, and a record page or
// a form under one of them is not among them.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isPullRoute, PULL_ROUTES } from "./pull-routes.ts";

const ROUTER = readFileSync(resolve(import.meta.dirname, "../router.tsx"), "utf8");

/** Every route pattern of `router.tsx` (read as `help/help.test.ts` reads it). */
function routerPaths(): string[] {
  const paths = [...ROUTER.matchAll(/\bpath:\s*"([^"]*)"/g)].map((m) => m[1] ?? "");
  const out = paths.filter((p) => p !== "/").map((p) => p.replace(/^\//, ""));
  if (/\bindex:\s*true\b/.test(ROUTER)) out.push("");
  return out;
}

describe("the screens where a pull syncs (contracts §187.1)", () => {
  it("the router is read: it has the pages we know", () => {
    const paths = routerPaths();
    expect(paths).toContain("work-orders");
    expect(paths).toContain("work-orders/:id");
    expect(paths).toContain("");
  });

  it("every pattern is a route of router.tsx", () => {
    const routed = new Set(routerPaths());
    expect(PULL_ROUTES.filter((p) => !routed.has(p))).toEqual([]);
  });

  it("no pattern is listed twice", () => {
    expect(new Set(PULL_ROUTES).size).toBe(PULL_ROUTES.length);
  });

  it("Home and the lists pull", () => {
    for (const path of [
      "/",
      "/work-orders",
      "/requests",
      "/assets",
      "/parts",
      "/parts/counts",
      "/pm",
      "/calendar",
      "/documents",
      "/procedures",
      "/tools",
      "/purchase-orders",
      "/free",
      "/notifications",
      "/settings/people",
    ]) {
      expect(isPullRoute(path), path).toBe(true);
    }
  });

  it("a trailing slash is the same screen", () => {
    expect(isPullRoute("/work-orders/")).toBe(true);
  });

  it("records, forms, Reports and the rest do not", () => {
    for (const path of [
      "/work-orders/X1",
      "/work-orders/new",
      "/work-orders/X1/edit",
      "/assets/X1",
      "/assets/new",
      "/parts/X1",
      "/parts/counts/X1",
      "/settings",
      "/settings/people/X1",
      "/reports",
      "/sync",
      "/scan",
      "/search",
      "/sign-in",
      "/station",
      "/no/such/page",
    ]) {
      expect(isPullRoute(path), path).toBe(false);
    }
  });
});
