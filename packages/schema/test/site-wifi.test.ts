// Contracts §177.1: the stored list read defensively, and the verdict on one typed name.

import { describe, expect, it } from "vitest";
import { siteWifiSsids, ssidProblem } from "../src/site-wifi.ts";

describe("siteWifiSsids", () => {
  it("reads a list of names as it is", () => {
    expect(siteWifiSsids(["Plant", "Plant guest"])).toEqual(["Plant", "Plant guest"]);
  });

  it("anything but an array reads as none", () => {
    for (const value of [null, undefined, "Plant", 7, {}, { 0: "Plant" }, true]) {
      expect(siteWifiSsids(value), String(value)).toEqual([]);
    }
  });

  it("drops what is not a name: non-strings, empty ones, repeats; trims; keeps the order", () => {
    expect(siteWifiSsids([1, null, "  ", "B", " A ", "B", "A", {}])).toEqual(["B", "A"]);
  });

  it("keeps at most ten", () => {
    const many = Array.from({ length: 14 }, (_, i) => `N${i}`);
    expect(siteWifiSsids(many)).toEqual(many.slice(0, 10));
  });
});

describe("ssidProblem", () => {
  it("a good name is fine, trimmed", () => {
    expect(ssidProblem("  Plant Wi-Fi ", [])).toBeNull();
    expect(ssidProblem("a".repeat(32), [])).toBeNull();
  });

  it("empty, too long (characters and bytes), a duplicate after the trim, a full list", () => {
    expect(ssidProblem("   ", [])).toBe("empty");
    expect(ssidProblem("a".repeat(33), [])).toBe("too_long");
    expect(ssidProblem("é".repeat(17), [])).toBe("too_long");
    expect(ssidProblem("é".repeat(16), [])).toBeNull();
    expect(ssidProblem(" Plant ", ["Plant"])).toBe("duplicate");
    expect(ssidProblem("plant", ["Plant"])).toBeNull();
    const full = Array.from({ length: 10 }, (_, i) => `N${i}`);
    expect(ssidProblem("Another", full)).toBe("full");
    // a duplicate of a name in a full list reads as the duplicate it is
    expect(ssidProblem("N3", full)).toBe("duplicate");
  });
});
