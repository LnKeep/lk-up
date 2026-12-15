// Contracts §88: shifts and the roster in the matrix. A site's shifts are read by everyone of the
// site; its roster lines by technicians and up and viewers of the site, an operator only their own
// lines; both are written by a manager (or an admin) at the site and never move to another site.
// Property tests (CLAUDE.md: the matrix has fast-check tests) check the rules against oracles that
// read `site_roles` themselves (`roleAt` as §68.2 words it, never the highest role), with per-site
// roles and viewers, and `readFilter` ≡ `canRead` in SQLite.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  type Row,
  readFilter,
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
const ENTITIES = ["shift", "shift_assignment"] as const;
type ShiftEntity = (typeof ENTITIES)[number];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** A person with a random role (or none) at each of A, B and C; D is nobody's. */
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
  // the single-role actor of before §68 (no `site_roles`), without sites too
  fc.record({
    person_id: arbPerson,
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C]),
  }),
);

const arbShift: fc.Arbitrary<Row> = fc
  .record({ site_id: fc.constantFrom(...SITES), deleted: fc.boolean() })
  .map((s) => ({ ...ROWS.shiftDay, site_id: s.site_id, deleted_at: s.deleted ? T0 + 9 : null }));

const arbLine: fc.Arbitrary<Row> = fc
  .record({ site_id: fc.constantFrom(...SITES), person_id: arbPerson })
  .map((l) => ({ ...ROWS.lineTechnician, ...l }));

const arbRow = (entity: ShiftEntity) => (entity === "shift" ? arbShift : arbLine);

const rank = (r: Role) => ROLES.indexOf(r);

