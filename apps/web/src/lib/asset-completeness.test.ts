import { describe, expect, it } from "vitest";
import { assetCompleteness, COMPLETENESS_CHECKS } from "./asset-completeness.ts";

// Contracts §45 item 7: ten checks, a tenth each; `missing` in the checks' order.
describe("assetCompleteness", () => {
  const full = {
    code: "A-0001",
    location_id: "01L",
    category_id: "01C",
    manufacturer: "Bosch",
    model: "X1",
    serial: "SN-1",
    criticality: "high",
    photo_blob_sha: "abc",
  };

  it("is 100 % with every field, a document and a schedule", () => {
    expect(assetCompleteness(full, { documentLinks: 2, pmSchedules: 1 })).toEqual({
      percent: 100,
      missing: [],
    });
  });

  it("is 0 % for an empty row and names every check", () => {
    expect(assetCompleteness({}, { documentLinks: 0, pmSchedules: 0 })).toEqual({
      percent: 0,
      missing: [...COMPLETENESS_CHECKS],
    });
  });

  it("counts a tenth per check and lists what is missing in order", () => {
    const r = assetCompleteness(
      { ...full, serial: "  ", photo_blob_sha: null, criticality: undefined },
      { documentLinks: 0, pmSchedules: 3 },
    );
    expect(r.percent).toBe(60);
    expect(r.missing).toEqual(["serial", "criticality", "photo", "document"]);
  });

  it("rounds to a whole percent", () => {
    expect(assetCompleteness({ code: "A" }, { documentLinks: 0, pmSchedules: 0 }).percent).toBe(10);
    expect(
      assetCompleteness(
        { code: "A", model: "m", serial: "s" },
        { documentLinks: 0, pmSchedules: 0 },
      ).percent,
    ).toBe(30);
  });
});
