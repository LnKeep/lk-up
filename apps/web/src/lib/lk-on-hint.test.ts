// Contracts §192.1: who sees the line about LineKeeper On under Last stops, and Hide on this screen.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hideLkOnHint,
  LK_ON_HINT_KEY,
  LK_ON_URL,
  lkOnHintHidden,
  showsLkOnHint,
} from "./lk-on-hint.ts";

const BY_HAND = [{ source: "manual" }, {}];

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.localStorage?.removeItem(LK_ON_HINT_KEY);
});

describe("showsLkOnHint (contracts §192.1)", () => {
  it("a manager or an admin with stops typed by hand", () => {
    expect(showsLkOnHint({ role: "manager", stops: BY_HAND, hidden: false })).toBe(true);
    expect(showsLkOnHint({ role: "admin", stops: BY_HAND, hidden: false })).toBe(true);
  });

  it("never for a technician, an operator, a viewer or no role", () => {
    for (const role of ["technician", "operator", "viewer", null, undefined] as const) {
      expect(showsLkOnHint({ role, stops: BY_HAND, hidden: false })).toBe(false);
    }
  });

  it("not on a machine with no stop, or with any stop a device recorded", () => {
    expect(showsLkOnHint({ role: "manager", stops: [], hidden: false })).toBe(false);
    expect(
      showsLkOnHint({ role: "manager", stops: [...BY_HAND, { source: "device" }], hidden: false }),
    ).toBe(false);
  });

  it("not once hidden", () => {
    expect(showsLkOnHint({ role: "admin", stops: BY_HAND, hidden: true })).toBe(false);
  });

  it("links the site page about LineKeeper On", () => {
    expect(LK_ON_URL).toBe("https://lnkeep.tech/on");
  });
});

describe("Hide on this screen", () => {
  it("is remembered in localStorage", () => {
    expect(lkOnHintHidden()).toBe(false);
    expect(hideLkOnHint()).toBe(true);
    expect(globalThis.localStorage.getItem(LK_ON_HINT_KEY)).toBe("1");
    expect(lkOnHintHidden()).toBe(true);
  });

  it("a storage that throws counts as not hidden, and Hide says it was not kept", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(lkOnHintHidden()).toBe(false);
    expect(hideLkOnHint()).toBe(false);
  });
});
