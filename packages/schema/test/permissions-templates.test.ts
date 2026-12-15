// Contracts §77.1: work order templates in the matrix. A template is read like a procedure (§53)
// — a viewer or a technician and up at its site, an org-wide one by whoever reads like a
// technician somewhere; operators never — and written by a manager at its site, an org-wide one
// by a manager anywhere. A work order's `template_id` changes nothing in the matrix: a create with
// one is allowed exactly when the create without it is. Property tests (CLAUDE.md: the matrix has
// fast-check tests) check the rules against oracles built on `roleAt(actor, site)` with per-site
// roles and viewers (§68), and `readFilter` ≡ `canRead` in SQLite.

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

/** A template of a random site (or the whole organization). */
const arbTemplate: fc.Arbitrary<Row> = fc
  .option(fc.constantFrom(...SITES), { nil: null })
  .map((site_id) => ({ ...ROWS.tplA, site_id }));

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";

/** Contracts §77.1, read side: like a procedure. */
function oracleRead(a: Actor, tpl: Row): boolean {
  if (tpl.site_id == null) return a.site_ids.some((s) => readsLikeTechnician(roleAt(a, s)));
  return readsLikeTechnician(roleAt(a, tpl.site_id));
}

/** Contracts §77.1, write side: a manager at the site, a manager at some site for an org-wide one. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("work order templates in the matrix (contracts §77.1)", () => {
  it("fixtures: a technician or viewer reads its site's and org-wide templates; an operator none", () => {
    for (const role of ["technician", "viewer", "manager"] as const) {
      const a = actor(role);
      expect(canRead(a, "work_order_template", ROWS.tplA)).toBe(true);
      expect(canRead(a, "work_order_template", ROWS.tplOrg)).toBe(true);
      expect(canRead(a, "work_order_template", ROWS.tplSiteB)).toBe(false);
    }
    const op = actor("operator");
    expect(canRead(op, "work_order_template", ROWS.tplA)).toBe(false);
    expect(canRead(op, "work_order_template", ROWS.tplOrg)).toBe(false);
    expect(readFilter(op, "work_order_template")).toEqual({ kind: "none" });
    // a technician at any site (not only the template's) reads org-wide reference data, like a procedure
    expect(canRead(actor("technician", [IDS.siteB]), "work_order_template", ROWS.tplOrg)).toBe(
      true,
    );
    // one without any site reads none (contracts §127.1)
    expect(canRead(actor("technician", []), "work_order_template", ROWS.tplOrg)).toBe(false);
    expect(readFilter(actor("technician", []), "work_order_template")).toEqual({ kind: "none" });
    // «operator on A, technician on B»: B's and org-wide templates, not A's
    const ot = siteActor(IDS.technician, { [IDS.siteA]: "operator", [IDS.siteB]: "technician" });
    expect(canRead(ot, "work_order_template", ROWS.tplA)).toBe(false);
    expect(canRead(ot, "work_order_template", ROWS.tplSiteB)).toBe(true);
    expect(canRead(ot, "work_order_template", ROWS.tplOrg)).toBe(true);
  });

  it("fixtures: managers write their site's templates and org-wide ones; below manager never", () => {
    const m = actor("manager");
    expect(canWrite(m, "work_order_template", "create", ROWS.tplA).ok).toBe(true);
    expect(canWrite(m, "work_order_template", "create", ROWS.tplOrg).ok).toBe(true);
    // an org-wide template is a manager's whatever the site they hold …
    expect(
      canWrite(actor("manager", [IDS.siteB]), "work_order_template", "update", ROWS.tplOrg, {
        name: "x",
      }).ok,
    ).toBe(true);
    // … but a manager with no site at all is no manager (contracts §118.3)
    expect(
      canWrite(actor("manager", []), "work_order_template", "update", ROWS.tplOrg, { name: "x" })
        .ok,
    ).toBe(false);
    expect(canWrite(m, "work_order_template", "delete", ROWS.tplSiteB).ok).toBe(false);
    expect(
      canWrite(actor("technician"), "work_order_template", "update", ROWS.tplA, { name: "x" }),
    ).toEqual({ ok: false, reason: "technician may not update work order templates" });
    expect(canWrite(actor("viewer"), "work_order_template", "create", ROWS.tplA).ok).toBe(false);
    expect(canWrite(m, "work_order_template", "append", ROWS.tplA).ok).toBe(false);
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    const upd = (row: Row, patch: Row) =>
      canWrite(mo, "work_order_template", "update", row, patch, CTX).ok;
    expect(upd(ROWS.tplA, { name: "x" })).toBe(true);
    expect(upd(ROWS.tplOrg, { name: "x" })).toBe(true);
    expect(upd(ROWS.tplSiteB, { name: "x" })).toBe(false);
    expect(upd(ROWS.tplA, { site_id: IDS.siteB })).toBe(false);
    expect(upd(ROWS.tplA, { site_id: null })).toBe(true);
  });

  it("canRead and visibleEntityIds follow the rule for every actor and template (per-site roles, viewers)", () => {
    fc.assert(
      fc.property(arbActor, arbTemplate, fc.boolean(), (a, tpl, deleted) => {
        const row = deleted ? { ...tpl, deleted_at: T0 + 5 } : tpl;
        const expected = oracleRead(a, row);
        return (
          canRead(a, "work_order_template", row, CTX) === expected &&
          (visibleEntityIds(a, "work_order_template", [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the template's site (both sites for a move), a manager somewhere for an org-wide one", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbTemplate,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, tpl, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { name: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (tpl.site_id as string | null) ?? null;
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
          const d = canWrite(a, "work_order_template", action, tpl, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide rows, mixed roles)", () => {
    expect(readFilter(actor("technician"), "work_order_template", "t")).toEqual({
      kind: "where",
      sql: "(t.site_id IS NULL OR t.site_id IN (?))",
      params: [IDS.siteA],
    });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE work_order_template (id TEXT PRIMARY KEY, site_id TEXT)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbTemplate, { maxLength: 8 }), (a, tpls) => {
          db.exec("DELETE FROM work_order_template");
          const rows: Row[] = tpls.map((t, i) => ({ ...t, id: `t${i}` }));
          for (const r of rows)
            db.run("INSERT INTO work_order_template VALUES (?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "work_order_template", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "work_order_template", "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT t.id FROM work_order_template t WHERE ${f.sql} ORDER BY t.id`,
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

  it("a work order's template_id never changes who may create it (contracts §77.2)", () => {
    const WOS = ["woMine", "woTheirs", "woHelped", "woSiteB"] as const;
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        fc.constantFrom(IDS.tplA, IDS.tplOrg, IDS.tplSiteB),
        (a, key, tplId) => {
          const row = ROWS[key] as Row;
          return (
            canWrite(a, "work_order", "create", { ...row, template_id: tplId }).ok ===
            canWrite(a, "work_order", "create", row).ok
          );
        },
      ),
      { numRuns: 500 },
    );
  });
});
