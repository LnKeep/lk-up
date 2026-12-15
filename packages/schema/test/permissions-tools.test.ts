// Contracts §106.3: tools check-in / check-out in the matrix. A `tool` row and its checkouts are
// read by every role of their site; a check-in with the checkout it closes. Tools are written by
// managers and up at the site; a checkout is appended by technicians and up for anyone, by an
// operator only for themselves; a check-in by technicians and up on any checkout, by an operator
// only on one they hold; both are retracted by managers and up; viewers never write. Property tests
// (CLAUDE.md: the matrix has fast-check tests) judge against oracles built on
// `roleAt(actor, row.site_id)` with per-site roles and viewers (§68), never `actor.role`.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Actor,
  canRead,
  canWrite,
  type Row,
  readFilter,
  roleAt,
  roleAtLeast,
  type WriteAction,
} from "../src/permissions.ts";
import { TABLES } from "../src/registry.ts";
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

/** A checkout of a random site held by a random person (the actor sometimes). */
function arbCheckout(a: Actor): fc.Arbitrary<Row> {
  return fc
    .record({
      site_id: fc.constantFrom(...SITES),
      holder: fc.oneof(fc.constant(a.person_id), arbPerson),
      by: arbPerson,
    })
    .map(({ site_id, holder, by }) => ({
      ...ROWS.checkoutTechnician,
      site_id,
      person_id: holder,
      by,
    }));
}

const managerAt = (a: Actor, site: unknown) => roleAtLeast(roleAt(a, site), "manager");
const technicianAt = (a: Actor, site: unknown) => roleAtLeast(roleAt(a, site), "technician");

/** Contracts §106.3: who appends a checkout — technicians and up, an operator for themselves. */
function oracleChecksOut(a: Actor, row: Row): boolean {
  const role = roleAt(a, row.site_id);
  if (role === null || role === "viewer") return false;
  return roleAtLeast(role, "technician") || row.person_id === a.person_id;
}

