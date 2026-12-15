// Contracts §122.7: GL codes (`gl_code`) and a site's budget (`budget`) in the matrix.
//   - a GL code is read like a vendor (§84.1): a site's by the role at its site, an org-wide one
//     (`site_id` null) by whoever reads like a technician at some site; operators never;
//   - it is written by a manager at its site; an ORG-WIDE one only by an administrator (review M4: any
//     manager of any site could re-map every site's spend history), a move needs the right at both
//     scopes; and NEVER deleted — by nobody, an admin included;
//   - a category's `gl_code_id` — the map from a category to an account — is written by administrators
//     only; a manager still renames, creates and deletes categories;
//   - a budget is read like inventory: technicians, viewers and up at ITS site (always a site's);
//     written, moved and deleted by a manager at its site;
//   - an actor with a role and no site (§118.3, the person whose last membership went) writes nothing
//     here either, but still reads the org-wide codes with the role they keep — as for vendors.
// Property tests against oracles on `roleAt(actor, row.site_id)`, never `actor.role` (a site's
// decision); the generators produce per-site roles, the actors of before §68, viewers and the
// no-site actor. `readFilter` ≡ `canRead` in SQLite.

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
const ENTITIES = ["gl_code", "budget"] as const;
type Entity = (typeof ENTITIES)[number];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/**
 * A person with a random role (or none) at A, B and C (D is nobody's); an actor of before §68 (one
 * role over some sites); and the person whose last membership was removed — a role and no site.
 */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  { weight: 5, arbitrary: arbSiteActor() },
  {
    weight: 2,
    arbitrary: fc.record({
      person_id: arbPerson,
      role: fc.constantFrom(...ROLES),
      site_ids: fc.subarray([IDS.siteA, IDS.siteB, SITE_C], { minLength: 1 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      person_id: arbPerson,
      role: fc.constantFrom(...ROLES),
      site_ids: fc.constant<string[]>([]),
      site_roles: fc.constant<Record<string, Role>>({}),
    }),
  },
);

function arbSiteActor(): fc.Arbitrary<Actor> {
  return fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
    .filter(({ a, b, c }) => a !== undefined || b !== undefined || c !== undefined)
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    });
}

const arbCodeScope = fc.option(fc.constantFrom(...SITES), { nil: null });
const arbEntity = fc.constantFrom<Entity>(...ENTITIES);

/** A row of `entity` in a random scope (the matrix reads only `site_id`). */
function rowOf(entity: Entity, site_id: string | null): Row {
  return entity === "gl_code" ? { ...ROWS.glA, site_id } : { ...ROWS.budgetA, site_id };
}

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";

/** Every role the actor holds at one of their sites. */
const rolesOf = (a: Actor): Array<Role | null> => a.site_ids.map((s) => roleAt(a, s));

/**
 * Read side (§122.7): a code like a vendor, a budget like inventory — both by `roleAt` the site.
 * Contracts §127.1: a person with no site reads none of them, whatever role they kept.
 */
function oracleRead(entity: Entity, a: Actor, row: Row): boolean {
  if (a.site_ids.length === 0) return false;
  if (entity === "gl_code" && row.site_id == null) return rolesOf(a).some(readsLikeTechnician);
  return readsLikeTechnician(roleAt(a, row.site_id));
}

/** An administrator: admin at some site (an admin is admin at every site of theirs). Nobody without a site. */
function adminSomewhere(a: Actor): boolean {
  return a.site_ids.some((s) => roleAt(a, s) === "admin");
}

/**
 * Who writes a scope's GL code: a manager at the site; for an org-wide row (null), an administrator
 * (review M4). Nobody without a site.
 */
function managerAt(a: Actor, site: string | null): boolean {
  if (a.site_ids.length === 0) return false;
  if (site === null) return adminSomewhere(a);
  return roleAtLeast(roleAt(a, site), "manager");
}

const reachable = (a: Actor, s: string | null) => s === null || a.site_ids.includes(s);

