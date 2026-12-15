// Contracts §110.6: the Vendors list's Documents filter — vendors with a deciding document that
// expires within 30 days or has expired on the day — the daily digest's link
// `/settings/vendors?documents=expiring`.

import { describe, expect, it } from "vitest";
import { parseListQuery, serializeListQuery } from "../list-query.ts";
import type { VendorRow } from "../vendors.ts";
import { filterVendors, VENDOR_LIST_SPEC, vendorDocStates, vendorListRows } from "./vendors.tsx";

const TODAY = "2026-10-03";

function vendor(id: string, site_id: string | null = "S1"): VendorRow {
  return {
    id,
    site_id,
    name: id,
    contact: null,
    phone: null,
    email: null,
    website: null,
    note: null,
    deleted: false,
  } as VendorRow;
}

function doc(id: string, vendor_id: string, kind: string, valid_until: string | null) {
  return { id, vendor_id, kind, valid_until, deleted: false };
}

describe("the Documents filter (contracts §110.6)", () => {
  it("expiring: a deciding document 0–30 days ahead; expired: past; a renewal decides", () => {
    const states = vendorDocStates(
      [
        doc("d1", "acme", "insurance", "2026-10-20"),
        doc("d2", "bolt", "insurance", "2026-09-30"),
        doc("d3", "core", "insurance", "2026-10-10"),
        // core renewed its insurance: the new one decides, nothing is expiring
        doc("d4", "core", "insurance", "2027-10-10"),
        doc("d5", "dyna", "license", null),
        doc("d6", "echo", "license", "2026-11-03"),
        doc("d7", "echo", "insurance", "2026-11-02"),
        { ...doc("d8", "fizz", "insurance", "2026-10-05"), deleted: true },
      ],
      TODAY,
    );
    expect(Object.fromEntries(states)).toEqual({
      acme: ["expiring"],
      bolt: ["expired"],
      echo: ["expiring"],
    });
    const rows = vendorListRows(
      ["acme", "bolt", "core", "dyna", "echo", "fizz"].map((id) => vendor(id)),
      [],
      [],
      states,
    );
    const pick = (search: string) =>
      filterVendors(rows, parseListQuery(search, VENDOR_LIST_SPEC)).map((r) => r.id);
    expect(pick("documents=expiring")).toEqual(["acme", "echo"]);
    expect(pick("documents=expired")).toEqual(["bolt"]);
    expect(pick("documents=expiring,expired")).toEqual(["acme", "bolt", "echo"]);
    expect(pick("")).toHaveLength(6);
    // the digest's link round-trips through the list query
    const q = parseListQuery("documents=expiring", VENDOR_LIST_SPEC);
    expect(serializeListQuery(q, VENDOR_LIST_SPEC)).toBe("documents=expiring");
  });
});
