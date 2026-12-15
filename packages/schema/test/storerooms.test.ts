// Contracts §100: several storerooms per site — the default (the greatest id) and the ids below it
// (`storeroomIdBelow`, a property), stock per storeroom and per site, the valuation (§100.7), and
// the matrix for `storeroom`, `part_storeroom_limits` and a `transfer` movement against an oracle
// reading `site_roles` itself (`roleAt(actor, row.site_id)`, §68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Actor, canRead, canWrite, type WriteAction } from "../src/permissions.ts";
import {
  defaultStoreroomOf,
  stockByPart,
  stockIn,
  stockInRooms,
  stockOf,
  stockValue,
  storeroomIdBelow,
  storeroomsInOrder,
  valueByStoreroom,
} from "../src/stock.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const arbUlid = fc
  .tuple(
    fc.integer({ min: 1, max: 2 ** 48 - 1 }),
    fc.array(fc.integer({ min: 0, max: 31 }), { minLength: 16, maxLength: 16 }),
  )
  .map(([time, tail]) => {
    const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let head = "";
    let t = time;
    for (let i = 0; i < 10; i++) {
      head = A.charAt(t % 32) + head;
      t = Math.floor(t / 32);
    }
    return head + tail.map((i) => A.charAt(i)).join("");
  });

describe("the default storeroom and the ids below it (contracts §100.1)", () => {
  it("the default is the live storeroom with the greatest id of the site", () => {
    const rooms = [
      { id: "01A", site_id: "S1", name: "B" },
      { id: "01C", site_id: "S1", name: "A" },
      { id: "01Z", site_id: "S2", name: "Z" },
      { id: "01B", site_id: "S1", name: "C" },
    ];
    expect(defaultStoreroomOf(rooms, "S1")?.id).toBe("01C");
    expect(defaultStoreroomOf(rooms, "S3")).toBeUndefined();
    // a picker: the default first, then by name
    expect(storeroomsInOrder(rooms, "S1").map((r) => r.id)).toEqual(["01C", "01A", "01B"]);
  });

  it("property: an id from storeroomIdBelow is a ULID that sorts below the default, whatever the random bits", () => {
    fc.assert(
      fc.property(arbUlid, fc.double({ min: 0, max: 0.999_999, noNaN: true }), (def, r) => {
        const id = storeroomIdBelow(def, () => r);
        return CROCKFORD.test(id) && id < def;
      }),
      { numRuns: 2000 },
    );
  });

  it("property: adding storerooms below the default never changes the default", () => {
    fc.assert(
      fc.property(arbUlid, fc.integer({ min: 1, max: 8 }), (first, n) => {
        const rooms = [{ id: first, site_id: "S" }];
        for (let i = 0; i < n; i++) {
          const def = defaultStoreroomOf(rooms, "S");
          rooms.push({ id: storeroomIdBelow(def?.id ?? first), site_id: "S" });
        }
        return defaultStoreroomOf(rooms, "S")?.id === first;
      }),
    );
  });

  it("refuses a default with no room below it", () => {
    expect(() => storeroomIdBelow("00000000000000000000000000")).toThrow();
  });
});