describe("GL codes and budgets in the matrix (contracts §122.7)", () => {
  it("fixtures: technicians and viewers read A's and org-wide codes, not B's; operators none; managers write, nobody deletes", () => {
    const [org, a, b] = [ROWS.glOrg, ROWS.glA, ROWS.glSiteB];
    for (const role of ["technician", "viewer", "manager", "admin"] as const) {
      const who = actor(role);
      expect(canRead(who, "gl_code", a)).toBe(true);
      expect(canRead(who, "gl_code", org)).toBe(true);
      expect(canRead(who, "gl_code", b)).toBe(false);
    }
    expect(canRead(actor("operator"), "gl_code", a)).toBe(false);
    expect(canRead(actor("operator"), "gl_code", org)).toBe(false);
    expect(readFilter(actor("operator"), "gl_code")).toEqual({ kind: "none" });
    for (const role of ["manager", "admin"] as const) {
      const m = actor(role);
      // a site's code: its managers; an org-wide one: administrators only (review M4)
      expect(canWrite(m, "gl_code", "create", a).ok).toBe(true);
      expect(canWrite(m, "gl_code", "create", org).ok).toBe(role === "admin");
      expect(canWrite(m, "gl_code", "update", a, { name: "Repairs" }).ok).toBe(true);
      expect(canWrite(m, "gl_code", "update", org, { active: false }).ok).toBe(role === "admin");
      expect(canWrite(m, "gl_code", "create", b).ok).toBe(false);
      expect(canWrite(m, "gl_code", "append", a).ok).toBe(false);
      // a code is deactivated, never deleted
      expect(canWrite(m, "gl_code", "delete", a)).toEqual({
        ok: false,
        reason: "GL codes are deactivated, never deleted",
      });
      expect(canWrite(m, "gl_code", "delete", org).ok).toBe(false);
    }
    expect(canWrite(actor("technician"), "gl_code", "update", a, { name: "x" })).toEqual({
      ok: false,
      reason: "technician may not update GL codes",
    });
    expect(canWrite(actor("viewer"), "gl_code", "create", a).ok).toBe(false);
    // «manager on A, operator on B»: A's code, not the org-wide ones, not B's; a move to B is refused
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    expect(canWrite(mo, "gl_code", "update", a, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(mo, "gl_code", "update", org, { name: "x" }, CTX).ok).toBe(false);
    expect(canWrite(mo, "gl_code", "update", b, { name: "x" }, CTX).ok).toBe(false);
    expect(canWrite(mo, "gl_code", "update", a, { site_id: IDS.siteB }, CTX).ok).toBe(false);
    // the review's case: a manager at A re-maps «Spare parts» for every site — refused with the reason
    expect(canWrite(mo, "gl_code", "update", org, { code: "6300" }, CTX)).toEqual({
      ok: false,
      reason:
        "manager may not update organization-wide GL codes: administrators map the organization's accounts",
    });
    expect(canWrite(mo, "gl_code", "create", { ...org, id: "x" }, undefined, CTX).ok).toBe(false);
    // and no manager takes a site's code to the organization, or an org-wide one to a site
    expect(canWrite(mo, "gl_code", "update", a, { site_id: null }, CTX).ok).toBe(false);
    expect(canWrite(mo, "gl_code", "update", org, { site_id: IDS.siteA }, CTX).ok).toBe(false);
    // an administrator does all of it (the move is then the invariant's refusal, not the matrix's)
    const adm = actor("admin", [IDS.siteA, IDS.siteB]);
    expect(canWrite(adm, "gl_code", "update", a, { site_id: null }, CTX).ok).toBe(true);
    expect(canWrite(adm, "gl_code", "update", org, { site_id: IDS.siteA }, CTX).ok).toBe(true);
  });

  it("a category's gl_code_id is written by administrators; a manager still creates, renames and deletes categories", () => {
    const cat = { ...ROWS.categoryWo } as Row;
    const mgr = actor("manager", [IDS.siteA, IDS.siteB]);
    const adm = actor("admin", [IDS.siteA, IDS.siteB]);
    // a name alone, a create without a code, a delete: the manager's, as before
    expect(canWrite(mgr, "category", "update", cat, { name: "Mechanical repair" }, CTX).ok).toBe(
      true,
    );
    expect(
      canWrite(mgr, "category", "create", { ...cat, gl_code_id: null }, undefined, CTX).ok,
    ).toBe(true);
    expect(canWrite(mgr, "category", "create", { ...cat }, undefined, CTX).ok).toBe(true);
    expect(canWrite(mgr, "category", "delete", cat, undefined, CTX).ok).toBe(true);
    // the map to an account: a create naming a code, an update naming the column at all (clearing too)
    for (const patch of [{ gl_code_id: IDS.glOrg }, { gl_code_id: null }]) {
      expect(canWrite(mgr, "category", "update", cat, patch, CTX)).toEqual({
        ok: false,
        reason: "manager may not map categories to GL codes: administrators do",
      });
      expect(canWrite(adm, "category", "update", cat, patch, CTX).ok).toBe(true);
    }
    // a rename that also names the column is the map: refused as a whole
    expect(
      canWrite(mgr, "category", "update", cat, { name: "x", gl_code_id: IDS.glOrg }, CTX).ok,
    ).toBe(false);
    expect(
      canWrite(mgr, "category", "create", { ...cat, gl_code_id: IDS.glOrg }, undefined, CTX).ok,
    ).toBe(false);
    expect(
      canWrite(adm, "category", "create", { ...cat, gl_code_id: IDS.glOrg }, undefined, CTX).ok,
    ).toBe(true);
  });

  it("fixtures: a budget is read at its own site by technicians and viewers and up, written by a manager there", () => {
    for (const row of [ROWS.budgetA, ROWS.budgetGlA]) {
      for (const role of ["technician", "viewer", "manager", "admin"] as const) {
        expect(canRead(actor(role), "budget", row), role).toBe(true);
        expect(canRead(actor(role), "budget", ROWS.budgetSiteB), role).toBe(false);
      }
      expect(canRead(actor("operator"), "budget", row)).toBe(false);
      expect(readFilter(actor("operator"), "budget")).toEqual({ kind: "none" });
      for (const role of ["manager", "admin"] as const) {
        const m = actor(role);
        expect(canWrite(m, "budget", "create", row).ok).toBe(true);
        expect(canWrite(m, "budget", "update", row, { amount: 1 }).ok).toBe(true);
        expect(canWrite(m, "budget", "delete", row).ok).toBe(true);
        expect(canWrite(m, "budget", "create", ROWS.budgetSiteB).ok).toBe(false);
        expect(canWrite(m, "budget", "append", row).ok).toBe(false);
      }
      for (const role of ["technician", "viewer", "operator"] as const) {
        expect(canWrite(actor(role), "budget", "update", row, { amount: 1 }).ok, role).toBe(false);
        expect(canWrite(actor(role), "budget", "create", row).ok, role).toBe(false);
        expect(canWrite(actor(role), "budget", "delete", row).ok, role).toBe(false);
      }
    }
    // the role at the budget's own site decides: a manager at A, a technician at B
    const mt = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "technician" });
    expect(canWrite(mt, "budget", "update", ROWS.budgetA, { amount: 1 }, CTX).ok).toBe(true);
    expect(canWrite(mt, "budget", "update", ROWS.budgetSiteB, { amount: 1 }, CTX).ok).toBe(false);
    expect(canRead(mt, "budget", ROWS.budgetSiteB)).toBe(true);
  });

  it("canRead and visibleEntityIds follow the rule for every actor and row (per-site roles, viewers, no sites)", () => {
    fc.assert(
      fc.property(arbActor, arbEntity, arbCodeScope, fc.boolean(), (a, entity, scope, deleted) => {
        const base = rowOf(entity, entity === "budget" ? (scope ?? IDS.siteA) : scope);
        const row = deleted ? { ...base, deleted_at: T0 + 5 } : base;
        const expected = oracleRead(entity, a, row);
        return (
          canRead(a, entity, row, CTX) === expected &&
          (visibleEntityIds(a, entity, [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canRead for every actor and every scope, one at a time (no index games)", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES), (a, site) => {
        for (const entity of ENTITIES) {
          const row = rowOf(entity, site);
          if (canRead(a, entity, row, CTX) !== oracleRead(entity, a, row)) return false;
        }
        return (
          canRead(a, "gl_code", rowOf("gl_code", null), CTX) ===
          oracleRead("gl_code", a, rowOf("gl_code", null))
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the row's site (both scopes for a move), an administrator for an org-wide code, nobody without a site, nobody deletes a code", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbEntity,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.nat(SITES.length),
        fc.nat(SITES.length),
        fc.boolean(),
        (a, entity, action, scopeAt, moveAt, moves) => {
          // an org-wide code is the last index; a budget has none
          const scope = scopeAt === SITES.length ? null : (SITES[scopeAt] ?? null);
          const site = entity === "budget" && scope === null ? IDS.siteA : scope;
          const moveTo = moveAt === SITES.length ? null : (SITES[moveAt] ?? null);
          const row = rowOf(entity, site);
          const patch =
            action === "update"
              ? moves
                ? { site_id: moveTo, updated_at: T0 + 1 }
                : { updated_at: T0 + 1 }
              : undefined;
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moves ? moveTo : undefined;
          // a move re-decides at the target scope: the organization (null) needs an administrator
          const targetOk =
            target === undefined ||
            target === site ||
            (entity === "gl_code"
              ? reachable(a, target) && managerAt(a, target)
              : target !== null && reachable(a, target) && managerAt(a, target));
          const expected =
            editable &&
            !(entity === "gl_code" && action === "delete") &&
            a.site_ids.length > 0 &&
            reachable(a, site) &&
            managerAt(a, site) &&
            targetOk;
          const d = canWrite(a, entity, action, row, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("a GL code is never deleted: not by an admin, not an org-wide one, not a deactivated one, not a deleted row", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbCodeScope,
        fc.boolean(),
        fc.boolean(),
        (a, scope, active, deleted) => {
          const row = {
            ...rowOf("gl_code", scope),
            active,
            ...(deleted ? { deleted_at: T0 } : {}),
          };
          return !canWrite(a, "gl_code", "delete", row, undefined, CTX).ok;
        },
      ),
      { numRuns: 1000 },
    );
    const admin = actor("admin", [IDS.siteA, IDS.siteB]);
    for (const row of [ROWS.glOrg, ROWS.glA, ROWS.glSiteB]) {
      expect(canWrite(admin, "gl_code", "delete", row).ok).toBe(false);
      // while it may still rename or deactivate it
      expect(canWrite(admin, "gl_code", "update", row, { active: false }).ok).toBe(true);
    }
  });

  it("canWrite on a category: a manager anywhere writes it, but its gl_code_id only an administrator; nobody without a site (property)", () => {
    const cat = { ...ROWS.categoryWo } as Row;
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom<"create" | "update" | "delete">("create", "update", "delete"),
        fc.constantFrom<"none" | "set" | "clear" | "name">("none", "set", "clear", "name"),
        (a, action, kind) => {
          const gl = kind === "set" ? IDS.glOrg : null;
          // create: «clear» is an explicit null, which maps nothing; update: any mention of the column maps
          const row: Row = action === "create" ? { ...cat, gl_code_id: gl } : cat;
          const patch: Row | undefined =
            action !== "update"
              ? undefined
              : kind === "name"
                ? { name: "Renamed" }
                : kind === "none"
                  ? { updated_at: T0 + 1 }
                  : { gl_code_id: gl };
          const mapsAccount =
            action === "create"
              ? gl !== null
              : action === "update" && kind !== "name" && kind !== "none";
          const someManager = a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
          const expected =
            a.site_ids.length > 0 && someManager && (!mapsAccount || adminSomewhere(a));
          const d = canWrite(a, "category", action, row, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("a person with a role and no site writes no code and no budget, and reads none either (contracts §127.1)", () => {
    const ex = (role: Role): Actor => ({
      person_id: IDS.manager,
      role,
      site_ids: [],
      site_roles: {},
    });
    for (const role of ROLES) {
      const who = ex(role);
      for (const [entity, key] of [
        ["gl_code", "glOrg"],
        ["gl_code", "glA"],
        ["budget", "budgetA"],
      ] as const) {
        for (const action of ["create", "update", "delete"] as const) {
          const patch = action === "update" ? { updated_at: T0 + 1 } : undefined;
          expect(
            canWrite(who, entity, action, ROWS[key] as Row, patch, CTX).ok,
            `${role} ${action} ${key}`,
          ).toBe(false);
        }
      }
      // they still sync and receive `forget`s (§118.3), but §127.1 leaves them no row to read
      expect(canRead(who, "gl_code", ROWS.glOrg), role).toBe(false);
      expect(canRead(who, "gl_code", ROWS.glA), role).toBe(false);
      expect(canRead(who, "budget", ROWS.budgetA), role).toBe(false);
      expect(readFilter(who, "gl_code"), role).toEqual({ kind: "none" });
    }
    // the same manager with a site back is the manager of before: a site's code and budget, not the organization's
    const back = siteActor(IDS.manager, { [IDS.siteA]: "manager" });
    expect(canWrite(back, "gl_code", "update", ROWS.glA as Row, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(back, "gl_code", "update", ROWS.glOrg as Row, { name: "x" }, CTX).ok).toBe(
      false,
    );
    const boss = siteActor(IDS.admin, { [IDS.siteA]: "admin" });
    expect(canWrite(boss, "gl_code", "update", ROWS.glOrg as Row, { name: "x" }, CTX).ok).toBe(
      true,
    );
    expect(canWrite(back, "budget", "update", ROWS.budgetA as Row, { amount: 1 }, CTX).ok).toBe(
      true,
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide codes, mixed roles, no site)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    for (const e of ENTITIES) db.exec(`CREATE TABLE ${e} (id TEXT PRIMARY KEY, site_id TEXT)`);
    try {
      fc.assert(
        fc.property(
          arbActor,
          arbEntity,
          fc.array(fc.option(fc.constantFrom(...SITES), { nil: null }), { maxLength: 8 }),
          (a, entity, ss) => {
            db.exec(`DELETE FROM ${entity}`);
            const rows: Row[] = ss.map((s, i) => ({
              ...rowOf(entity, entity === "budget" ? (s ?? IDS.siteA) : s),
              id: `t${i}`,
            }));
            for (const r of rows)
              db.run(`INSERT INTO ${entity} VALUES (?, ?)`, [
                r.id as string,
                (r.site_id as string | null) ?? null,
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
          },
        ),
        { numRuns: 600 },
      );
    } finally {
      db.close();
    }
  });

  it("the generators do produce the actors the rule is about (not vacuous)", () => {
    const seen = { exMember: 0, mixed: 0, viewer: 0, operatorSomewhere: 0 };
    fc.assert(
      fc.property(arbActor, (a) => {
        if (a.site_ids.length === 0) seen.exMember += 1;
        else if (new Set(a.site_ids.map((s) => roleAt(a, s))).size > 1) seen.mixed += 1;
        if (a.site_ids.some((s) => roleAt(a, s) === "viewer")) seen.viewer += 1;
        if (a.site_ids.some((s) => roleAt(a, s) === "operator")) seen.operatorSomewhere += 1;
      }),
      { numRuns: 500 },
    );
    expect(seen.exMember).toBeGreaterThan(20);
    expect(seen.mixed).toBeGreaterThan(20);
    expect(seen.viewer).toBeGreaterThan(20);
    expect(seen.operatorSomewhere).toBeGreaterThan(20);
  });
});
