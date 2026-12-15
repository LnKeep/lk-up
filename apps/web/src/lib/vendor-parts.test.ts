// Contracts §101.1–101.4 in the app: the preferred offer a Reorder line reads for a site, the
// offer form's checks (the authority's scope, duplicate and four-place rules repeated), the
// writes that save it (a preferred one unmarks the scope's other first), «Make preferred», and a
// vendor's scope change carrying its documents. A property: applying the planned writes in order
// never leaves two preferred offers of one part and scope.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { vendorScopeWrites } from "./vendor-docs.ts";
import {
  checkOfferForm,
  makePreferredWrites,
  type OfferForm,
  offerForm,
  offerScopes,
  offerWrites,
  preferredOffer,
  type VendorPartRow,
} from "./vendor-parts.ts";
import type { VendorRow } from "./vendors.ts";

const S1 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const S2 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";

function vendor(id: string, site_id: string | null, deleted = false): VendorRow {
  return {
    id,
    site_id,
    name: id,
    contact: null,
    phone: null,
    email: null,
    website: null,
    note: null,
    deleted,
  };
}
const VENDORS = new Map(
  [vendor("V1", S1), vendor("V2", null), vendor("V3", S2), vendor("VX", S1, true)].map((v) => [
    v.id,
    v,
  ]),
);

function offer(id: string, extra: Partial<VendorPartRow>): VendorPartRow {
  return {
    id,
    site_id: S1,
    part_id: "P1",
    vendor_id: "V1",
    vendor_part_no: null,
    unit_price: null,
    lead_time_days: null,
    min_order_qty: null,
    preferred: false,
    note: null,
    deleted: false,
    ...extra,
  };
}

const sitePart = { id: "P1", site_id: S1 };
const sharedPart = { id: "P2", site_id: null };

