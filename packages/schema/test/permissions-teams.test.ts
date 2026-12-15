// Contracts §69: teams in the matrix. A team is read like a procedure (§53) — a viewer or a
// technician and up at its site, an org-wide one by whoever reads like a technician somewhere —
// and an operator reads only the teams they are a member of; it is written by a manager at its
// site, an org-wide one by a manager anywhere; a work order's `team_id` is written exactly by
// whoever may change its `assignee_id`. Property tests (CLAUDE.md: the matrix has fast-check
// tests) check the rules against oracles that read `site_roles` themselves, with per-site roles
// and viewers (§68), and `readFilter` ≡ `canRead` in SQLite.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  isTeamMember,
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

/** A team of a random site (or the whole organization) with random members. */
const arbTeam: fc.Arbitrary<Row> = fc
  .record({
    site_id: fc.option(fc.constantFrom(...SITES), { nil: null }),
    member_ids: fc.uniqueArray(arbPerson, { maxLength: 3 }),
  })
  .map((t) => ({ ...ROWS.teamA, ...t, lead_id: t.member_ids[0] ?? null }));

const rank = (r: Role) => ROLES.indexOf(r);

/**
 * The actor's role at a site as the contract words it (§68.2), read from `site_roles` directly:
 * none outside their sites; an admin anywhere is admin everywhere; else the site's own role.
 */
