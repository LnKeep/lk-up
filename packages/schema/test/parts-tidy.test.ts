// Contracts §94: an org-wide part's limits at a site (`limitsAt`, the `part_site_limits` row in the
// matrix — read and written by the role at the row's site, like the part's compatibility rows,
// against an oracle reading `site_roles` itself, §68) and a receipt in packs (`packReceipt`).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { lineCost } from "../src/money.ts";
import { reorderQty } from "../src/parts-stock.ts";
import {
  type LimitsPart,
  limitsAt,
  limitsDiffer,
  packReceipt,
  siteLimitsIndex,
} from "../src/parts-tidy.ts";
import { type Actor, canRead, canWrite, type WriteAction } from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const ORG: LimitsPart = { id: "p-org", site_id: null, min_qty: 2, max_qty: 10 };
const SITE_PART: LimitsPart = { id: "p-a", site_id: "A", min_qty: 1, max_qty: 5 };

describe("limitsAt (contracts §94.1)", () => {
  const index = siteLimitsIndex([
    { part_id: "p-org", site_id: "B", min_qty: 6, max_qty: 30 },
    { part_id: "p-org", site_id: "C", min_qty: null, max_qty: null },
    // a row of a site part is not read: its limits are the part's own
    { part_id: "p-a", site_id: "A", min_qty: 9, max_qty: 99 },
  ]);

  it("an org-wide part reads the site's row there, its own elsewhere and when summed", () => {
    expect(limitsAt(ORG, "B", index)).toEqual({ min_qty: 6, max_qty: 30 });
    expect(limitsAt(ORG, "C", index)).toEqual({ min_qty: null, max_qty: null });
    expect(limitsAt(ORG, "A", index)).toEqual({ min_qty: 2, max_qty: 10 });
    expect(limitsAt(ORG, null, index)).toEqual({ min_qty: 2, max_qty: 10 });
    expect(limitsAt(SITE_PART, "A", index)).toEqual({ min_qty: 1, max_qty: 5 });
  });

  it("Reorder at a site reads the site's limits: min 6 max 30 on hand 4 orders 26 at B, nothing at A", () => {
    expect(reorderQty(4, limitsAt(ORG, "B", index))).toBe(26);
    expect(reorderQty(4, limitsAt(ORG, "A", index))).toBeNull();
    expect(reorderQty(0, limitsAt(ORG, "C", index))).toBeNull();
  });

  it("limitsDiffer compares both numbers, null and absent alike", () => {
    expect(limitsDiffer({ min_qty: 1, max_qty: null }, { min_qty: 1, max_qty: null })).toBe(false);
    expect(limitsDiffer({ min_qty: 1, max_qty: null }, { min_qty: 1, max_qty: 2 })).toBe(true);
    expect(limitsDiffer({ min_qty: null, max_qty: null }, { min_qty: 0, max_qty: null })).toBe(
      true,
    );
  });

  it("property: with no row for the site, any part answers its own limits", () => {
    fc.assert(
      fc.property(
        fc.option(fc.constantFrom("A", "B"), { nil: null }),
        fc.option(fc.constantFrom("A", "B", "C"), { nil: null }),
        fc.option(fc.nat(50), { nil: null }),
        fc.option(fc.nat(50), { nil: null }),
        (scope, site, min, max) => {
          const part: LimitsPart = { id: "x", site_id: scope, min_qty: min, max_qty: max };
          const rows = siteLimitsIndex(
            site === null || site === "C"
              ? []
              : [{ part_id: "y", site_id: site, min_qty: 1, max_qty: 1 }],
          );
          const got = limitsAt(part, site, rows);
          return got.min_qty === min && got.max_qty === max;
        },
      ),
    );
  });
});

