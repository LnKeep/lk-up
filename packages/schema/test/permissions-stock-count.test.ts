// Contracts §104.3: inventory count sessions in the matrix. A `stock_count` and its lines are read
// like the storeroom (technicians, viewers and up at the site; operators none). Managers and up
// start, close and cancel a session — nobody deletes one; technicians and up append count lines,
// managers and up retract them; a `count` movement is a manager's. Property tests (CLAUDE.md: the
// matrix has fast-check tests) judge against oracles built on `roleAt(actor, row.site_id)` with
// per-site roles and viewers (§68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Actor,
  canRead,
  canWrite,
  readFilter,
  roleAt,
  roleAtLeast,
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const ACTIONS: WriteAction[] = ["create", "update", "append", "delete", "retract"];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** Per-site roles (some sites none), or the single-role actor of before §68. */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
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
    site_ids: fc.subarray(SITES),
  }),
);

const readsAt = (a: Actor, site: unknown) => {
  const role = roleAt(a, site);
  return role !== null && role !== "operator";
};
const managerAt = (a: Actor, site: unknown) => roleAtLeast(roleAt(a, site), "manager");
const technicianAt = (a: Actor, site: unknown) => {
  const role = roleAt(a, site);
  return role !== "viewer" && roleAtLeast(role, "technician");
};

describe("count sessions in the matrix (contracts §104.3)", () => {
  it("fixtures: a technician counts, a manager starts, closes and retracts, nobody deletes", () => {
    const op = actor("operator");
    expect(canRead(op, "stock_count", ROWS.countA, CTX)).toBe(false);
    expect(canRead(op, "stock_count_line", ROWS.countLineTech, CTX)).toBe(false);
    expect(canWrite(op, "stock_count_line", "append", ROWS.countLineTech, undefined, CTX).ok).toBe(
      false,
    );
    const tech = actor("technician");
    expect(canRead(tech, "stock_count", ROWS.countA, CTX)).toBe(true);
    expect(canRead(tech, "stock_count", ROWS.countSiteB, CTX)).toBe(false);
    expect(
      canWrite(tech, "stock_count_line", "append", ROWS.countLineTech, undefined, CTX).ok,
    ).toBe(true);
    expect(canWrite(tech, "stock_count", "create", ROWS.countA, undefined, CTX)).toEqual({
      ok: false,
      reason: "technician may not create stock counts",
    });
    expect(
      canWrite(tech, "stock_count_line", "retract", ROWS.countLineTech, ROWS.countLineTech, CTX),
    ).toEqual({ ok: false, reason: "technician may not retract count lines" });
    expect(
      canWrite(tech, "inventory_movement", "append", ROWS.countMovement, undefined, CTX).ok,
    ).toBe(false);
    const m = actor("manager");
    expect(canWrite(m, "stock_count", "create", ROWS.countA, undefined, CTX).ok).toBe(true);
    expect(canWrite(m, "stock_count", "update", ROWS.countA, { status: "closed" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(m, "stock_count", "delete", ROWS.countA, undefined, CTX)).toEqual({
      ok: false,
      reason: "count sessions are cancelled, never deleted",
    });
    expect(
      canWrite(m, "stock_count_line", "retract", ROWS.countLineTech, ROWS.countLineTech, CTX).ok,
    ).toBe(true);
    expect(canWrite(m, "inventory_movement", "append", ROWS.countMovement, undefined, CTX).ok).toBe(
      true,
    );
    expect(canWrite(actor("admin"), "stock_count", "delete", ROWS.countA, undefined, CTX).ok).toBe(
      false,
    );
    const v = actor("viewer");
    expect(canRead(v, "stock_count", ROWS.countA, CTX)).toBe(true);
    expect(canRead(v, "stock_count_line", ROWS.countLineTech, CTX)).toBe(true);
    expect(canWrite(v, "stock_count_line", "append", ROWS.countLineTech, undefined, CTX).ok).toBe(
      false,
    );
  });

  it("property: a session is read like the storeroom and written by managers at its site, never deleted", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom(...ACTIONS),
        (a, site, action) => {
          const row = { ...ROWS.countA, site_id: site };
          expect(canRead(a, "stock_count", row, CTX)).toBe(readsAt(a, site));
          const patch = action === "update" ? { status: "cancelled" } : undefined;
          expect(canWrite(a, "stock_count", action, row, patch, CTX).ok).toBe(
            (action === "create" || action === "update") && managerAt(a, site),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("property: a count line is read like the session, appended by technicians and up, retracted by managers", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        arbPerson,
        fc.constantFrom(...ACTIONS),
        (a, site, by, action) => {
          const row = { ...ROWS.countLineTech, site_id: site, by };
          expect(canRead(a, "stock_count_line", row, CTX)).toBe(readsAt(a, site));
          const decision = canWrite(
            a,
            "stock_count_line",
            action,
            row,
            action === "retract" ? row : undefined,
            CTX,
          ).ok;
          const expected =
            action === "append"
              ? technicianAt(a, site)
              : action === "retract"
                ? managerAt(a, site)
                : false;
          expect(decision).toBe(expected);
        },
      ),
      { numRuns: 600 },
    );
  });

  it("property: a count movement is appended by managers and up at its site only", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES), (a, site) => {
        const row = { ...ROWS.countMovement, site_id: site };
        expect(canWrite(a, "inventory_movement", "append", row, undefined, CTX).ok).toBe(
          managerAt(a, site),
        );
      }),
      { numRuns: 400 },
    );
  });

  it("the read filters: sessions and lines by site for technicians, viewers and up; none for operators", () => {
    for (const role of ROLES) {
      const a = actor(role);
      for (const entity of ["stock_count", "stock_count_line"] as const) {
        const f = readFilter(a, entity);
        if (role === "operator") expect(f.kind).toBe("none");
        else {
          expect(f.kind).toBe("where");
          if (f.kind === "where") expect(f.params).toEqual([IDS.siteA]);
        }
      }
    }
  });
});