describe("stock per storeroom and per site (contracts §100.5)", () => {
  const moves = [
    { part_id: "p", storeroom_id: "main", delta: 10 },
    { part_id: "p", storeroom_id: "main", delta: -3, retracts: null },
    { part_id: "p", storeroom_id: "crib", delta: 3 },
    { part_id: "p", storeroom_id: "crib", delta: -1 },
    { part_id: "p", storeroom_id: "other-site", delta: 4 },
    { part_id: "q", storeroom_id: "crib", delta: -2 },
  ];
  const stock = stockByPart(moves);

  it("a storeroom's on-hand and a site's sum over its storerooms", () => {
    expect(stockIn(stock, "p", "main")).toBe(7);
    expect(stockIn(stock, "p", "crib")).toBe(2);
    expect(stockIn(stock, "p", "nowhere")).toBe(0);
    expect(stockInRooms(stock, "p", ["main", "crib"])).toBe(9);
    expect(stockOf(stock, "p")).toBe(13);
  });

  it("property: the site sums of a partition of the storerooms add up to the whole", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            part_id: fc.constantFrom("p", "q"),
            storeroom_id: fc.constantFrom("r1", "r2", "r3", "r4"),
            delta: fc.integer({ min: -20, max: 20 }).filter((d) => d !== 0),
          }),
        ),
        (ms) => {
          const s = stockByPart(ms);
          for (const part of ["p", "q"]) {
            const a = stockInRooms(s, part, ["r1", "r2"]);
            const b = stockInRooms(s, part, ["r3", "r4"]);
            if (Math.abs(a + b - stockOf(s, part)) > 1e-9) return false;
          }
          return true;
        },
      ),
    );
  });

  it("valuation: max(on-hand, 0) × unit cost to the cent; no cost → null; per storeroom", () => {
    expect(stockValue(3, 0.0351)).toBe(0.11);
    expect(stockValue(-2, 5)).toBe(0);
    expect(stockValue(0, 5)).toBe(0);
    expect(stockValue(4, null)).toBeNull();
    const parts = [
      { id: "p", unit_cost: 2.5 },
      { id: "q", unit_cost: null },
    ];
    const s = stockByPart([
      ...moves,
      { part_id: "q", storeroom_id: "main", delta: 5 },
      { part_id: "p", storeroom_id: "empty", delta: 1 },
      { part_id: "p", storeroom_id: "empty", delta: -1 },
    ]);
    const v = valueByStoreroom(parts, s, ["main", "crib", "empty"]);
    expect(v.get("main")).toEqual({
      storeroom_id: "main",
      parts_in_stock: 2,
      without_cost: 1,
      value: 17.5,
    });
    // q at −2 in the crib is worth nothing and is not «in stock»
    expect(v.get("crib")).toEqual({
      storeroom_id: "crib",
      parts_in_stock: 1,
      without_cost: 0,
      value: 5,
    });
    expect(v.get("empty")?.parts_in_stock).toBe(0);
    // a storeroom not asked for gets no line
    expect(v.has("other-site")).toBe(false);
  });
});

// ----- the matrix (contracts §100.2): the role at the row's site -----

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

describe("storerooms in the matrix (contracts §100.2)", () => {
  it("fixtures: a manager adds and removes, a technician only reads", () => {
    expect(canWrite(actor("manager"), "storeroom", "create", ROWS.storeroomA).ok).toBe(true);
    expect(canWrite(actor("manager"), "storeroom", "delete", ROWS.storeroomA).ok).toBe(true);
    expect(canWrite(actor("technician"), "storeroom", "create", ROWS.storeroomA).ok).toBe(false);
    expect(canWrite(actor("manager"), "storeroom", "create", ROWS.storeroomB).ok).toBe(false);
    expect(canRead(actor("technician"), "part_storeroom_limits", ROWS.roomLimitsA)).toBe(true);
    expect(canRead(actor("operator"), "part_storeroom_limits", ROWS.roomLimitsA)).toBe(false);
    expect(canWrite(actor("manager"), "part_storeroom_limits", "create", ROWS.roomLimitsA).ok).toBe(
      true,
    );
  });

  it("property: storeroom and part_storeroom_limits — read by a viewer or technician and up at the row's site, written by a manager there", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.constantFrom("storeroom", "part_storeroom_limits") as fc.Arbitrary<
          "storeroom" | "part_storeroom_limits"
        >,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        (a, site, entity, action) => {
          const base = entity === "storeroom" ? ROWS.storeroomA : ROWS.roomLimitsA;
          const row = { ...base, site_id: site };
          const role = oracleRoleAt(a, site);
          const reads = role !== null && role !== "operator";
          const editable = action === "create" || action === "update" || action === "delete";
          const writes = editable && role !== null && rank(role) >= rank("manager");
          const patch =
            action === "update"
              ? entity === "storeroom"
                ? { name: "Crib", updated_at: T0 + 1 }
                : { min_qty: 3, updated_at: T0 + 1 }
              : undefined;
          const d = canWrite(a, entity, action, row, patch, CTX);
          return (
            canRead(a, entity, row, CTX) === reads &&
            d.ok === writes &&
            (d.ok || d.reason.length > 0)
          );
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("property: each half of a transfer is a manager's at that half's site; technicians and operators never", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.constantFrom(-3, 3),
        (a, site, delta) => {
          const row = {
            ...ROWS.adjustmentByManager,
            site_id: site,
            reason: "transfer",
            delta,
            transfer_id: IDS.part,
          };
          const role = oracleRoleAt(a, site);
          const writes = role !== null && rank(role) >= rank("manager");
          return canWrite(a, "inventory_movement", "append", row, undefined, CTX).ok === writes;
        },
      ),
      { numRuns: 1000 },
    );
  });
});
