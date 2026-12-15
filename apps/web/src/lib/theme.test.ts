import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyAppearance,
  DEFAULT_APPEARANCE,
  isDefaultAppearance,
  LAMPS_KEY,
  readAppearance,
  saveAppearance,
  THEME_KEY,
} from "./theme.ts";

const root = document.documentElement;

afterEach(() => {
  localStorage.clear();
  delete root.dataset.theme;
  delete root.dataset.lamps;
  vi.restoreAllMocks();
});

describe("appearance", () => {
  it("starts on the light wall with the usual lamps", () => {
    expect(readAppearance()).toEqual(DEFAULT_APPEARANCE);
    expect(DEFAULT_APPEARANCE).toEqual({ theme: "light", lamps: "standard" });
  });

  it("saves, applies and reads back a choice", () => {
    saveAppearance({ theme: "dark", lamps: "cvd" });
    expect(root.dataset.theme).toBe("dark");
    expect(root.dataset.lamps).toBe("cvd");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(localStorage.getItem(LAMPS_KEY)).toBe("cvd");
    expect(readAppearance()).toEqual({ theme: "dark", lamps: "cvd" });
  });

  it("reset leaves neither attributes nor keys behind", () => {
    saveAppearance({ theme: "contrast", lamps: "cvd" });
    saveAppearance(DEFAULT_APPEARANCE);
    expect(root.dataset.theme).toBeUndefined();
    expect(root.dataset.lamps).toBeUndefined();
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(localStorage.getItem(LAMPS_KEY)).toBeNull();
    expect(isDefaultAppearance(readAppearance())).toBe(true);
  });

  it("ignores unknown stored values", () => {
    localStorage.setItem(THEME_KEY, "neon");
    localStorage.setItem(LAMPS_KEY, "rainbow");
    expect(readAppearance()).toEqual(DEFAULT_APPEARANCE);
  });

  it("keeps working when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readAppearance()).toEqual(DEFAULT_APPEARANCE);
    expect(() => saveAppearance({ theme: "auto", lamps: "standard" })).not.toThrow();
    expect(root.dataset.theme).toBe("auto");
  });

  it("applies to the element it is given", () => {
    const el = document.createElement("div");
    applyAppearance({ theme: "contrast", lamps: "standard" }, el);
    expect(el.dataset.theme).toBe("contrast");
    expect(el.dataset.lamps).toBeUndefined();
  });
});