describe("vendor prices in the app (contracts §101.1–101.4)", () => {
  it("the preferred offer of a site first, else the org-wide one; never a deleted vendor's or an unmarked one", () => {
    const offers = [
      offer("A", { part_id: "P2", site_id: null, vendor_id: "V2", preferred: true }),
      offer("B", { part_id: "P2", site_id: S1, vendor_id: "V1", preferred: true }),
      offer("C", { part_id: "P2", site_id: S2, vendor_id: "V3", preferred: false }),
      offer("D", { part_id: "P1", vendor_id: "VX", preferred: true }),
      offer("E", { part_id: "P1", vendor_id: "V2", preferred: false }),
    ];
    expect(preferredOffer(offers, sharedPart, S1, VENDORS)?.id).toBe("B");
    expect(preferredOffer(offers, sharedPart, S2, VENDORS)?.id).toBe("A");
    expect(preferredOffer(offers, sharedPart, null, VENDORS)?.id).toBe("A");
    expect(preferredOffer(offers, sitePart, S2, VENDORS)).toBeNull();
    expect(offerScopes(sitePart, [S1, S2])).toEqual([S1]);
    expect(offerScopes(sharedPart, [S1, S2])).toEqual([null, S1, S2]);
  });

  it("the form: a live vendor in scope, once per vendor and scope, four places, whole days, a positive minimum", () => {
    const ctx = { part: sitePart, offers: [offer("A", {})], vendors: VENDORS, self: null };
    const form = (extra: Partial<OfferForm>): OfferForm => ({ ...offerForm(null, S1), ...extra });
    expect(checkOfferForm(form({ vendor_id: "" }), ctx)?.problem).toBe("vendor");
    expect(checkOfferForm(form({ vendor_id: "VX" }), ctx)?.problem).toBe("vendor");
    expect(checkOfferForm(form({ vendor_id: "V3" }), ctx)?.problem).toBe("out_of_scope");
    expect(checkOfferForm(form({ vendor_id: "V1" }), ctx)?.problem).toBe("duplicate");
    expect(checkOfferForm(form({ vendor_id: "V1" }), { ...ctx, self: "A" })).toBeNull();
    expect(checkOfferForm(form({ vendor_id: "V2", unit_price: "1,2345" }), ctx)).toBeNull();
    expect(checkOfferForm(form({ vendor_id: "V2", unit_price: "1.23456" }), ctx)?.problem).toBe(
      "price_places",
    );
    expect(checkOfferForm(form({ vendor_id: "V2", unit_price: "-1" }), ctx)?.problem).toBe("price");
    expect(checkOfferForm(form({ vendor_id: "V2", lead_time_days: "2.5" }), ctx)?.problem).toBe(
      "lead_time",
    );
    expect(checkOfferForm(form({ vendor_id: "V2", min_order_qty: "0" }), ctx)?.problem).toBe(
      "min_order",
    );
    // an org-wide part: an org-wide offer only from an org-wide vendor
    const shared = { part: sharedPart, offers: [], vendors: VENDORS, self: null };
    expect(checkOfferForm({ ...offerForm(null, null), vendor_id: "V1" }, shared)?.problem).toBe(
      "out_of_scope",
    );
    expect(checkOfferForm({ ...offerForm(null, S1), vendor_id: "V1" }, shared)).toBeNull();
  });

  it("the writes: a create with the filled fields; a preferred one unmarks the scope's other first; an update only what changed", () => {
    const existing = [offer("A", { preferred: true }), offer("B", { vendor_id: "V2" })];
    const created = offerWrites(
      { ...offerForm(null, S1), vendor_id: "V2", unit_price: "12.5", preferred: true },
      { partId: "P1", before: null, offers: [offer("A", { preferred: true })] },
    );
    expect(created).toEqual([
      { entity: "vendor_part", entity_id: "A", kind: "update", payload: { preferred: false } },
      {
        entity: "vendor_part",
        kind: "create",
        payload: { site_id: S1, part_id: "P1", vendor_id: "V2", unit_price: 12.5, preferred: true },
      },
    ]);
    const before = existing[1] as VendorPartRow;
    expect(
      offerWrites(
        { ...offerForm(before, S1), lead_time_days: "7" },
        {
          partId: "P1",
          before,
          offers: existing,
        },
      ),
    ).toEqual([
      { entity: "vendor_part", entity_id: "B", kind: "update", payload: { lead_time_days: 7 } },
    ]);
    expect(makePreferredWrites(before, existing)).toEqual([
      { entity: "vendor_part", entity_id: "A", kind: "update", payload: { preferred: false } },
      { entity: "vendor_part", entity_id: "B", kind: "update", payload: { preferred: true } },
    ]);
  });

  it("property: Make preferred in any order never leaves two preferred offers of one part and scope", () => {
    const arbOffers = fc.array(
      fc.record({
        part: fc.constantFrom("P1", "P2"),
        scope: fc.constantFrom<string | null>(S1, S2, null),
        preferred: fc.boolean(),
      }),
      { minLength: 1, maxLength: 8 },
    );
    fc.assert(
      fc.property(arbOffers, fc.array(fc.nat({ max: 7 }), { maxLength: 10 }), (raw, picks) => {
        // a valid start: at most one preferred per part and scope
        const rows: VendorPartRow[] = [];
        for (const [i, r] of raw.entries()) {
          const taken = rows.some(
            (o) => o.part_id === r.part && o.site_id === r.scope && o.preferred,
          );
          rows.push(
            offer(`O${i}`, { part_id: r.part, site_id: r.scope, preferred: r.preferred && !taken }),
          );
        }
        for (const pick of picks) {
          const target = rows[pick % rows.length] as VendorPartRow;
          for (const w of makePreferredWrites(target, rows)) {
            const row = rows.find((o) => o.id === w.entity_id) as VendorPartRow;
            row.preferred = (w.payload as { preferred: boolean }).preferred;
            // after each single write: never two preferred in one part and scope
            const keys = rows.filter((o) => o.preferred).map((o) => `${o.part_id}|${o.site_id}`);
            if (new Set(keys).size !== keys.length) return false;
          }
          if (!target.preferred) return false;
        }
        return true;
      }),
      { numRuns: 300 },
    );
  });

  it("a vendor's scope change carries its live documents", () => {
    const docs = [
      { id: "D1", vendor_id: "V1", site_id: S1, deleted: false },
      { id: "D2", vendor_id: "V1", site_id: S1, deleted: true },
      { id: "D3", vendor_id: "V2", site_id: null, deleted: false },
    ].map((d) => ({
      ...d,
      kind: "insurance" as const,
      title: "COI",
      valid_until: null,
      note: null,
    }));
    expect(vendorScopeWrites("V1", null, docs)).toEqual([
      { entity: "vendor_document", entity_id: "D1", kind: "update", payload: { site_id: null } },
    ]);
    expect(vendorScopeWrites("V1", S1, docs)).toEqual([]);
  });
});