function oracleRoleAt(a: Actor, site: string): Role | null {
  if (!a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  return a.site_roles?.[site] ?? a.role;
}

/** Every role the actor holds at some site (their highest alone when they have none). */
function oracleRoles(a: Actor): Role[] {
  return a.site_ids.length === 0 ? [a.role] : a.site_ids.map((s) => oracleRoleAt(a, s) as Role);
}

const readsLikeTechnician = (r: Role | null) => r !== null && r !== "operator";

/** Contracts §69.1, read side; contracts §127.1: a person with no site reads none (a member too). */
function oracleRead(a: Actor, team: Row): boolean {
  if (a.site_ids.length === 0) return false;
  const member = Array.isArray(team.member_ids) && team.member_ids.includes(a.person_id);
  if (team.site_id == null) return oracleRoles(a).some(readsLikeTechnician) || member;
  const role = oracleRoleAt(a, team.site_id as string);
  if (role === null) return false;
  return role !== "operator" || member;
}

/** Contracts §69.1, write side: a manager at the site, a manager anywhere for an org-wide team. */
function oracleManagerAt(a: Actor, site: string | null): boolean {
  if (site === null) return rank(a.role) >= rank("manager");
  const role = oracleRoleAt(a, site);
  return role !== null && rank(role) >= rank("manager");
}

describe("teams in the matrix (contracts §69.1)", () => {
  it("fixtures: a technician reads its site's and org-wide teams; an operator only the teams they are in", () => {
    const tech = actor("technician");
    expect(canRead(tech, "team", ROWS.teamA)).toBe(true);
    expect(canRead(tech, "team", ROWS.teamOrg)).toBe(true);
    expect(canRead(tech, "team", ROWS.teamSiteB)).toBe(false);
    const op = actor("operator");
    expect(canRead(op, "team", ROWS.teamA)).toBe(true); // a member
    expect(canRead(op, "team", ROWS.teamTechs)).toBe(false); // not a member
    expect(canRead(op, "team", ROWS.teamOrg)).toBe(false); // org-wide, not a member
    expect(canRead(op, "team", { ...ROWS.teamOrg, member_ids: [IDS.operator] })).toBe(true);
    expect(canRead(op, "team", ROWS.teamSiteB)).toBe(false); // a member, outside their sites
    expect(canRead(actor("viewer"), "team", ROWS.teamTechs)).toBe(true);
    // a deleted team stays readable (the names on old work orders)
    expect(canRead(tech, "team", { ...ROWS.teamA, deleted_at: T0 + 5 })).toBe(true);
    expect(isTeamMember(ROWS.teamA, IDS.operator)).toBe(true);
    expect(isTeamMember({ member_ids: null }, IDS.operator)).toBe(false);
  });

  it("fixtures: a Washdown crew is read like any team — its member operator, not another operator (contracts §172.2)", () => {
    expect(ROWS.teamCrew).toMatchObject({ kind: "washdown", member_ids: [IDS.operator] });
    // the washer's phone holds the crew: an operator reads the teams they are a member of
    expect(canRead(actor("operator"), "team", ROWS.teamCrew)).toBe(true);
    // another operator of the same site does not (the Home decides from the replica, so theirs is plain)
    const other = { ...actor("operator"), person_id: IDS.otherPerson };
    expect(canRead(other, "team", ROWS.teamCrew)).toBe(false);
    // the rule does not look at the kind: a technician and a viewer read it, a deleted crew stays readable
    expect(canRead(actor("technician"), "team", ROWS.teamCrew)).toBe(true);
    expect(canRead(actor("viewer"), "team", ROWS.teamCrew)).toBe(true);
    expect(canRead(actor("operator"), "team", { ...ROWS.teamCrew, deleted_at: T0 + 5 })).toBe(true);
    // the crew is written by a manager, and the mark is one more field of the same update
    expect(canWrite(actor("manager"), "team", "update", ROWS.teamCrew, { kind: null }).ok).toBe(
      true,
    );
    expect(
      canWrite(actor("technician"), "team", "update", ROWS.teamA, { kind: "washdown" }).ok,
    ).toBe(false);
    expect(canWrite(actor("operator"), "team", "update", ROWS.teamCrew, { kind: null }).ok).toBe(
      false,
    );
  });

  it("fixtures: managers write their site's teams and org-wide ones; below manager never", () => {
    const m = actor("manager");
    expect(canWrite(m, "team", "create", ROWS.teamA).ok).toBe(true);
    expect(canWrite(m, "team", "create", ROWS.teamOrg).ok).toBe(true);
    // an org-wide team is a manager's whatever the site they hold …
    expect(
      canWrite(actor("manager", [IDS.siteB]), "team", "update", ROWS.teamOrg, { name: "x" }).ok,
    ).toBe(true);
    // … but a manager with no site at all is no manager (contracts §118.3)
    expect(canWrite(actor("manager", []), "team", "update", ROWS.teamOrg, { name: "x" }).ok).toBe(
      false,
    );
    expect(canWrite(m, "team", "delete", ROWS.teamSiteB).ok).toBe(false);
    const d = canWrite(actor("technician"), "team", "update", ROWS.teamA, { name: "x" });
    expect(d).toEqual({ ok: false, reason: "technician may not update teams" });
    expect(canWrite(actor("viewer"), "team", "create", ROWS.teamA)).toEqual({
      ok: false,
      reason: "viewer may not create team",
    });
    expect(canWrite(m, "team", "append", ROWS.teamA).ok).toBe(false);
    // «manager on A, operator on B»: A's teams and org-wide ones, not B's
    const mo = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "operator" });
    expect(canWrite(mo, "team", "update", ROWS.teamA, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(mo, "team", "update", ROWS.teamOrg, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(mo, "team", "update", ROWS.teamSiteB, { name: "x" }, CTX).ok).toBe(false);
    expect(canWrite(mo, "team", "update", ROWS.teamA, { site_id: IDS.siteB }, CTX).ok).toBe(false);
    expect(canWrite(mo, "team", "update", ROWS.teamA, { site_id: null }, CTX).ok).toBe(true);
  });

  it("canRead and visibleEntityIds follow the rule for every actor and team (per-site roles, viewers, members)", () => {
    fc.assert(
      fc.property(arbActor, arbTeam, (a, team) => {
        const expected = oracleRead(a, team);
        return (
          canRead(a, "team", team, CTX) === expected &&
          (visibleEntityIds(a, "team", [team]).length === 1) === expected
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("canWrite: a manager at the team's site (both sites for a move), any manager for an org-wide one; a reason on every refusal", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbTeam,
        fc.constantFrom<WriteAction>("create", "update", "delete", "append", "retract"),
        fc.option(fc.option(fc.constantFrom(...SITES), { nil: null }), { nil: undefined }),
        (a, team, action, moveTo) => {
          const patch =
            action === "update"
              ? moveTo === undefined
                ? { name: "Renamed", updated_at: T0 + 1 }
                : { site_id: moveTo, updated_at: T0 + 1 }
              : undefined;
          const site = (team.site_id as string | null) ?? null;
          const reachable = (s: string | null) => s === null || a.site_ids.includes(s);
          const editable = action === "create" || action === "update" || action === "delete";
          const target = action === "update" && moveTo !== undefined ? moveTo : undefined;
          // Contracts §118.3: an actor with no sites writes nothing, an org-wide team included.
          const expected =
            editable &&
            a.site_ids.length > 0 &&
            reachable(site) &&
            oracleManagerAt(a, site) &&
            (target === undefined ||
              target === site ||
              (reachable(target) && oracleManagerAt(a, target)));
          const d = canWrite(a, "team", action, team, patch, CTX);
          return d.ok === expected && (d.ok || d.reason.length > 0);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (org-wide rows, members, mixed roles)", () => {
    expect(readFilter(actor("technician"), "team", "t")).toEqual({
      kind: "where",
      sql: "(t.site_id IS NULL OR t.site_id IN (?))",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("operator"), "team")).toEqual({
      kind: "where",
      sql: "(site_id IS NULL OR site_id IN (?)) AND EXISTS (SELECT 1 FROM json_each(member_ids) WHERE json_each.value = ?)",
      params: [IDS.siteA, IDS.operator],
    });
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE team (id TEXT PRIMARY KEY, site_id TEXT, member_ids TEXT NOT NULL)");
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbTeam, { maxLength: 8 }), (a, teams) => {
          db.exec("DELETE FROM team");
          const rows: Row[] = teams.map((t, i) => ({ ...t, id: `t${i}` }));
          for (const r of rows)
            db.run("INSERT INTO team VALUES (?, ?, ?)", [
              r.id as string,
              (r.site_id as string | null) ?? null,
              JSON.stringify(r.member_ids),
            ]);
          const expected = rows
            .filter((r) => canRead(a, "team", r))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "team", "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(`SELECT t.id FROM team t WHERE ${f.sql} ORDER BY t.id`, f.params)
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

describe("a work order's and a schedule's team (contracts §69.2)", () => {
  const WOS = ["woMine", "woTheirs", "woHelped", "woSiteB"] as const;

  it("team_id on a work order is written exactly by whoever may change its assignee", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...WOS),
        fc.option(fc.constantFrom(IDS.teamA, IDS.teamOrg), { nil: null }),
        fc.boolean(),
        (a, key, teamId, alongStatus) => {
          const row = ROWS[key] as Row;
          const extra = alongStatus ? { status: "in_progress" } : {};
          const team = canWrite(a, "work_order", "update", row, {
            ...extra,
            team_id: teamId,
            updated_at: T0 + 1,
          });
          const assignee = canWrite(a, "work_order", "update", row, {
            ...extra,
            assignee_id: IDS.technician,
            updated_at: T0 + 1,
          });
          const created = canWrite(a, "work_order", "create", { ...row, team_id: teamId });
          const createdPlain = canWrite(a, "work_order", "create", row);
          return team.ok === assignee.ok && created.ok === createdPlain.ok;
        },
      ),
      { numRuns: 500 },
    );
    // an operator on their own work order: the status yes, the team no
    const op = actor("operator");
    const d = canWrite(op, "work_order", "update", ROWS.woMine, { team_id: IDS.teamA });
    expect(d).toEqual({ ok: false, reason: "operator may not change team_id on a work order" });
    expect(
      canWrite(actor("technician"), "work_order", "update", ROWS.woTheirs, { team_id: null }).ok,
    ).toBe(true);
  });

  it("team_id on a PM schedule is the manager's, as the rest of the schedule", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom("pmA", "pmSiteB" as const), (a, key) => {
        const row = ROWS[key] as Row;
        return (
          canWrite(a, "pm_schedule", "update", row, { team_id: IDS.teamA }).ok ===
          canWrite(a, "pm_schedule", "update", row, { title: "x" }).ok
        );
      }),
    );
  });
});