describe("packReceipt (contracts §94.3)", () => {
  it("3 boxes of 10 at $25.00 a box are 30 pc at $2.50", () => {
    expect(packReceipt(3, 10, 25)).toEqual({ qty: 30, unit_cost: 2.5 });
    expect(packReceipt(2, 12, null)).toEqual({ qty: 24, unit_cost: null });
    // a price per unit to four places, never more
    expect(packReceipt(1, 3, 10)).toEqual({ qty: 3, unit_cost: 3.3333 });
    expect(packReceipt(0.5, 4, 1)).toEqual({ qty: 2, unit_cost: 0.25 });
  });

  it("nothing for packs or a size that is not positive, or a negative price", () => {
    expect(packReceipt(0, 10, 1)).toBeNull();
    expect(packReceipt(3, 0, 1)).toBeNull();
    expect(packReceipt(3, -2, 1)).toBeNull();
    expect(packReceipt(Number.NaN, 2, 1)).toBeNull();
    expect(packReceipt(3, 10, -1)).toBeNull();
  });

  it("property: the quantity is packs × size and the receipt's cost is the packs' price to the cent", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (packs, size, cents) => {
          const price = cents / 100;
          const r = packReceipt(packs, size, price);
          if (r === null || r.unit_cost === null) return false;
          // the rounding of the unit price to four places moves the total by less than
          // half a ten-thousandth per unit
          const total = r.qty * r.unit_cost;
          return (
            r.qty === packs * size && Math.abs(total - packs * price) <= r.qty * 0.00005 + 1e-6
          );
        },
      ),
    );
    expect(lineCost(30, 2.5)).toBe(75);
  });
});

// ----- the matrix (contracts §94.1): the role at the row's site -----

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({
      person: fc.constantFrom(...PEOPLE),
      a: arbSiteRole,
      b: arbSiteRole,
      c: arbSiteRole,
    })
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    }),
  fc.record({
    person_id: fc.constantFrom(...PEOPLE),
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C]),
  }),
);
const rank = (r: Role) => ROLES.indexOf(r);

/** The actor's role at a site as §68.2 words it, read from `site_roles` directly. */
function oracleRoleAt(a: Actor, site: string): Role | null {
  if (!a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  return a.site_roles?.[site] ?? a.role;
}

describe("part_site_limits in the matrix (contracts §94.1)", () => {
  it("fixtures: technicians and viewers read, managers write, operators neither", () => {
    expect(canRead(actor("technician"), "part_site_limits", ROWS.limitsA)).toBe(true);
    expect(canRead(actor("viewer"), "part_site_limits", ROWS.limitsA)).toBe(true);
    expect(canRead(actor("operator"), "part_site_limits", ROWS.limitsA)).toBe(false);
    expect(canRead(actor("manager"), "part_site_limits", ROWS.limitsSiteB)).toBe(false);
    expect(canWrite(actor("manager"), "part_site_limits", "create", ROWS.limitsA).ok).toBe(true);
    expect(canWrite(actor("technician"), "part_site_limits", "update", ROWS.limitsA).ok).toBe(
      false,
    );
    expect(canWrite(actor("manager"), "part_site_limits", "create", ROWS.limitsSiteB).ok).toBe(
      false,
    );
  });

  it("property: read by a viewer or technician and up at the row's site, written by a manager there — never by roleAt elsewhere", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        (a, site, action) => {
          const row = { ...ROWS.limitsA, site_id: site };
          const role = oracleRoleAt(a, site);
          const reads = role !== null && role !== "operator";
          const editable = action === "create" || action === "update" || action === "delete";
          const writes = editable && role !== null && rank(role) >= rank("manager");
          const patch = action === "update" ? { min_qty: 3, updated_at: T0 + 1 } : undefined;
          const d = canWrite(a, "part_site_limits", action, row, patch, CTX);
          return (
            canRead(a, "part_site_limits", row, CTX) === reads &&
            d.ok === writes &&
            (d.ok || d.reason.length > 0) &&
            // the same answers as the part's compatibility rows of that site
            canRead(a, "part_compatibility", { ...ROWS.compatA, site_id: site }, CTX) === reads
          );
        },
      ),
      { numRuns: 1000 },
    );
  });
});
