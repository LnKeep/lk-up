// Contracts §101.6–101.8: a vendor document's state on a day, the documents that decide a vendor's
// kinds (a renewal silences the old one), and the insurance warning handed to §99 (SGN).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  calendarDaysBetween,
  decidesVendorKind,
  decidingDocuments,
  type VendorDocLike,
  vendorDocState,
  vendorInsuranceWarning,
} from "../src/vendor-docs.ts";

const doc = (id: string, valid_until: string | null, extra: Partial<VendorDocLike> = {}) => ({
  id,
  vendor_id: "V1",
  kind: "insurance",
  valid_until,
  ...extra,
});

describe("vendor documents (contracts §101.6)", () => {
  it("the state on a day: open, valid, expiring in the last 30 days, expired after the last day", () => {
    expect(vendorDocState(null, "2026-10-02")).toEqual({ state: "open", days: null });
    expect(vendorDocState("2026-12-31", "2026-10-02")).toEqual({ state: "valid", days: 90 });
    expect(vendorDocState("2026-11-01", "2026-10-02")).toEqual({ state: "expiring", days: 30 });
    expect(vendorDocState("2026-11-02", "2026-10-02")).toEqual({ state: "valid", days: 31 });
    expect(vendorDocState("2026-10-02", "2026-10-02")).toEqual({ state: "expiring", days: 0 });
    expect(vendorDocState("2026-10-01", "2026-10-02")).toEqual({ state: "expired", days: -1 });
    expect(calendarDaysBetween("2027-02-27", "2027-03-01")).toBe(2);
  });

  it("the deciding document: no date beats a date, a later date an earlier one; deleted rows never decide", () => {
    const old = doc("A", "2026-10-10");
    const renewal = doc("B", "2027-10-10");
    const license = doc("C", "2026-10-05", { kind: "license" });
    expect(decidingDocuments([old, renewal, license]).map((d) => d.id)).toEqual(["B", "C"]);
    expect(decidesVendorKind(old, [old, renewal])).toBe(false);
    expect(decidesVendorKind(renewal, [old, renewal])).toBe(true);
    expect(decidesVendorKind(old, [old, { ...renewal, deleted: true }])).toBe(true);
    expect(decidesVendorKind(old, [old, doc("D", null)])).toBe(false);
    // the same date: the lower id
    expect(decidesVendorKind(doc("E", "2026-10-10"), [old, doc("E", "2026-10-10")])).toBe(false);
  });

  it("the insurance warning: missing, expired, expiring; none while valid beyond 30 days or open", () => {
    const today = "2026-10-02";
    expect(vendorInsuranceWarning([], "V1", today)).toEqual({
      state: "missing",
      kind: "insurance",
      document_id: null,
      valid_until: null,
      days: null,
    });
    expect(vendorInsuranceWarning([doc("A", "2026-09-30")], "V1", today)).toMatchObject({
      state: "expired",
      document_id: "A",
      days: -2,
    });
    expect(vendorInsuranceWarning([doc("A", "2026-10-12")], "V1", today)).toMatchObject({
      state: "expiring",
      days: 10,
    });
    expect(vendorInsuranceWarning([doc("A", "2027-01-01")], "V1", today)).toBeNull();
    expect(vendorInsuranceWarning([doc("A", null)], "V1", today)).toBeNull();
    // a renewal silences the expired one; a licence is not insurance
    expect(
      vendorInsuranceWarning([doc("A", "2026-09-30"), doc("B", "2027-09-30")], "V1", today),
    ).toBeNull();
    expect(
      vendorInsuranceWarning([doc("A", "2027-01-01", { kind: "license" })], "V1", today)?.state,
    ).toBe("missing");
  });

  it("property: the warning of a vendor never depends on other vendors' rows", () => {
    const arbDate = fc
      .integer({ min: 0, max: 800 })
      .map((n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10));
    const arbDoc = fc.record({
      id: fc.constantFrom("A", "B", "C", "D", "E"),
      vendor_id: fc.constantFrom("V1", "V2"),
      kind: fc.constantFrom("insurance", "license"),
      valid_until: fc.option(arbDate, { nil: null }),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(arbDoc, { maxLength: 8 }), arbDate, (rows, today) => {
        const all = vendorInsuranceWarning(rows, "V1", today);
        const own = vendorInsuranceWarning(
          rows.filter((r) => r.vendor_id === "V1"),
          "V1",
          today,
        );
        return JSON.stringify(all) === JSON.stringify(own);
      }),
      { numRuns: 500 },
    );
  });
});
