// Contracts §84.1: the vendor import — headers in English and Spanish, the scope from the `site`
// column, the upsert of §71 (a name of the same scope updates only the filled cells that differ),
// problems that keep a row out, and the round trip: `vendors.csv` as the server writes it (its
// formula guard included) imports back without a single write (property).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.ts";
import {
  autoMapVendorColumns,
  planVendorImport,
  type VendorImportContext,
} from "./vendor-import.ts";
import type { VendorRow } from "./vendors.ts";

const S1 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const S2 = "01J9Z3M4Q8R2T6V0W5X7Y9ZS02";

function vendor(id: string, site_id: string | null, name: string, extra: Partial<VendorRow> = {}) {
  return {
    id,
    site_id,
    name,
    contact: null,
    phone: null,
    email: null,
    website: null,
    note: null,
    deleted: false,
    ...extra,
  } satisfies VendorRow;
}

const ctx: VendorImportContext = {
  vendors: [
    vendor("V1", S1, "Acme", { phone: "+1 555 0100" }),
    vendor("V2", null, "Global Bearings"),
    vendor("V3", S1, "Old Co", { deleted: true }),
  ],
  sites: [
    { id: S1, name: "Main plant", code: "MP" },
    { id: S2, name: "Planta Norte", code: null },
  ],
  defaultScope: S1,
  scopes: [null, S1],
};

describe("the vendor import (contracts §84.1)", () => {
  it("maps English and Spanish headers", () => {
    expect(
      autoMapVendorColumns([
        "Proveedor",
        "Sitio",
        "Contacto",
        "Teléfono",
        "Correo",
        "Web",
        "Notas",
        "x",
      ]),
    ).toEqual(["name", "site", "contact", "phone", "email", "website", "note", null]);
  });

  it("new, update, unchanged and problems; a name twice in one scope keeps both rows out", () => {
    const rows = [
      ["name", "site", "phone", "email"],
      ["acme", "", "+1 555 0199", ""],
      ["Global Bearings", "All sites", "", ""],
      ["Bolt Co", "MP", "", "orders@bolt.example"],
      ["Old Co", "", "", ""],
      ["North", "Planta Norte", "", ""],
      ["Somewhere", "Moon base", "", ""],
      ["", "", "1", ""],
      ["Twice", "", "", ""],
      ["twice", "Main plant", "", ""],
      ["Bad mail", "", "", "nope"],
    ];
    const plan = planVendorImport(rows, autoMapVendorColumns(rows[0] ?? []), ctx);
    expect(plan.map((p) => [p.row, p.action, p.problems.map((x) => x.kind)])).toEqual([
      [2, "update", []],
      [3, "unchanged", []],
      [4, "new", []],
      [5, "new", []],
      [6, "problem", ["not_allowed"]],
      [7, "problem", ["unknown_site"]],
      [8, "problem", ["name_missing"]],
      [9, "problem", ["duplicate_name"]],
      [10, "problem", ["duplicate_name"]],
      [11, "problem", ["invalid"]],
    ]);
    expect(plan[0]?.write).toEqual({
      kind: "update",
      entity_id: "V1",
      payload: { phone: "+1 555 0199" },
    });
    expect(plan[2]?.write).toEqual({
      kind: "create",
      entity_id: null,
      payload: { name: "Bolt Co", site_id: S1, email: "orders@bolt.example" },
    });
    // a deleted vendor's name is free again: a new one
    expect(plan[3]?.write?.payload).toEqual({ name: "Old Co", site_id: S1 });
  });

  it("property: vendors.csv as the server writes it imports back with no write", () => {
    // the server's CSV cell (export.ts `csvValue`): a leading = + - @ gets a `'`, quotes when needed
    const cellOf = (value: string) => {
      const safe = /^-\d+(\.\d+)?$/.test(value)
        ? value
        : /^[=+\-@]/.test(value)
          ? `'${value}`
          : value;
      return /[,"\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replaceAll('"', '""')}"` : safe;
    };
    const text = fc.stringMatching(/^[A-Za-z0-9+@=-][A-Za-z0-9 ,.+@-]{0,15}[A-Za-z0-9]$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            name: fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ,]{0,15}[A-Za-z0-9]$/),
            org: fc.boolean(),
            contact: fc.option(text, { nil: null }),
            phone: fc.option(fc.stringMatching(/^\+?[0-9][0-9 ]{2,14}[0-9]$/), { nil: null }),
            note: fc.option(text, { nil: null }),
          }),
          { selector: (v) => `${v.org}:${v.name.trim().toLowerCase()}`, maxLength: 8 },
        ),
        (list) => {
          const vendors = list.map((v, i) =>
            vendor(`V${i}`, v.org ? null : S1, v.name, {
              contact: v.contact,
              phone: v.phone,
              note: v.note,
            }),
          );
          const header = ["name", "site", "contact", "phone", "email", "website", "note", "id"];
          const lines = [
            header.join(","),
            ...vendors.map((v) =>
              [
                v.name,
                v.site_id === null ? "All sites" : "Main plant",
                v.contact ?? "",
                v.phone ?? "",
                "",
                "",
                v.note ?? "",
                v.id,
              ]
                .map(cellOf)
                .join(","),
            ),
          ];
          const rows = parseCsv(`${lines.join("\r\n")}\r\n`).rows;
          const plan = planVendorImport(rows, autoMapVendorColumns(rows[0] ?? []), {
            ...ctx,
            vendors,
          });
          return plan.every((p) => p.action === "unchanged" && p.write === null);
        },
      ),
      { numRuns: 300 },
    );
  });
});
