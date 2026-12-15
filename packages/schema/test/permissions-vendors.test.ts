// Contracts §84.1: vendors in the matrix. A vendor is read like a procedure (§53) — a viewer or a
// technician and up at its site, an org-wide one by whoever reads like a technician somewhere;
// operators never — and written by a manager at its site, an org-wide one by a manager anywhere.
// An asset's or a part's `vendor_id` changes nothing in the matrix. Property tests (CLAUDE.md: the
// matrix has fast-check tests) check the rules against oracles built on `roleAt(actor, site)` with
// per-site roles and viewers (§68), and `readFilter` ≡ `canRead` in SQLite.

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

/**
 * A person with a random role (or none) at each of A, B and C — at least one site, so the
 * organization-wide rules read from the sites' roles; D is nobody's. Also the single-role actor
 * of before §68 (no `site_roles`).
 */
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

/** A vendor of a random site (or the whole organization). */
const arbVendor: fc.Arbitrary<Row> = fc
  .option(fc.constantFrom(...SITES), { nil: null })
  .map((site_id) => ({ ...ROWS.vendorA, site_id }));

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";

/** Contracts §84.1, read side: like a procedure. */
function oracleRead(a: Actor, v: Row): boolean {
  if (v.site_id == null) return a.site_ids.some((s) => readsLikeTechnician(roleAt(a, s)));
  return readsLikeTechnician(roleAt(a, v.site_id));
}

/** Contracts §84.1, write side: a manager at the site, a manager at some site for an org-wide one. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("vendors in the matrix (contracts §84.1)", () => {
  it("fixtures: a technician or viewer reads its site's and org-wide vendors; an operator none", () => {
    for (const role of ["technician", "viewer", "manager"] as const) {
      const a = actor(role);
      expect(canRead(a, "vendor", ROWS.vendorA)).toBe(true);
      expect(canRead(a, "vendor", ROWS.vendorOrg)).toBe(true);
      expect(canRead(a, "vendor", ROWS.vendorSiteB)).toBe(false);
    }
    const op = actor("operator");
    expect(canRead(op, "vendor", ROWS.vendorA)).toBe(false);
    expect(canRead(op, "vendor", ROWS.vendorOrg)).toBe(false);
    expect(readFilter(op, "vendor")).toEqual({ kind: "none" });
    // a technician at any site (not only the vendor's) reads org-wide vendors, like a procedure
    expect(canRead(actor("technician", [IDS.siteB]), "vendor", ROWS.vendorOrg)).toBe(true);
    // one without any site reads none (contracts §127.1)
    expect(canRead(actor("technician", []), "vendor", ROWS.vendorOrg)).toBe(false);
    expect(readFilter(actor("technician", []), "vendor")).toEqual({ kind: "none" });
    // «operator on A, technician on B»: B's and org-wide vendors, not A's
    const ot = siteActor(IDS.technician, { [IDS.siteA]: "operator", [IDS.siteB]: "technician" });
    expect(canRead(ot, "vendor", ROWS.vendorA)).toBe(false);
    expect(canRead(ot, "vendor", ROWS.vendorSiteB)).toBe(true);
    expect(canRead(ot, "vendor", ROWS.vendorOrg)).toBe(true);
  });

  it("fixtures: managers write their site's vendors and org-wide ones; below manager never", () => {
    const m = actor("manager");
    expect(canWrite(m, "vendor", "create", ROWS.vendorA).ok).toBe(true);
    expect(canWrite(m, "vendor", "create", ROWS.vendorOrg).ok).toBe(true);
    // an org-wide vendor is a manager's whatever the site they hold …
    expect(
      canWrite(actor("manager", [IDS.siteB]), "vendor", "update", ROWS.vendorOrg, { name: "x" }).ok,
    ).toBe(true);
    // … but a manager with no site at all is no manager (contracts §118.3)
    expect(
      canWrite(actor("manager", []), "vendor", "update", ROWS.vendorOrg, { name: "x" }).ok,
    ).toBe(false);
    expect(canWrite(m, "vendor", "delete", ROWS.vendorSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "vendor", "update", ROWS.vendorA, { name: "x" })).toEqual({
      ok: false,
      reason: "technician may not update vendors",
    });
    expect(canWrite(actor("viewer"), "vendor", "create", ROWS.vendorA).ok).toBe(false);
    expect(canWrite(m, "vendor", "append", ROWS.vendorA).ok).toBe(false);
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    const upd = (row: Row, patch: Row) => canWrite(mo, "vendor", "update", row, patch, CTX).ok;
    expect(upd(ROWS.vendorA, { name: "x" })).toBe(true);
    expect(upd(ROWS.vendorOrg, { name: "x" })).toBe(true);
    expect(upd(ROWS.vendorSiteB, { name: "x" })).toBe(false);
    expect(upd(ROWS.vendorA, { site_id: IDS.siteB })).toBe(false);
    expect(upd(ROWS.vendorA, { site_id: null })).toBe(true);
  });

  it("canRead and visibleEntityIds follow the rule for every actor and vendor (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbVendor, fc.boolean(), (a, v, deleted) => {
        const row = deleted ? { ...v, deleted_at: T0 + 5 } : v;
        const expected = oracleRead(a, row);
        return (
          canRead(a, "vendor", row, CTX) === expected &&
          (visibleEntityIds(a, "vendor", [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the vendor's site (both sites for a move), a manager somewhere for an org-wide one", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbVendor,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, v, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { name: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (v.site_id as string | null) ?? null;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          const expected =
            editable &&
            reachable(site) &&
            oracleManagerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (reachable(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, "vendor", action, v, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide rows, mixed roles)", () => {
    expect(readFilter(actor("technician"), "vendor", "t")).toEqual({
      kind: "where",
      sql: "(t.site_id IS NULL OR t.site_id IN (?))",
      params: [IDS.siteA],
    });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE vendor (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbVendor, { maxLength: 8 }), (a, vs) => {
          db.exec("DELETE FROM vendor");
          const rows: Row[] = vs.map((t, i) => ({ ...t, id: `t${i}` }));
          for (const r of rows)
            db.run("INSERT INTO vendor VALUES (?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "vendor", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "vendor", "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(`SELECT t.id FROM vendor t WHERE ${f.sql} ORDER BY t.id`, f.params)
            .map((r) => r.id);
          return JSON.stringify(got) === JSON.stringify(expected);
        }),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });

  it("an asset's or a part's vendor_id never changes who may write it (contracts §84.2)", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom("assetA", "assetB", "partA", "partSiteB"),
        fc.constantFrom<WriteAction>("create", "update"),
        fc.constantFrom(IDS.vendorA, IDS.vendorOrg, IDS.vendorSiteB),
        (a, key, action, vendorId) => {
          const row = ROWS[key] as Row;
          const entity = key.startsWith("asset") ? "asset" : "part";
          const withVendor =
            action === "create"
              ? canWrite(a, entity, action, { ...row, vendor_id: vendorId }, undefined, CTX).ok
              : canWrite(a, entity, action, row, { vendor_id: vendorId }, CTX).ok;
          const without =
            action === "create"
              ? canWrite(a, entity, action, row, undefined, CTX).ok
              : canWrite(a, entity, action, row, { name: "Renamed" }, CTX).ok;
          return withVendor === without;
        },
      ),
      { numRuns: 500 },
    );
  });
});