/** The actor's role at a site as §68.2 words it, read from `site_roles` directly. */
function oracleRoleAt(a: Actor, site: unknown): Role | null {
  if (typeof site !== "string" || !a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  const own = a.site_roles?.[site] ?? a.role;
  return rank(own) > rank(a.role) ? a.role : own;
}

/** Contracts §88.1, read side. */
function oracleRead(a: Actor, entity: ShiftEntity, row: Row): boolean {
  const role = oracleRoleAt(a, row.site_id);
  if (role === null) return false;
  if (entity === "shift") return true;
  return role !== "operator" || row.person_id === a.person_id;
}

/** Contracts §88.1, write side: a manager (or an admin) at the row's site. */
function oracleManagerAt(a: Actor, site: unknown): boolean {
  const role = oracleRoleAt(a, site);
  return role !== null && rank(role) >= rank("manager");
}

describe("shifts and the roster in the matrix (contracts §88.1)", () => {
  it("fixtures: everyone of the site reads its shifts; an operator only their own roster lines", () => {
    for (const role of ROLES) {
      expect(canRead(actor(role), "shift", ROWS.shiftDay), role).toBe(true);
      expect(canRead(actor(role), "shift", ROWS.shiftSiteB), role).toBe(false);
    }
    const op = actor("operator");
    expect(canRead(op, "shift_assignment", ROWS.lineOperator)).toBe(true);
    expect(canRead(op, "shift_assignment", ROWS.lineTechnician)).toBe(false);
    expect(canRead(actor("technician"), "shift_assignment", ROWS.lineOperator)).toBe(true);
    expect(canRead(actor("viewer"), "shift_assignment", ROWS.lineOperator)).toBe(true);
    expect(canRead(actor("manager"), "shift_assignment", ROWS.lineSiteB)).toBe(false);
  });

  it("fixtures: managers write their site's shifts and roster; below manager never; no moves", () => {
    const m = actor("manager");
    expect(canWrite(m, "shift", "create", ROWS.shiftDay).ok).toBe(true);
    expect(canWrite(m, "shift_assignment", "create", ROWS.lineOperator).ok).toBe(true);
    expect(canWrite(m, "shift", "delete", ROWS.shiftSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "shift", "update", ROWS.shiftDay, { name: "x" })).toEqual({
      ok: false,
      reason: "technician may not update shift",
    });
    expect(canWrite(actor("viewer"), "shift_assignment", "create", ROWS.lineTechnician)).toEqual({
      ok: false,
      reason: "viewer may not create shift_assignment",
    });
    expect(canWrite(m, "shift", "append", ROWS.shiftDay).ok).toBe(false);
    // «manager on A, technician on B»: A's roster, not B's
    const mt = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "technician" });
    expect(
      canWrite(mt, "shift_assignment", "update", ROWS.lineTechnician, { to_date: null }).ok,
    ).toBe(true);
    expect(canWrite(mt, "shift_assignment", "update", ROWS.lineSiteB, { to_date: null }).ok).toBe(
      false,
    );
  });

  for (const entity of ENTITIES) {
    it(`${entity}: canRead and visibleEntityIds follow the rule (per-site roles, viewers, own lines)`, () => {
      fc.assert(
        fc.property(arbActor, arbRow(entity), (a, row) => {
          const expected = oracleRead(a, entity, row);
          return (
            canRead(a, entity, row, CTX) === expected &&
            (visibleEntityIds(a, entity, [row]).length === 1) === expected
          );
        }),
        { numRuns: 1000 },
      );
    });

    it(`${entity}: canWrite is a manager at the row's site (both sites for a move); a reason on every refusal`, () => {
      fc.assert(
        fc.property(
          arbActor,
          arbRow(entity),
          fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
          fc.option(fc.constantFrom(...SITES), { nil: undefined }),
          (a, row, action, moveTo) => {
            const patch =
              action === "update"
                ? moveTo === undefined
                  ? { updated_at: T0 + 1 }
                  : { site_id: moveTo, updated_at: T0 + 1 }
                : undefined;
            const editable = action === "create" || action === "update" || action === "delete";
            const target = action === "update" ? moveTo : undefined;
            const expected =
              editable &&
              oracleManagerAt(a, row.site_id) &&
              (target === undefined || target === row.site_id || oracleManagerAt(a, target));
            const d = canWrite(a, entity, action, row, patch, CTX);
            return d.ok === expected && (d.ok || d.reason.length > 0);
          },
        ),
        { numRuns: 1000 },
      );
    });
  }

  it("the SQL filter selects exactly what canRead allows (own lines of an operator, mixed roles)", () => {
    expect(readFilter(actor("operator"), "shift_assignment", "t")).toEqual({
      kind: "where",
      sql: "t.site_id IN (?) AND t.person_id = ?",
      params: [IDS.siteA, IDS.operator],
    });
    expect(readFilter(actor("operator"), "shift")).toEqual({
      kind: "where",
      sql: "site_id IN (?)",
      params: [IDS.siteA],
    });
    const db = createBetterSqlite3Driver(":memory:");
    for (const entity of ENTITIES) {
      db.exec(`CREATE TABLE ${entity} (id TEXT PRIMARY KEY, site_id TEXT, person_id TEXT)`);
    }
    try {
      for (const entity of ENTITIES) {
        fc.assert(
          fc.property(arbActor, fc.array(arbRow(entity), { maxLength: 8 }), (a, list) => {
            db.exec(`DELETE FROM ${entity}`);
            const rows: Row[] = list.map((r, i) => ({ ...r, id: `r${i}` }));
            for (const r of rows)
              db.run(`INSERT INTO ${entity} VALUES (?, ?, ?)`, [
                r.id as string,
                r.site_id as string,
                (r.person_id as string | undefined) ?? null,
              ]);
            const expected = rows
              .filter((r) => canRead(a, entity, r))
              .map((r) => r.id as string)
              .sort();
            const f = readFilter(a, entity, "t");
            if (f.kind === "none") return expected.length === 0;
            if (f.kind === "all") return expected.length === rows.length;
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT t.id FROM ${entity} t WHERE ${f.sql} ORDER BY t.id`,
                f.params,
              )
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          }),
          { numRuns: 400 },
        );
      }
    } finally {
      db.close();
    }
  });
});
