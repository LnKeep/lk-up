// Contracts §87.1: skills and certifications in the matrix. A skill is reference data under §68.3 —
// read by everyone of its site (an org-wide one by everyone, like a category) and written by a
// manager at its site, an org-wide one by a manager anywhere. A person's certification is read by
// the person and by the managers and admins of a site the person belongs to, written by those
// managers and admins only (an admin anywhere), and never changes owner; its scans
// (`attachment_link` on `person_certification`) are read with it and written by whoever may edit
// it. A work order's or a schedule's `required_skill_ids` change nothing in the matrix. Property
// tests check the rules against oracles built on `roleAt(actor, site)` with per-site roles and
// viewers (§68), and `readFilter` ≡ `canRead` in SQLite with live and removed memberships.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  type ReadContext,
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

/** A person with a random role (or none) at A, B and C, or a single-role actor of before §68. */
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

/** The sites each person belongs to (live memberships), random per run. */
const arbPersonSites: fc.Arbitrary<Record<string, string[]>> = fc
  .tuple(...PEOPLE.map(() => fc.subarray(SITES)))
  .map((lists) => Object.fromEntries(PEOPLE.map((p, i) => [p, lists[i] ?? []])));

const ctxOf = (sites: Record<string, string[]>): ReadContext => ({
  personSites: (id) => sites[id] ?? [],
});

const arbSkill: fc.Arbitrary<Row> = fc
  .option(fc.constantFrom(...SITES), { nil: null })
  .map((site_id) => ({ ...ROWS.skillA, site_id }));

const arbCert: fc.Arbitrary<Row> = fc
  .record({ person_id: arbPerson, valid_until: fc.constantFrom(null, "2026-11-01", "2025-01-31") })
  .map((v) => ({ ...ROWS.certTech, ...v }));

/** Contracts §87.1, the certification oracle: a manager or an admin at one of the person's sites. */
function oracleManages(a: Actor, personId: unknown, sites: Record<string, string[]>): boolean {
  if (typeof personId !== "string") return false;
  return (sites[personId] ?? []).some((s) => roleAtLeast(roleAt(a, s), "manager"));
}

function oracleReadCert(a: Actor, cert: Row, sites: Record<string, string[]>): boolean {
  return (
    cert.person_id === a.person_id || a.role === "admin" || oracleManages(a, cert.person_id, sites)
  );
}

function oracleWriteCert(a: Actor, cert: Row, sites: Record<string, string[]>): boolean {
  return a.role === "admin" || oracleManages(a, cert.person_id, sites);
}

