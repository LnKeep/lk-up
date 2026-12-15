// Contracts §76.2: org-wide parts in the matrix. A part with `site_id` null is read by whoever reads
// parts at some site (a viewer or a technician and up somewhere; operators never), like an
// org-wide procedure, and written by a manager of any site; making a site's part org-wide (or the
// reverse) needs the manager at the site too. Its movements are decided by the role at the
// movement's site and its compatibility rows by their own (the asset's) site. Property tests
// (fast-check) check the rules against oracles that read `site_roles` themselves (§68), and
// `readFilter` ≡ `canRead` in SQLite with org-wide rows.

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
import type { MovementReason, Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITE_D = "01SITEDNOBODY0000000000000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C, SITE_D];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];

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

const PART_ORG: Row = { ...ROWS.partA, id: "01PARTORGWIDE0000000000000", site_id: null };

/** A part of a random site, or org-wide. */
const arbPart: fc.Arbitrary<Row> = fc
  .option(fc.constantFrom(...SITES), { nil: null })
  .map((site_id) => ({ ...ROWS.partA, site_id }));

const rank = (r: Role) => ROLES.indexOf(r);

/** The actor's role at a site as §68.2 words it, read from `site_roles` directly. */
function oracleRoleAt(a: Actor, site: string): Role | null {
  if (!a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  return a.site_roles?.[site] ?? a.role;
}

/** Every role the actor holds at some site (their highest alone when they have none). */
function oracleRoles(a: Actor): Role[] {
  return a.site_ids.length === 0 ? [a.role] : a.site_ids.map((s) => oracleRoleAt(a, s) as Role);
}

const readsParts = (r: Role | null) => r !== null && r !== "operator";

/** Contracts §76.2, read side; contracts §127.1: a person with no site reads none. */
function oracleRead(a: Actor, part: Row): boolean {
  if (a.site_ids.length === 0) return false;
  if (part.site_id == null) return oracleRoles(a).some(readsParts);
  return readsParts(oracleRoleAt(a, part.site_id as string));
}

/** A manager at the site; a manager anywhere (the highest role) for the whole organization. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return rank(a.role) >= rank("manager");
  const role = oracleRoleAt(a, site);
  return role !== null && rank(role) >= rank("manager");
}

describe("org-wide parts in the matrix (contracts §76.2)", () => {
  it("fixtures: technicians and viewers of any site read an org-wide part; operators never", () => {
    expect(canRead(actor("technician"), "part", PART_ORG)).toBe(true);
    expect(canRead(actor("viewer"), "part", PART_ORG)).toBe(true);
    expect(canRead(actor("technician", [IDS.siteB]), "part", PART_ORG)).toBe(true);
    expect(canRead(actor("operator"), "part", PART_ORG)).toBe(false);
    // «operator on A, technician on B» reads it (through B); «operator everywhere» does not
    const ot = siteActor(IDS.technician, { [IDS.siteA]: "operator", [IDS.siteB]: "technician" });
    expect(canRead(ot, "part", PART_ORG)).toBe(true);
    expect(canRead(ot, "part", ROWS.partA)).toBe(false);
    // «viewer on A, operator on B»: the highest role is operator, the viewer site still reads
    const vo = siteActor(IDS.viewer, { [IDS.siteA]: "viewer", [IDS.siteB]: "operator" });
    expect(canRead(vo, "part", PART_ORG)).toBe(true);
  });

  it("fixtures: a manager anywhere writes an org-wide part; a site's part goes org-wide and back with the manager there", () => {
    const m = actor("manager");
    expect(canWrite(m, "part", "create", PART_ORG).ok).toBe(true);
    expect(
      canWrite(actor("manager", [IDS.siteB]), "part", "update", PART_ORG, { name: "x" }).ok,
    ).toBe(true);
    expect(canWrite(actor("technician"), "part", "update", PART_ORG, { name: "x" })).toEqual({
      ok: false,
      reason: "technician may not update part",
    });
    expect(canWrite(actor("viewer"), "part", "create", PART_ORG)).toEqual({
      ok: false,
      reason: "viewer may not create part",
    });
    // «manager on A, operator on B»: A's part org-wide yes; B's part org-wide no; org-wide → B no
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    expect(canWrite(mo, "part", "update", ROWS.partA, { site_id: null }, CTX).ok).toBe(true);
    expect(canWrite(mo, "part", "update", ROWS.partSiteB, { site_id: null }, CTX).ok).toBe(false);
    expect(canWrite(mo, "part", "update", PART_ORG, { site_id: IDS.siteB }, CTX).ok).toBe(false);
    expect(canWrite(mo, "part", "update", PART_ORG, { site_id: IDS.siteA }, CTX).ok).toBe(true);
    // a technician never changes the scope
    expect(canWrite(actor("technician"), "part", "update", ROWS.partA, { site_id: null }).ok).toBe(
      false,
    );
  });

  it("canRead and visibleEntityIds follow the rule for every actor and part (per-site roles, viewers, operators)", () => {
    fc.assert(
      fc.property(arbActor, arbPart, (a, part) => {
        const expected = oracleRead(a, part);
        return (
          canRead(a, "part", part, CTX) === expected &&
          (visibleEntityIds(a, "part", [part]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the part's site (both ends of a scope change), any manager for an org-wide one; a reason on every refusal", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbPart,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, part, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { name: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (part.site_id as string | null) ?? null;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          // Contracts §118.3: an actor with no sites writes nothing, an org-wide part included.
          const expected =
            editable &&
            a.site_ids.length > 0 &&
            reachable(site) &&
            oracleManagerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (reachable(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, "part", action, part, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("a movement of an org-wide part is decided by the role at the movement's site, as for any part", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C),
        fc.constantFrom<MovementReason>("consumption", "return", "receipt", "adjustment"),
        fc.boolean(),
        (a, site, reason, orgWide) => {
          const partId = orgWide ? (PART_ORG.id as string) : IDS.part;
          const row = { ...ROWS.consumptionByTech, site_id: site, part_id: partId, reason };
          const sitePart = { ...row, part_id: IDS.part };
          const role = oracleRoleAt(a, site);
          const expected =
            role !== null &&
            role !== "viewer" &&
            role !== "operator" &&
            (role !== "technician" || reason === "consumption" || reason === "return");
          const d = canWrite(a, "inventory_movement", "append", row, undefined, CTX);
          return (
            d.ok === expected &&
            d.ok === canWrite(a, "inventory_movement", "append", sitePart, undefined, CTX).ok &&
            canRead(a, "inventory_movement", row, CTX) === readsParts(role)
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a compatibility row of an org-wide part is read and written by its own (the asset's) site", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(IDS.siteA, IDS.siteB, SITE_C), (a, site) => {
        const row = { ...ROWS.compatA, site_id: site, part_id: PART_ORG.id };
        const role = oracleRoleAt(a, site);
        return (
          canRead(a, "part_compatibility", row, CTX) === readsParts(role) &&
          canWrite(a, "part_compatibility", "create", row, undefined, CTX).ok ===
            (role !== null && rank(role) >= rank("manager"))
        );
      }),
      { numRuns: 300 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide rows, mixed roles, viewers)", () => {
    expect(readFilter(actor("technician"), "part", "p")).toEqual({
      kind: "where",
      sql: "(p.site_id IS NULL OR p.site_id IN (?))",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("operator"), "part")).toEqual({ kind: "none" });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE part (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbPart, { maxLength: 8 }), (a, parts) => {
          db.exec("DELETE FROM part");
          const rows: Row[] = parts.map((p, i) => ({ ...p, id: `p${i}` }));
          for (const r of rows) {
            db.run("INSERT INTO part VALUES (?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          }
          const expected = rows
            .filter((r) => canRead(a, "part", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "part", "p");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(`SELECT p.id FROM part p WHERE ${f.sql} ORDER BY p.id`, f.params)
            .map((r) => r.id);
          return JSON.stringify(got) === JSON.stringify(expected);
        }),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });

  it("with no org-wide part in sight, a site's part answers as before §76 (regression guard)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.option(fc.constantFrom(...SITES), { nil: undefined }),
        (a, site, moveTo) => {
          const part = { ...ROWS.partA, site_id: site };
          // A site's part reads like any inventory row of its site.
          const inventory = { ...ROWS.storeroomA, site_id: site };
          const patch = moveTo === undefined ? { name: "x" } : { site_id: moveTo };
          return (
            canRead(a, "part", part) === canRead(a, "storeroom", inventory) &&
            canWrite(a, "part", "update", part, patch).ok ===
              canWrite(a, "part_compatibility", "update", { ...ROWS.compatA, site_id: site }, patch)
                .ok
          );
        },
      ),
      { numRuns: 500 },
    );
  });
});
