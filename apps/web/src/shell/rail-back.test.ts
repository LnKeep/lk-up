import { describe, expect, it } from "vitest";
import { backStep, pathOf, railParent } from "./rail-back.ts";

const ROOTS = new Set(["/", "/work-orders", "/scan", "/requests", "/assets"]);
const MORE = new Set(["/documents", "/parts", "/sync", "/settings", "/trust", "/settings/people"]);

function parent(over: Partial<Parameters<typeof railParent>[0]> = {}) {
  return railParent({
    pathname: "/work-orders/X1",
    search: "",
    roots: ROOTS,
    morePaths: MORE,
    crumbs: null,
    mapped: { kind: "to", label: "Work orders", to: "/work-orders" },
    homeLabel: "Home",
    ...over,
  });
}

describe("railParent (contracts §182.3)", () => {
  it("a root shows the brand: Home, the bar's paths, Scan", () => {
    for (const pathname of ["/", "/work-orders", "/scan", "/requests", "/assets"]) {
      expect(parent({ pathname, mapped: null }), pathname).toBeNull();
    }
  });

  it("a record's parent comes from the map", () => {
    expect(parent()).toEqual({ kind: "to", label: "Work orders", to: "/work-orders" });
  });

  it("the map's «back» reads Back", () => {
    expect(parent({ pathname: "/search", mapped: { kind: "back" } })).toEqual({ kind: "back" });
  });

  it("a screen with no parent in the map and not a root shows the brand", () => {
    expect(parent({ pathname: "/sign-in", mapped: null })).toBeNull();
  });

  it("?from=scan goes Home, ahead of the page's crumbs and the map", () => {
    const crumbs = [{ label: "Assets", to: "/assets" }];
    expect(parent({ pathname: "/assets/A1", search: "?from=scan", crumbs })).toEqual({
      kind: "to",
      label: "Home",
      to: "/",
    });
  });

  it("the page's last crumb wins over the map: a report from a machine goes back to it", () => {
    const crumbs = [
      { label: "Assets", to: "/assets" },
      { label: "Hall A", to: "/locations/1" },
    ];
    expect(parent({ pathname: "/locations/2", crumbs })).toEqual({
      kind: "to",
      label: "Hall A",
      to: "/locations/1",
    });
  });

  it("a page that gave crumbs gets «‹ Parent» even on a path the bar calls a root", () => {
    const crumbs = [{ label: "Press 4", to: "/assets/A4" }];
    expect(parent({ pathname: "/requests", crumbs, mapped: null })).toEqual({
      kind: "to",
      label: "Press 4",
      to: "/assets/A4",
    });
  });

  it("a screen of the More sheet goes to «More», ahead of the map", () => {
    expect(
      parent({ pathname: "/documents", mapped: { kind: "to", label: "Home", to: "/" } }),
    ).toEqual({ kind: "more" });
    expect(parent({ pathname: "/settings/people", mapped: null })).toEqual({ kind: "more" });
    expect(parent({ pathname: "/sync", mapped: null })).toEqual({ kind: "more" });
  });

  it("a screen below a More screen goes to that screen, not to More", () => {
    expect(
      parent({
        pathname: "/documents/D1",
        mapped: { kind: "to", label: "Documents", to: "/documents" },
      }),
    ).toEqual({
      kind: "to",
      label: "Documents",
      to: "/documents",
    });
  });

  it("tolerates a trailing slash", () => {
    expect(parent({ pathname: "/work-orders/", mapped: null })).toBeNull();
  });
});

describe("backStep", () => {
  const visit = (pathname: string) => ({ key: "k", pathname, search: "?mine=1" });
  const list = { kind: "to", label: "Work orders", to: "/work-orders" } as const;

  it("the screen before is the parent itself: Back, so the list keeps its scroll and filters", () => {
    expect(backStep(list, visit("/work-orders"))).toBe("history");
  });

  it("the screen before is something else, or there is none: go to the parent", () => {
    expect(backStep(list, visit("/"))).toEqual({ to: "/work-orders" });
    expect(backStep(list, null)).toEqual({ to: "/work-orders" });
  });

  it("compares the path only, not its query", () => {
    expect(backStep({ ...list, to: "/work-orders?mine=1" }, visit("/work-orders/"))).toBe(
      "history",
    );
  });

  it("«Back» goes Back when there is an entry before, else Home", () => {
    expect(backStep({ kind: "back" }, visit("/anything"))).toBe("history");
    expect(backStep({ kind: "back" }, null)).toEqual({ to: "/" });
  });

  it("More opens the sheet", () => {
    expect(backStep({ kind: "more" }, visit("/"))).toBe("sheet");
  });
});

describe("pathOf", () => {
  it("drops the query, the hash and a trailing slash", () => {
    expect(pathOf("/assets?x=1#a")).toBe("/assets");
    expect(pathOf("/assets/")).toBe("/assets");
    expect(pathOf("/")).toBe("/");
    expect(pathOf("")).toBe("/");
  });
});