/** A manager at the skill's site; a manager at some site for an org-wide one. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return a.site_ids.some((s) => roleAtLeast(roleAt(a, s), "manager"));
  return roleAtLeast(roleAt(a, site), "manager");
}

describe("skills in the matrix (contracts §87.1)", () => {
  it("fixtures: everyone of a site reads its skills and the org-wide ones; managers write them", () => {
    for (const role of ROLES) {
      const a = actor(role);
      expect(canRead(a, "skill", ROWS.skillA)).toBe(true);
      expect(canRead(a, "skill", ROWS.skillOrg)).toBe(true);
      expect(canRead(a, "skill", ROWS.skillSiteB)).toBe(false);
    }
    expect(canWrite(actor("manager"), "skill", "create", ROWS.skillA).ok).toBe(true);
    expect(canWrite(actor("manager"), "skill", "create", ROWS.skillOrg).ok).toBe(true);
    expect(canWrite(actor("manager"), "skill", "delete", ROWS.skillSiteB).ok).toBe(false);
    expect(canWrite(actor("technician"), "skill", "update", ROWS.skillA, { name: "x" })).toEqual({
      ok: false,
      reason: "technician may not update skills",
    });
    expect(canWrite(actor("viewer"), "skill", "create", ROWS.skillA).ok).toBe(false);
    expect(readFilter(actor("operator"), "skill", "s")).toEqual({
      kind: "where",
      sql: "(s.site_id IS NULL OR s.site_id IN (?))",
      params: [IDS.siteA],
    });
  });

  it("canRead and visibleEntityIds: the skill's site among the actor's, or org-wide", () => {
    fc.assert(
      fc.property(arbActor, arbSkill, fc.boolean(), (a, skill, deleted) => {
        const row = deleted ? { ...skill, deleted_at: T0 + 5 } : skill;
        const expected = row.site_id == null || roleAt(a, row.site_id) !== null;
        return (
          canRead(a, "skill", row) === expected &&
          (visibleEntityIds(a, "skill", [row]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the skill's site (both sites for a move), a manager somewhere for an org-wide one", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbSkill,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, skill, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { name: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (skill.site_id as string | null) ?? null;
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
          const d = canWrite(a, "skill", action, skill, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("certifications in the matrix (contracts §87.1)", () => {
  it("fixtures: the person and their site's managers read it; only managers and admins write it", () => {
    // the technician (site A) reads their own; the manager of A and the admin read and write it
    expect(canRead(actor("technician"), "person_certification", ROWS.certTech, CTX)).toBe(true);
    expect(canRead(actor("manager"), "person_certification", ROWS.certTech, CTX)).toBe(true);
    expect(canRead(actor("admin", [IDS.siteB]), "person_certification", ROWS.certOther, CTX)).toBe(
      true,
    );
    // an admin with no site left reads none (contracts §127.1)
    expect(canRead(actor("admin", []), "person_certification", ROWS.certOther, CTX)).toBe(false);
    // a colleague technician or operator of A does not read it; the manager of A not B's person's
    expect(canRead(actor("operator"), "person_certification", ROWS.certTech, CTX)).toBe(false);
    expect(canRead(actor("viewer"), "person_certification", ROWS.certTech, CTX)).toBe(false);
    expect(canRead(actor("manager"), "person_certification", ROWS.certOther, CTX)).toBe(false);
    // the person may not write their own
    expect(
      canWrite(actor("technician"), "person_certification", "update", ROWS.certTech, {
        valid_until: "2030-01-01",
      }),
    ).toEqual({ ok: false, reason: "technician may not update certifications of this person" });
    expect(
      canWrite(actor("manager"), "person_certification", "create", ROWS.certTech, undefined, CTX)
        .ok,
    ).toBe(true);
    // without the person's sites nobody but an admin writes
    expect(canWrite(actor("manager"), "person_certification", "create", ROWS.certTech).ok).toBe(
      false,
    );
    expect(
      canWrite(actor("manager"), "person_certification", "update", ROWS.certTech, {
        person_id: IDS.operator,
      }),
    ).toEqual({ ok: false, reason: "a certification cannot change owner" });
    // the SQL: one's own, plus the people of the manager's sites
    expect(readFilter(actor("technician"), "person_certification", "c")).toEqual({
      kind: "where",
      sql: "c.person_id = ?",
      params: [IDS.technician],
    });
    expect(readFilter(actor("admin"), "person_certification")).toEqual({ kind: "all" });
  });

  it("canRead: the person, an admin, or a manager/admin at one of the person's sites (roleAt)", () => {
    fc.assert(
      fc.property(arbActor, arbCert, arbPersonSites, (a, cert, sites) => {
        const expected = oracleReadCert(a, cert, sites);
        return (
          canRead(a, "person_certification", cert, ctxOf(sites)) === expected &&
          (visibleEntityIds(a, "person_certification", [cert], ctxOf(sites)).length === 1) ===
            expected
        );
      }),
      { numRuns: 2000 },
    );
  });

  it("canWrite: an admin or a manager at one of the person's sites; never another owner, never append", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbCert,
        arbPersonSites,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(arbPerson, { nil: undefined }),
        (a, cert, sites, action, newOwner) => {
          const patch =
            action === "update"
              ? newOwner === undefined
                ? { valid_until: "2030-01-01", updated_at: T0 + 1 }
                : { person_id: newOwner, updated_at: T0 + 1 }
              : undefined;
          const editable = action === "create" || action === "update" || action === "delete";
          const moved = patch !== undefined && "person_id" in patch && newOwner !== cert.person_id;
          const expected = editable && !moved && oracleWriteCert(a, cert, sites);
          const d = canWrite(a, "person_certification", action, cert, patch, ctxOf(sites));
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("a scan is read with its certification and written by whoever may edit it", () => {
    fc.assert(
      fc.property(arbActor, arbCert, arbPersonSites, fc.boolean(), (a, cert, sites, retract) => {
        const ctx: ReadContext = {
          ...ctxOf(sites),
          parent: (entity, id) =>
            entity === "person_certification" && id === cert.id ? cert : undefined,
        };
        const scan = { ...ROWS.attachmentOnCert, entity_id: cert.id };
        const read = canRead(a, "attachment_link", scan, ctx);
        const write = canWrite(
          a,
          "attachment_link",
          retract ? "retract" : "append",
          scan,
          retract ? { ...scan, retracts: scan.id } : undefined,
          ctx,
        );
        return (
          read === oracleReadCert(a, cert, sites) &&
          write.ok === (read && oracleWriteCert(a, cert, sites))
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (live and removed memberships)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE person_certification (id TEXT PRIMARY KEY, person_id TEXT)");
    db.exec("CREATE TABLE membership (person_id TEXT, site_id TEXT, deleted_at INTEGER)");
    const arbMembership = fc.record({
      person_id: arbPerson,
      site_id: fc.constantFrom(...SITES),
      deleted: fc.boolean(),
    });
    try {
      fc.assert(
        fc.property(
          arbActor,
          fc.array(arbCert, { maxLength: 8 }),
          fc.array(arbMembership, { maxLength: 10 }),
          (a, certs, memberships) => {
            db.exec("DELETE FROM person_certification");
            db.exec("DELETE FROM membership");
            const rows = certs.map((c, i) => ({
              ...c,
              id: `c${i}`,
              person_id: String(c.person_id),
            }));
            for (const r of rows)
              db.run("INSERT INTO person_certification VALUES (?, ?)", [r.id, r.person_id]);
            const sites: Record<string, string[]> = {};
            for (const m of memberships) {
              db.run("INSERT INTO membership VALUES (?, ?, ?)", [
                m.person_id,
                m.site_id,
                m.deleted ? T0 : null,
              ]);
              if (!m.deleted) sites[m.person_id] = [...(sites[m.person_id] ?? []), m.site_id];
            }
            const expected = rows
              .filter((r) => canRead(a, "person_certification", r, ctxOf(sites)))
              .map((r) => r.id)
              .sort();
            const f = readFilter(a, "person_certification", "c");
            if (f.kind === "none") return expected.length === 0;
            if (f.kind === "all") return expected.length === rows.length;
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT c.id FROM person_certification c WHERE ${f.sql} ORDER BY c.id`,
                f.params,
              )
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          },
        ),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });

  it("required_skill_ids never changes who may write a work order or a schedule (contracts §87.1)", () => {
    const WOS = ["woMine", "woTheirs", "woHelped", "woSiteB", "pmA", "pmSiteB"] as const;
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        fc.constantFrom<WriteAction>("create", "update"),
        fc.subarray([IDS.skillA, IDS.skillOrg, IDS.skillSiteB]),
        (a, key, action, skills) => {
          const row = ROWS[key] as Row;
          const entity = key.startsWith("pm") ? "pm_schedule" : "work_order";
          if (action === "create")
            return (
              canWrite(a, entity, "create", { ...row, required_skill_ids: skills }, undefined, CTX)
                .ok === canWrite(a, entity, "create", row, undefined, CTX).ok
            );
          // an update of the skills alone is allowed exactly when an edit of the title is, and
          // never to an operator (outside OPERATOR_WO_FIELDS)
          const skillsOk = canWrite(
            a,
            entity,
            "update",
            row,
            { required_skill_ids: skills, updated_at: T0 + 1 },
            CTX,
          ).ok;
          const titleOk = canWrite(
            a,
            entity,
            "update",
            row,
            { title: "Renamed", updated_at: T0 + 1 },
            CTX,
          ).ok;
          return skillsOk === titleOk;
        },
      ),
      { numRuns: 1000 },
    );
  });
});
