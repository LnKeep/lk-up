import { describe, expect, it } from "vitest";
import {
  parseWoPdfOptions,
  WO_PDF_DEFAULTS,
  woPdfOptionsOf,
  woPdfQuery,
} from "../src/wo-pdf-options.ts";

describe("what a work order PDF includes (contracts §135.6)", () => {
  it("the defaults: everything the sheet always had, no comments, regular photos", () => {
    expect(parseWoPdfOptions({})).toEqual(WO_PDF_DEFAULTS);
    expect(WO_PDF_DEFAULTS).toEqual({
      cost: true,
      history: true,
      custom: true,
      comments: false,
      signoff: true,
      photos: "regular",
    });
  });

  it("reads 0/1, true/false, yes/no, on/off; an unknown value or size is the default", () => {
    expect(
      parseWoPdfOptions({ cost: "0", history: "false", comments: "yes", photos: "none" }),
    ).toEqual({
      ...WO_PDF_DEFAULTS,
      cost: false,
      history: false,
      comments: true,
      photos: "none",
    });
    expect(parseWoPdfOptions({ signoff: "OFF", photos: "Large", custom: "maybe" })).toEqual({
      ...WO_PDF_DEFAULTS,
      signoff: false,
      photos: "large",
    });
    expect(parseWoPdfOptions({ photos: "huge", lang: "en" })).toEqual(WO_PDF_DEFAULTS);
  });

  it("woPdfQuery names only what differs, in a fixed order, and parses back", () => {
    expect(woPdfQuery(WO_PDF_DEFAULTS)).toBe("");
    expect(woPdfQuery({})).toBe("");
    const picked = { ...WO_PDF_DEFAULTS, cost: false, comments: true, photos: "small" as const };
    expect(woPdfQuery(picked)).toBe("cost=0&comments=1&photos=small");
    expect(parseWoPdfOptions(Object.fromEntries(new URLSearchParams(woPdfQuery(picked))))).toEqual(
      picked,
    );
  });

  it("woPdfOptionsOf takes what a device stored and ignores the rest", () => {
    expect(woPdfOptionsOf(null)).toEqual(WO_PDF_DEFAULTS);
    expect(woPdfOptionsOf("x")).toEqual(WO_PDF_DEFAULTS);
    expect(woPdfOptionsOf({ cost: false, photos: "large", extra: 1, history: "no" })).toEqual({
      ...WO_PDF_DEFAULTS,
      cost: false,
      photos: "large",
    });
    expect(woPdfOptionsOf({ photos: "giant" })).toEqual(WO_PDF_DEFAULTS);
  });
});
