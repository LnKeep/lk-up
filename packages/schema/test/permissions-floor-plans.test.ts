// Contracts §102.6: floor plan pins in the matrix — read like the location (every role at the pin's
// site, operators and viewers included) and written by a manager at the site, like the location.
// Property tests check the rules against oracles built on `roleAt(actor, row.site_id)` (never
// `actor.role`) with per-site roles and viewers (§68), `readFilter` ≡ `canRead` in SQLite, and
// that a pin is decided exactly like its location.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  type Row,
  readFilter,
  roleAt,
  roleAtLeast,
  visibleEntityIds,
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at A, B and C — D is nobody's — or a single-role actor. */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
    .filter(({ a, b, c }) => a !== undefined || b !== undefined || c !== undefined)
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    }),
  fc.record({
    person_id: arbPerson,
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C], { minLength: 1 }),
  }),
);

/** A pin of a random site at a random place. */
const arbPin: fc.Arbitrary<Row> = fc
  .record({
    site_id: fc.constantFrom(...SITES),
    x: fc.double({ min: 0, max: 100, noNaN: true }),
    y: fc.double({ min: 0, max: 100, noNaN: true }),
  })
  .map((r) => ({ ...ROWS.pinA, ...r }));

/** Read: any role at the pin's site (operators and viewers too). */
function oracleRead(a: Actor, pin: Row): boolean {
  return roleAt(a, pin.site_id) !== null;
}

/** Write: a manager (or admin) at the pin's site; for a move, at the target site too. */
function oracleManagerAt(a: Actor, site: unknown): boolean {
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("floor plan pins in the matrix (contracts §102.6)", () => {
  it("fixtures: every role at site A reads A's pin, nobody of A reads B's", () => {
    for (const role of ["operator", "viewer", "technician", "manager"] as const) {
      const a = actor(role);
      expect(canRead(a, "floor_plan_pin", ROWS.pinA)).toBe(true);
      expect(canRead(a, "floor_plan_pin", ROWS.pinSiteB)).toBe(false);
    }
    expect(readFilter(actor("operator"), "floor_plan_pin", "p")).toEqual({
      kind: "where",
      sql: "p.site_id IN (?)",
      params: [IDS.siteA],
    });
  });

  it("fixtures: a manager places, moves and removes pins of the site; below manager never", () => {
    const m = actor("manager");
    expect(canWrite(m, "floor_plan_pin", "create", ROWS.pinA).ok).toBe(true);
    expect(canWrite(m, "floor_plan_pin", "update", ROWS.pinA, { x: 10 }).ok).toBe(true);
    expect(canWrite(m, "floor_plan_pin", "delete", ROWS.pinA).ok).toBe(true);
    expect(canWrite(m, "floor_plan_pin", "create", ROWS.pinSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "floor_plan_pin", "update", ROWS.pinA, { x: 1 })).toEqual({
      ok: false,
      reason: "technician may not update floor_plan_pin",
    });
    expect(canWrite(actor("viewer"), "floor_plan_pin", "create", ROWS.pinA).ok).toBe(false);
    expect(canWrite(actor("operator"), "floor_plan_pin", "create", ROWS.pinA).ok).toBe(false);
    expect(canWrite(m, "floor_plan_pin", "append", ROWS.pinA).ok).toBe(false);
    // «manager on A, operator on B»: A's pins only
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    expect(canWrite(mo, "floor_plan_pin", "update", ROWS.pinA, { y: 3 }, CTX).ok).toBe(true);
    expect(canWrite(mo, "floor_plan_pin", "update", ROWS.pinSiteB, { y: 3 }, CTX).ok).toBe(false);
    expect(canRead(mo, "floor_plan_pin", ROWS.pinSiteB)).toBe(true);
  });

  it("canRead and visibleEntityIds follow roleAt at the pin's site (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbPin, fc.boolean(), (a, pin, deleted) => {
        const row = deleted ? { ...pin, deleted_at: T0 + 5 } : pin;
        const expected = oracleRead(a, row);
        return (
          canRead(a, "floor_plan_pin", row, CTX) === expected &&
          (visibleEntityIds(a, "floor_plan_pin", [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the pin's site (both sites for a move)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbPin,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.constantFrom(...SITES), { nil: undefined }),
        (a, pin, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { x: 50, updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = pin.site_id as string;
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          const expected =
            editable &&
            a.site_ids.includes(site) &&
            oracleManagerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (a.site_ids.includes(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, "floor_plan_pin", action, pin, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("a pin is decided exactly like a location of its site (read, filter, every write)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.constantFrom(...SITES), { nil: undefined }),
        (a, site_id, action, moveTo) => {
          const pin = { ...ROWS.pinA, site_id };
          const loc = { ...ROWS.locationA, site_id };
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { x: 1 }
                : { site_id: moveTo }
              : undefined;
          const locPatch =
            action === "update"
              ? moveTo === undefined
                ? { name: "x" }
                : { site_id: moveTo }
              : undefined;
          return (
            canRead(a, "floor_plan_pin", pin, CTX) === canRead(a, "location", loc, CTX) &&
            JSON.stringify(readFilter(a, "floor_plan_pin", "t")) ===
              JSON.stringify(readFilter(a, "location", "t")) &&
            canWrite(a, "floor_plan_pin", action, pin, patch, CTX).ok ===
              canWrite(a, "location", action, loc, locPatch, CTX).ok
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE floor_plan_pin (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbPin, { maxLength: 8 }), (a, pins) => {
          db.exec("DELETE FROM floor_plan_pin");
          const rows: Row[] = pins.map((p, i) => ({ ...p, id: `p${i}` }));
          for (const r of rows)
            db.run("INSERT INTO floor_plan_pin VALUES (?, ?)", [
              r.id as string,
              r.site_id as string,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "floor_plan_pin", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "floor_plan_pin", "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT t.id FROM floor_plan_pin t WHERE ${f.sql} ORDER BY t.id`,
              f.params,
            )
            .map((r) => r.id);
          return JSON.stringify(got) === JSON.stringify(expected);
        }),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });
});
