import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Arrival,
  loadStack,
  MAX_VISITS,
  nextStack,
  previousVisit,
  saveStack,
  type VisitStack,
} from "./nav-stack.ts";

const at = (type: Arrival["type"], key: string, pathname = `/${key}`, search = ""): Arrival => ({
  type,
  key,
  pathname,
  search,
});
const keys = (stack: VisitStack) => stack.entries.map((e) => e.key);

afterEach(() => vi.restoreAllMocks());

describe("nextStack (contracts §182.3)", () => {
  it("the first arrival, whatever its kind, is a stack of one", () => {
    expect(keys(nextStack(null, at("POP", "a")))).toEqual(["a"]);
    expect(nextStack(null, at("PUSH", "a")).cursor).toBe(0);
    expect(keys(nextStack({ entries: [], cursor: 0 }, at("REPLACE", "a")))).toEqual(["a"]);
  });

  it("a PUSH appends after the cursor", () => {
    let stack = nextStack(null, at("POP", "a"));
    stack = nextStack(stack, at("PUSH", "b"));
    stack = nextStack(stack, at("PUSH", "c"));
    expect(keys(stack)).toEqual(["a", "b", "c"]);
    expect(stack.cursor).toBe(2);
  });

  it("a PUSH after going Back cuts the entries that were ahead", () => {
    let stack = nextStack(null, at("POP", "a"));
    stack = nextStack(stack, at("PUSH", "b"));
    stack = nextStack(stack, at("PUSH", "c"));
    stack = nextStack(stack, at("POP", "a"));
    expect(stack.cursor).toBe(0);
    expect(keys(stack)).toEqual(["a", "b", "c"]); // Forward would still reach them
    stack = nextStack(stack, at("PUSH", "d"));
    expect(keys(stack)).toEqual(["a", "d"]);
    expect(stack.cursor).toBe(1);
  });

  it("a REPLACE replaces the cursor's entry and leaves the others", () => {
    let stack = nextStack(null, at("POP", "a"));
    stack = nextStack(stack, at("PUSH", "b", "/work-orders", "?mine=1"));
    stack = nextStack(stack, at("REPLACE", "b2", "/work-orders", "?mine=0"));
    expect(keys(stack)).toEqual(["a", "b2"]);
    expect(stack.entries[1]).toEqual({ key: "b2", pathname: "/work-orders", search: "?mine=0" });
    expect(stack.cursor).toBe(1);
    // …also from the middle of the stack: the entries ahead stay
    stack = nextStack(stack, at("PUSH", "c"));
    stack = nextStack(stack, at("POP", "b2"));
    stack = nextStack(stack, at("REPLACE", "b3"));
    expect(keys(stack)).toEqual(["a", "b3", "c"]);
    expect(stack.cursor).toBe(1);
  });

  it("a POP moves the cursor to the entry with that key", () => {
    let stack = nextStack(null, at("POP", "a"));
    stack = nextStack(stack, at("PUSH", "b"));
    stack = nextStack(stack, at("PUSH", "c"));
    expect(nextStack(stack, at("POP", "a")).cursor).toBe(0);
    expect(nextStack(stack, at("POP", "b")).cursor).toBe(1);
  });

  it("a POP to a key it has never seen is a stack of one", () => {
    let stack = nextStack(null, at("POP", "a"));
    stack = nextStack(stack, at("PUSH", "b"));
    const lost = nextStack(stack, at("POP", "zzz", "/assets", "?q=pump"));
    expect(keys(lost)).toEqual(["zzz"]);
    expect(lost.cursor).toBe(0);
    expect(previousVisit(lost)).toBeNull();
  });

  it("keeps at most MAX_VISITS entries, the newest", () => {
    let stack: VisitStack | null = null;
    for (let i = 0; i < MAX_VISITS + 25; i += 1) stack = nextStack(stack, at("PUSH", `k${i}`));
    expect(stack?.entries).toHaveLength(MAX_VISITS);
    expect(stack?.entries.at(-1)?.key).toBe(`k${MAX_VISITS + 24}`);
    expect(stack?.cursor).toBe(MAX_VISITS - 1);
  });
});

describe("previousVisit", () => {
  it("is the entry before the cursor, null at the start", () => {
    let stack = nextStack(null, at("POP", "a", "/work-orders", "?mine=1"));
    expect(previousVisit(stack)).toBeNull();
    stack = nextStack(stack, at("PUSH", "b", "/work-orders/X1"));
    expect(previousVisit(stack)).toEqual({ key: "a", pathname: "/work-orders", search: "?mine=1" });
    expect(previousVisit(null)).toBeNull();
  });
});

describe("the stack in sessionStorage", () => {
  it("is saved under lkup.navstack and read back", () => {
    const stack = nextStack(nextStack(null, at("POP", "a")), at("PUSH", "b"));
    saveStack(stack);
    expect(sessionStorage.getItem("lkup.navstack")).not.toBeNull();
    expect(loadStack()).toEqual(stack);
  });

  it("nothing saved, or something that is not a stack, reads as none", () => {
    expect(loadStack()).toBeNull();
    sessionStorage.setItem("lkup.navstack", "{not json");
    expect(loadStack()).toBeNull();
    sessionStorage.setItem("lkup.navstack", JSON.stringify({ entries: [{ key: 1 }], cursor: 0 }));
    expect(loadStack()).toBeNull();
    sessionStorage.setItem("lkup.navstack", JSON.stringify({ entries: [], cursor: 3 }));
    expect(loadStack()).toBeNull();
  });

  it("keeps the stack in memory when storage throws", () => {
    const stack = nextStack(nextStack(null, at("POP", "a")), at("PUSH", "b"));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    saveStack(stack);
    expect(loadStack()).toEqual(stack);
  });
});
