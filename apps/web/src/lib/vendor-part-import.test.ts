// Contracts §101.5: the vendor price import — headers in English and Spanish, the part by code in
// the row's scope, the vendor by name (never created), the §71 upsert, a preferred row unmarking
// the scope's preferred offer first, the problems that keep a row out, and the round trip:
// `vendor-parts.csv` as the server writes it imports back without a single write (property).

import { csvNumber, unitPriceText } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.ts";
import {
  autoMapVendorPartColumns,
  type ImportPart,
  planVendorPartImport,
  type VendorPartImportContext,
} from "./vendor-part-import.ts";
import type { VendorPartRow } from "./vendor-parts.ts";
import type { VendorRow } from "./vendors.ts";

const S1 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const S2 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";
const HEADER =
  "part_code,part,vendor,site,vendor_part_no,unit_price,lead_time_days,min_order_qty,preferred,note";

function vendor(id: string, site_id: string | null, name: string, deleted = false): VendorRow {
  return {
    id,
    site_id,
    name,
    contact: null,
    phone: null,
    email: null,
    website: null,
    note: null,
    deleted,
  };
}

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

const PARTS: ImportPart[] = [
  { id: "P1", site_id: S1, code: "P-0001", name: "Belt" },
  { id: "P2", site_id: null, code: "P-0002", name: "Bearing" },
  { id: "P3", site_id: S2, code: "P-0003", name: "Oil" },
  { id: "P4", site_id: S1, code: "P-0004", name: "Fuse" },
  { id: "P5", site_id: S2, code: "P-0004", name: "Fuse B" },
];
const VENDORS = [
  vendor("V1", S1, "Acme"),
  vendor("V2", null, "Global Bearings"),
  vendor("V3", S2, "Norte SA"),
  vendor("V4", S1, "Gone Co", true),
];
const SITES = [
  { id: S1, name: "Main plant", code: "MP" },
  { id: S2, name: "Planta Norte", code: null },
];

function context(offers: VendorPartRow[] = [], mayWrite = (_s: string | null) => true) {
  return { parts: PARTS, vendors: VENDORS, offers, sites: SITES, mayWrite };
}

function plan(csv: string, ctx: VendorPartImportContext = context()) {
  const rows = parseCsv(csv).rows;
  return planVendorPartImport(rows, autoMapVendorPartColumns(rows[0] ?? []), ctx);
}