describe("tools in the matrix (contracts §106.3)", () => {
  it("fixtures: an operator takes a tool for themselves only, a technician lends it, a manager retracts", () => {
    const op = actor("operator");
    expect(canRead(op, "tool", ROWS.toolA, CTX)).toBe(true);
    expect(canRead(op, "tool_checkout", ROWS.checkoutTechnician, CTX)).toBe(true);
    expect(canRead(op, "tool_checkin", ROWS.checkinTechnician, CTX)).toBe(true);
    expect(canRead(op, "tool", ROWS.toolSiteB, CTX)).toBe(false);
    expect(canWrite(op, "tool_checkout", "append", ROWS.checkoutOperator, undefined, CTX).ok).toBe(
      true,
    );
    expect(
      canWrite(op, "tool_checkout", "append", ROWS.checkoutTechnician, undefined, CTX),
    ).toEqual({ ok: false, reason: "operator may check out a tool only to themselves" });
    expect(canWrite(op, "tool_checkin", "append", ROWS.checkinOperator, undefined, CTX).ok).toBe(
      true,
    );
    expect(canWrite(op, "tool_checkin", "append", ROWS.checkinTechnician, undefined, CTX)).toEqual({
      ok: false,
      reason: "operator may check in only a tool they hold",
    });
    expect(canWrite(op, "tool", "create", ROWS.toolA, undefined, CTX).ok).toBe(false);
    const tech = actor("technician");
    expect(
      canWrite(tech, "tool_checkout", "append", ROWS.checkoutOperator, undefined, CTX).ok,
    ).toBe(true);
    expect(canWrite(tech, "tool_checkin", "append", ROWS.checkinOperator, undefined, CTX).ok).toBe(
      true,
    );
    expect(
      canWrite(tech, "tool_checkout", "retract", ROWS.checkoutOperator, ROWS.checkoutOperator, CTX)
        .ok,
    ).toBe(false);
    expect(canWrite(tech, "tool", "update", ROWS.toolA, { loan_hours: 4 }, CTX).ok).toBe(false);
    const m = actor("manager");
    expect(canWrite(m, "tool", "create", ROWS.toolA, undefined, CTX).ok).toBe(true);
    expect(canWrite(m, "tool", "delete", ROWS.toolA, undefined, CTX).ok).toBe(true);
    expect(
      canWrite(m, "tool_checkout", "retract", ROWS.checkoutOperator, ROWS.checkoutOperator, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(m, "tool_checkin", "retract", ROWS.checkinOperator, ROWS.checkinOperator, CTX).ok,
    ).toBe(true);
    expect(canWrite(m, "tool_checkout", "update", ROWS.checkoutOperator, {}, CTX).ok).toBe(false);
    const v = actor("viewer");
    expect(canRead(v, "tool_checkout", ROWS.checkoutOperator, CTX)).toBe(true);
    expect(canWrite(v, "tool_checkout", "append", ROWS.checkoutOperator, undefined, CTX).ok).toBe(
      false,
    );
    // A check-in needs its checkout resolved: without the context it is never written.
    expect(canWrite(tech, "tool_checkin", "append", ROWS.checkinOperator).ok).toBe(false);
  });

  it("property: a tool is read by any role of its site and written by its managers only", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom(...ACTIONS),
        (a, site, action) => {
          const row = { ...ROWS.toolA, site_id: site };
          expect(canRead(a, "tool", row, CTX)).toBe(roleAt(a, site) !== null);
          const editable = action === "create" || action === "update" || action === "delete";
          const patch = action === "update" ? { loan_hours: 12 } : undefined;
          expect(canWrite(a, "tool", action, row, patch, CTX).ok).toBe(
            editable && managerAt(a, site),
          );
        },
      ),
      { numRuns: 400 },
    );
  });

  it("property: a checkout is read by any role of its site, appended by technicians and up or by an operator for themselves, retracted by managers", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) => fc.tuple(fc.constant(a), arbCheckout(a))),
        fc.constantFrom(...ACTIONS),
        ([a, row], action) => {
          expect(canRead(a, "tool_checkout", row, CTX)).toBe(roleAt(a, row.site_id) !== null);
          const decision = canWrite(
            a,
            "tool_checkout",
            action,
            row,
            action === "retract" ? row : undefined,
            CTX,
          ).ok;
          const expected =
            action === "append"
              ? oracleChecksOut(a, row)
              : action === "retract"
                ? managerAt(a, row.site_id)
                : false;
          expect(decision).toBe(expected);
        },
      ),
      { numRuns: 600 },
    );
  });

  it("property: a check-in is read with its checkout, appended by technicians and up or by the operator who holds it, retracted by managers", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) => fc.tuple(fc.constant(a), arbCheckout(a))),
        fc.constantFrom<WriteAction>("append", "retract"),
        ([a, checkout], action) => {
          const row = {
            ...ROWS.checkinTechnician,
            site_id: checkout.site_id,
            checkout_id: checkout.id,
          };
          const ctx = {
            ...CTX,
            parent: (entity: string, id: string) =>
              entity === "tool_checkout" && id === checkout.id ? checkout : undefined,
          };
          const site = checkout.site_id;
          expect(canRead(a, "tool_checkin", row, ctx)).toBe(roleAt(a, site) !== null);
          const decision = canWrite(
            a,
            "tool_checkin",
            action,
            row,
            action === "retract" ? row : undefined,
            ctx,
          ).ok;
          const role = roleAt(a, site);
          const expected =
            action === "retract"
              ? managerAt(a, site)
              : technicianAt(a, site) ||
                (role === "operator" && checkout.person_id === a.person_id);
          expect(decision).toBe(expected);
        },
      ),
      { numRuns: 600 },
    );
  });

  it("the read filters: tools and checkouts by site for every role, check-ins with their checkout", () => {
    for (const role of ROLES) {
      const a = actor(role);
      for (const entity of ["tool", "tool_checkout"] as const) {
        const f = readFilter(a, entity);
        expect(f.kind).toBe("where");
        if (f.kind === "where") expect(f.params).toEqual([IDS.siteA]);
      }
      expect(readFilter(a, "tool_checkin")).toEqual({
        kind: "via-parent",
        parent: TABLES.tool_checkin.parent,
      });
    }
  });
});
