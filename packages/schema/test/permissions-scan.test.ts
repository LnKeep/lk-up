// Contracts §89: scan confirmation of presence in the matrix. A `scan_confirmation` is read with its
// work order, appended by whoever may update the work order, by hand (`manual`) only by a manager
// and up at the work order's site, and retracted by managers and up who read the work order. A
// work order's `require_scan` is the planner's: below manager a write may not change it. Property
// tests (CLAUDE.md: the matrix has fast-check tests) judge against oracles built on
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
import { REQUIRE_SCAN } from "../src/tables/work.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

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

/** A work order of a random site, the actor its assignee, a helper or neither. */
function arbWorkOrder(a: Actor): fc.Arbitrary<Row> {
  return fc
    .record({
      site_id: fc.constantFrom(...SITES),
      involvement: fc.constantFrom("assignee", "helper", "none"),
      require_scan: fc.constantFrom(...REQUIRE_SCAN),
    })
    .map(({ site_id, involvement, require_scan }) => ({
      ...ROWS.woTheirs,
      site_id,
      require_scan,
      assignee_id: involvement === "assignee" ? a.person_id : IDS.otherPerson,
      helper_ids: involvement === "helper" ? [a.person_id] : [],
    }));
}

const worksOn = (wo: Row, person: string) =>
  wo.assignee_id === person || (Array.isArray(wo.helper_ids) && wo.helper_ids.includes(person));

/** Contracts §19, §40, §68: who reads a work order — by the role at its site. */
function oracleReadsWo(a: Actor, wo: Row): boolean {
  const role = roleAt(a, wo.site_id);
  if (role === null) return false;
  return role !== "operator" || worksOn(wo, a.person_id);
}

/** Who may update a work order (not its status-only fields): technician and up; an operator on it. */
function oracleUpdatesWo(a: Actor, wo: Row): boolean {
  const role = roleAt(a, wo.site_id);
  if (role === null || role === "viewer") return false;
  return role !== "operator" || worksOn(wo, a.person_id);
}

const managerAt = (a: Actor, site: unknown) => roleAtLeast(roleAt(a, site), "manager");