describe("the vendor price import (contracts §101.5)", () => {
  it("maps the export's header and Spanish words", () => {
    expect(autoMapVendorPartColumns(HEADER.split(","))).toEqual(HEADER.split(","));
    expect(
      autoMapVendorPartColumns(["Código", "Proveedor", "Sitio", "Precio", "Plazo", "Preferido"]),
    ).toEqual(["part_code", "vendor", "site", "unit_price", "lead_time_days", "preferred"]);
  });

  it("creates offers in the part's scope; an org-wide part takes All sites or one site", () => {
    const p = plan(
      `${HEADER}\nP-0001,,Acme,,AC-1,12.5,5,10,yes,\nP-0002,,Global Bearings,All sites,,0.0351,,,,\nP-0002,,Acme,Main plant,,3,,,,`,
    );
    expect(p.map((r) => r.action)).toEqual(["new", "new", "new"]);
    expect(p[0]?.writes).toEqual([
      {
        kind: "create",
        entity_id: null,
        payload: {
          site_id: S1,
          part_id: "P1",
          vendor_id: "V1",
          vendor_part_no: "AC-1",
          unit_price: 12.5,
          lead_time_days: 5,
          min_order_qty: 10,
          preferred: true,
        },
      },
    ]);
    expect(p[1]?.site_id).toBeNull();
    expect(p[2]?.site_id).toBe(S1);
  });

  it("problems: unknown or ambiguous part, unknown or deleted vendor, out of scope, not allowed, bad cells", () => {
    const p = plan(
      [
        HEADER,
        ",,Acme,,,,,,,",
        "P-9999,,Acme,,,,,,,",
        "P-0004,,Acme,,,,,,,",
        "P-0001,,Nobody,,,,,,,",
        "P-0001,,Gone Co,,,,,,,",
        "P-0001,,Norte SA,,,,,,,",
        "P-0001,,Acme,Planta Norte,,,,,,",
        "P-0002,,Acme,All sites,,,,,,",
        "P-0001,,Acme,,,1.23456,2.5,0,maybe,",
        "P-0001,,Acme,Mars,,,,,,",
      ].join("\n"),
    );
    expect(p.map((r) => r.problems.map((x) => x.kind))).toEqual([
      ["part_missing"],
      ["part_not_found"],
      ["part_ambiguous"],
      ["vendor_not_found"],
      ["vendor_not_found"],
      ["out_of_scope"],
      ["out_of_scope"],
      ["out_of_scope"],
      ["invalid", "invalid", "invalid", "invalid"],
      ["unknown_site"],
    ]);
    // the part named with its site resolves; a site the person may not write is refused
    const named = plan(
      `${HEADER}\nP-0004,,Norte SA,Planta Norte,,,,,,`,
      context([], (s) => s !== S2),
    );
    expect(named[0]?.problems.map((x) => x.kind)).toEqual(["not_allowed"]);
  });

  it("upsert: only the filled cells that differ; a preferred row unmarks the scope's preferred offer first", () => {
    const existing = [
      offer("O1", { vendor_id: "V1", unit_price: 12.5, preferred: true }),
      offer("O2", { vendor_id: "V2", unit_price: 11 }),
    ];
    const p = plan(
      `${HEADER}\nP-0001,,Acme,,,12.5,,,,\nP-0001,,Global Bearings,,,11.2,7,,yes,`,
      context(existing),
    );
    expect(p[0]?.action).toBe("unchanged");
    expect(p[1]?.action).toBe("update");
    expect(p[1]?.writes).toEqual([
      { kind: "update", entity_id: "O1", payload: { preferred: false } },
      {
        kind: "update",
        entity_id: "O2",
        payload: { unit_price: 11.2, lead_time_days: 7, preferred: true },
      },
    ]);
    // two rows for one offer, two preferred rows for one part and scope: neither is imported
    const twice = plan(`${HEADER}\nP-0001,,Acme,,,1,,,,\nP-0001,,acme,,,2,,,,`);
    expect(twice.map((r) => r.problems.map((x) => x.kind))).toEqual([
      ["duplicate_offer"],
      ["duplicate_offer"],
    ]);
    const two = plan(`${HEADER}\nP-0001,,Acme,,,1,,,yes,\nP-0001,,Global Bearings,,,2,,,yes,`);
    expect(two.map((r) => r.problems.map((x) => x.kind))).toEqual([
      ["two_preferred"],
      ["two_preferred"],
    ]);
  });

  it("property: vendor-parts.csv as the server writes it imports back without a write", () => {
    const arbOffer = fc.record({
      part: fc.constantFrom("P1", "P2", "P3"),
      vendor: fc.constantFrom("V1", "V2", "V3"),
      scope: fc.constantFrom<string | null>(S1, S2, null),
      no: fc.option(fc.constantFrom("AC-1", "X 77", "+12"), { nil: null }),
      price: fc.option(
        fc.integer({ min: 0, max: 10_000_000 }).map((n) => n / 10_000),
        { nil: null },
      ),
      lead: fc.option(fc.integer({ min: 0, max: 3650 }), { nil: null }),
      moq: fc.option(
        fc.integer({ min: 1, max: 5000 }).map((n) => n / 4),
        { nil: null },
      ),
      preferred: fc.boolean(),
      note: fc.option(fc.constantFrom("Box of 10", 'Say "hi", then go'), { nil: null }),
    });
    fc.assert(
      fc.property(fc.array(arbOffer, { maxLength: 8 }), (raw) => {
        // the state the authority would allow: in scope, one per key, one preferred per part+scope
        const offers: VendorPartRow[] = [];
        for (const [i, o] of raw.entries()) {
          const part = PARTS.find((p) => p.id === o.part);
          const v = VENDORS.find((x) => x.id === o.vendor);
          if (!part || !v) continue;
          if (part.site_id !== null && o.scope !== part.site_id) continue;
          if (v.site_id !== null && v.site_id !== o.scope) continue;
          if (
            offers.some(
              (x) => x.part_id === o.part && x.vendor_id === o.vendor && x.site_id === o.scope,
            )
          )
            continue;
          const pref =
            o.preferred &&
            !offers.some((x) => x.part_id === o.part && x.site_id === o.scope && x.preferred);
          offers.push(
            offer(`O${i}`, {
              part_id: o.part,
              vendor_id: o.vendor,
              site_id: o.scope,
              vendor_part_no: o.no,
              unit_price: o.price,
              lead_time_days: o.lead,
              min_order_qty: o.moq,
              preferred: pref,
              note: o.note,
            }),
          );
        }
        const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        const guard = (v: string) => (/^[=+\-@]/.test(v) ? `'${v}` : v);
        const lines = offers.map((o) => {
          const part = PARTS.find((p) => p.id === o.part_id) as ImportPart;
          const v = VENDORS.find((x) => x.id === o.vendor_id) as VendorRow;
          const site =
            o.site_id === null ? "All sites" : (SITES.find((s) => s.id === o.site_id)?.name ?? "");
          return [
            part.code ?? "",
            part.name,
            v.name,
            site,
            guard(o.vendor_part_no ?? ""),
            unitPriceText(o.unit_price),
            o.lead_time_days === null ? "" : String(o.lead_time_days),
            csvNumber(o.min_order_qty),
            o.preferred ? "yes" : "",
            o.note ?? "",
            o.id,
          ]
            .map(q)
            .join(",");
        });
        const p = plan([`${HEADER},id`, ...lines].join("\n"), context(offers));
        return p.length === offers.length && p.every((r) => r.action === "unchanged");
      }),
      { numRuns: 300 },
    );
  });
});