describe("scan confirmation in the matrix (contracts §89.1)", () => {
  it("fixtures: the operator on their work order scans, a manager confirms by hand, a technician never by hand", () => {
    const op = actor("operator");
    expect(canWrite(op, "scan_confirmation", "append", ROWS.scanOnMine, undefined, CTX).ok).toBe(
      true,
    );
    expect(canWrite(op, "scan_confirmation", "append", ROWS.scanOnHelped, undefined, CTX).ok).toBe(
      true,
    );
    expect(canWrite(op, "scan_confirmation", "append", ROWS.scanOnTheirs, undefined, CTX).ok).toBe(
      false,
    );
    expect(canWrite(op, "scan_confirmation", "append", ROWS.scanOnSiteB, undefined, CTX).ok).toBe(
      false,
    );
    const tech = actor("technician");
    expect(
      canWrite(tech, "scan_confirmation", "append", ROWS.scanOnTheirs, undefined, CTX).ok,
    ).toBe(true);
    expect(canWrite(tech, "scan_confirmation", "append", ROWS.scanManual, undefined, CTX)).toEqual({
      ok: false,
      reason: "technician may not confirm without a scan",
    });
    expect(
      canWrite(tech, "scan_confirmation", "retract", ROWS.scanOnTheirs, ROWS.scanOnTheirs, CTX).ok,
    ).toBe(false);
    const m = actor("manager");
    expect(canWrite(m, "scan_confirmation", "append", ROWS.scanManual, undefined, CTX).ok).toBe(
      true,
    );
    expect(
      canWrite(m, "scan_confirmation", "retract", ROWS.scanManual, ROWS.scanManual, CTX).ok,
    ).toBe(true);
    expect(canWrite(m, "scan_confirmation", "update", ROWS.scanManual, {}, CTX).ok).toBe(false);
    expect(canWrite(actor("viewer"), "scan_confirmation", "append", ROWS.scanOnTheirs).ok).toBe(
      false,
    );
    // without the work order the write is refused, never guessed
    expect(canWrite(m, "scan_confirmation", "append", ROWS.scanManual).ok).toBe(false);
    expect(readFilter(op, "scan_confirmation")).toEqual({
      kind: "via-parent",
      parent: TABLES.scan_confirmation.parent,
    });
    expect(canRead(op, "scan_confirmation", ROWS.scanOnMine, CTX)).toBe(true);
    expect(canRead(op, "scan_confirmation", ROWS.scanOnTheirs, CTX)).toBe(false);
  });

  it("read with the work order; appended where the work order may be updated, by hand by a manager at its site; retracted by managers who read it", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) => fc.tuple(fc.constant(a), arbWorkOrder(a))),
        fc.boolean(),
        fc.constantFrom<WriteAction>("append", "retract", "create", "update", "delete"),
        fc.constantFrom("start", "close", "item"),
        ([a, wo], manual, action, moment) => {
          const row = {
            ...ROWS.scanOnTheirs,
            site_id: wo.site_id,
            work_order_id: wo.id,
            moment,
            manual,
            reason: manual ? "Label torn off" : null,
            by: a.person_id,
          };
          const ctx = { ...CTX, parent: () => wo };
          const reads = oracleReadsWo(a, wo);
          const expected =
            action === "append"
              ? oracleUpdatesWo(a, wo) && (!manual || managerAt(a, wo.site_id))
              : action === "retract"
                ? reads && managerAt(a, wo.site_id)
                : false;
          const d = canWrite(
            a,
            "scan_confirmation",
            action,
            row,
            action === "retract" ? row : undefined,
            ctx,
          );
          return (
            canRead(a, "scan_confirmation", row, ctx) === reads &&
            d.ok === expected &&
            (d.ok || d.reason.length > 0)
          );
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("require_scan is the planner's (contracts §89.2)", () => {
  it("fixtures: a technician may not turn a scan on or off, a manager may; the same value again is no change", () => {
    const tech = actor("technician");
    const m = actor("manager");
    const wo = { ...ROWS.woTheirs, require_scan: "start" };
    expect(canWrite(tech, "work_order", "update", wo, { require_scan: "none" }, CTX)).toEqual({
      ok: false,
      reason: "technician may not change require_scan on a work order",
    });
    expect(canWrite(tech, "work_order", "update", wo, { require_scan: "start" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(m, "work_order", "update", wo, { require_scan: "none" }, CTX).ok).toBe(true);
    expect(
      canWrite(tech, "work_order", "create", { ...ROWS.woTheirs, require_scan: "both" }).ok,
    ).toBe(false);
    expect(
      canWrite(tech, "work_order", "create", { ...ROWS.woTheirs, require_scan: "none" }).ok,
    ).toBe(true);
    expect(canWrite(m, "work_order", "create", { ...ROWS.woTheirs, require_scan: "both" }).ok).toBe(
      true,
    );
    // an operator never writes it, even unchanged (outside OPERATOR_WO_FIELDS)
    expect(
      canWrite(actor("operator"), "work_order", "update", ROWS.woMine, { require_scan: "none" }).ok,
    ).toBe(false);
  });

  it("a work order write with require_scan is allowed exactly when the same write without it is and, when it changes the value, a manager at the site writes it", () => {
    fc.assert(
      fc.property(
        arbActor.chain((a) => fc.tuple(fc.constant(a), arbWorkOrder(a))),
        fc.constantFrom<"create" | "update">("create", "update"),
        fc.constantFrom(...REQUIRE_SCAN),
        fc.boolean(),
        ([a, wo], action, value, withTitle) => {
          const ctx = { ...CTX, parent: () => wo };
          const base = withTitle
            ? { title: "Renamed", updated_at: T0 + 1 }
            : { updated_at: T0 + 1 };
          let plain: boolean;
          let withScan: boolean;
          let changes: boolean;
          if (action === "create") {
            const { require_scan: _drop, ...bare } = wo;
            plain = canWrite(a, "work_order", "create", bare, undefined, ctx).ok;
            withScan = canWrite(
              a,
              "work_order",
              "create",
              { ...bare, require_scan: value },
              undefined,
              ctx,
            ).ok;
            changes = value !== "none";
          } else {
            plain = canWrite(a, "work_order", "update", wo, base, ctx).ok;
            withScan = canWrite(
              a,
              "work_order",
              "update",
              wo,
              { ...base, require_scan: value },
              ctx,
            ).ok;
            changes = value !== wo.require_scan;
          }
          const role = roleAt(a, wo.site_id);
          // an operator's patch may name only its own fields (contracts §40): never require_scan
          const operatorPatch = action === "update" && role === "operator";
          const expected = plain && !operatorPatch && (!changes || managerAt(a, wo.site_id));
          return withScan === expected;
        },
      ),
      { numRuns: 1000 },
    );
  });
});
