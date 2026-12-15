// Contracts §170.3: an operator's check of a machine in the matrix. An `inspection` is read by every
// role at its site, appended as oneself by operators and up (a viewer never), never updated, and
// retracted by managers and up; a `procedure` switched to Operator check (`operator_check`) is also
// read by the operators of its site, and an org-wide one wherever they hold a role. A check is no
// work order: reading it reads no colleague's work. Property tests (CLAUDE.md: the matrix has
// fast-check tests) judge against oracles built on `roleAt` with per-site roles (never
// `actor.role`), and the SQL of `readFilter` selects exactly what `canRead` allows.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  isOperatorCheck,
  type Row,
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

const holds = (a: Actor, site: unknown) => roleAt(a, site) !== null;
const managerAt = (a: Actor, site: unknown) => roleAtLeast(roleAt(a, site), "manager");
/** The roles an actor holds anywhere (their highest alone with no site and no `site_roles`). */
const rolesOf = (a: Actor): Role[] =>
  a.site_ids.length === 0 ? [] : a.site_ids.map((s) => roleAt(a, s) as Role);
const readsLikeTechnicianAt = (a: Actor, site: unknown) => {
  const role = roleAt(a, site);
  return role !== null && role !== "operator";
};

describe("an operator's check in the matrix (contracts §170.3)", () => {
  it("fixtures: every role of the site reads the check, an operator appends as themselves and a manager retracts", () => {
    for (const role of ROLES) {
      const a = actor(role);
      expect(canRead(a, "inspection", ROWS.checkMine, CTX)).toBe(true);
      expect(canRead(a, "inspection", ROWS.checkTheirs, CTX)).toBe(true);
      // the other site's check is never read
      expect(canRead(a, "inspection", ROWS.checkSiteB, CTX)).toBe(false);
    }
    // the operator appends a check of their site as themselves …
    const op = actor("operator");
    expect(canWrite(op, "inspection", "append", ROWS.checkMine, undefined, CTX).ok).toBe(true);
    // … not as a colleague and not on another site
    expect(canWrite(op, "inspection", "append", ROWS.checkTheirs, undefined, CTX)).toEqual({
      ok: false,
      reason: "inspection is appended by its author only",
    });
    expect(
      canWrite(
        op,
        "inspection",
        "append",
        { ...ROWS.checkMine, site_id: IDS.siteB },
        undefined,
        CTX,
      ).ok,
    ).toBe(false);
    // a technician, a manager and an admin append as themselves
    expect(
      canWrite(actor("technician"), "inspection", "append", ROWS.checkTheirs, undefined, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(
        actor("manager"),
        "inspection",
        "append",
        { ...ROWS.checkMine, by: IDS.manager },
        undefined,
        CTX,
      ).ok,
    ).toBe(true);
    expect(
      canWrite(
        actor("admin"),
        "inspection",
        "append",
        { ...ROWS.checkMine, by: IDS.admin },
        undefined,
        CTX,
      ).ok,
    ).toBe(true);
    // a viewer reads and appends nothing (§68.1)
    expect(
      canWrite(
        actor("viewer"),
        "inspection",
        "append",
        { ...ROWS.checkMine, by: IDS.viewer },
        undefined,
        CTX,
      ),
    ).toEqual({ ok: false, reason: "viewer may not append inspection" });
    // a check is never updated or deleted, by anyone
    for (const role of ROLES) {
      for (const action of ["update", "delete", "create"] as const) {
        expect(canWrite(actor(role), "inspection", action, ROWS.checkMine, {}, CTX).ok).toBe(false);
      }
    }
    // retract: managers and up only — the author included
    for (const role of ["operator", "technician", "viewer"] as const) {
      expect(
        canWrite(actor(role), "inspection", "retract", ROWS.checkMine, undefined, CTX).ok,
      ).toBe(false);
    }
    expect(
      canWrite(actor("operator"), "inspection", "retract", ROWS.checkMine, undefined, CTX),
    ).toEqual({ ok: false, reason: "operator may not retract checks" });
    expect(
      canWrite(actor("manager"), "inspection", "retract", ROWS.checkTheirs, undefined, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(actor("admin"), "inspection", "retract", ROWS.checkMine, undefined, CTX).ok,
    ).toBe(true);
    // …but not a check of another site
    expect(
      canWrite(actor("manager"), "inspection", "retract", ROWS.checkSiteB, undefined, CTX).ok,
    ).toBe(false);
  });

  it("an operator reads and appends a check of their site and does not read a technician's work order on the same machine", () => {
    const op = actor("operator");
    const mine = ROWS.checkMine;
    expect(canRead(op, "inspection", mine, CTX)).toBe(true);
    expect(canWrite(op, "inspection", "append", mine, undefined, CTX).ok).toBe(true);
    // The work order of the same machine that is neither theirs nor one they help on stays unread —
    // asserted beside the check: a check is no work order (contracts §170.3).
    expect(ROWS.woTheirs.asset_id).toBe(mine.asset_id);
    expect(canRead(op, "work_order", ROWS.woTheirs, CTX)).toBe(false);
    expect(canRead(op, "work_order", ROWS.woMine, CTX)).toBe(true);
    // the work order rules do not move: an operator still creates none and updates only their own
    expect(canWrite(op, "work_order", "create", ROWS.woTheirs, undefined, CTX).ok).toBe(false);
    expect(canWrite(op, "work_order", "update", ROWS.woTheirs, { status: "done" }, CTX).ok).toBe(
      false,
    );
    // …and no colleague's person row, no inventory, no schedule comes with a check
    expect(canRead(op, "person", ROWS.personTechnician, CTX)).toBe(false);
    expect(canRead(op, "pm_schedule", ROWS.pmA, CTX)).toBe(false);
  });

  it("an operator reads the procedures switched to Operator check — the site's and an org-wide one — and no other", () => {
    const op = actor("operator");
    expect(isOperatorCheck(ROWS.procCheckA)).toBe(true);
    expect(isOperatorCheck(ROWS.procA)).toBe(false);
    expect(isOperatorCheck({ operator_check: 1 })).toBe(true);
    expect(isOperatorCheck({ operator_check: 0 })).toBe(false);
    expect(isOperatorCheck({})).toBe(false);
    expect(canRead(op, "procedure", ROWS.procCheckA, CTX)).toBe(true);
    expect(canRead(op, "procedure", ROWS.procCheckOrg, CTX)).toBe(true);
    // another site's flagged procedure is not theirs …
    expect(canRead(op, "procedure", ROWS.procCheckSiteB, CTX)).toBe(false);
    // … unless they hold a role there
    expect(canRead(actor("operator", [IDS.siteB]), "procedure", ROWS.procCheckSiteB, CTX)).toBe(
      true,
    );
    // the unflagged ones stay hidden from them, org-wide included
    for (const row of [ROWS.procA, ROWS.procOrg, ROWS.procSiteB]) {
      expect(canRead(op, "procedure", row, CTX)).toBe(false);
    }
    // an org-wide flagged procedure is read wherever the operator holds a role, but not with no site
    expect(canRead(actor("operator", [IDS.siteB]), "procedure", ROWS.procCheckOrg, CTX)).toBe(true);
    expect(canRead(actor("operator", []), "procedure", ROWS.procCheckOrg, CTX)).toBe(false);
    // the roles that read procedures already read the flagged ones too, by the same scope
    for (const role of ["viewer", "technician", "manager", "admin"] as const) {
      expect(canRead(actor(role), "procedure", ROWS.procCheckA, CTX)).toBe(true);
      expect(canRead(actor(role), "procedure", ROWS.procCheckOrg, CTX)).toBe(true);
      expect(canRead(actor(role), "procedure", ROWS.procCheckSiteB, CTX)).toBe(false);
    }
    // the filter of an operator's group
    expect(readFilter(op, "procedure", "p")).toEqual({
      kind: "where",
      sql: "(p.site_id IS NULL OR p.site_id IN (?)) AND p.operator_check = 1",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("technician"), "procedure", "p")).toEqual({
      kind: "where",
      sql: "(p.site_id IS NULL OR p.site_id IN (?))",
      params: [IDS.siteA],
    });
  });

  it("only a manager of the site switches a procedure or names a machine's check; a technician cannot", () => {
    const tech = actor("technician");
    const manager = actor("manager");
    expect(
      canWrite(tech, "procedure", "update", ROWS.procA, { operator_check: true }, CTX),
    ).toEqual({ ok: false, reason: "technician may not update procedures" });
    expect(
      canWrite(actor("operator"), "procedure", "update", ROWS.procA, { operator_check: true }, CTX)
        .ok,
    ).toBe(false);
    expect(
      canWrite(manager, "procedure", "update", ROWS.procA, { operator_check: true }, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(manager, "procedure", "update", ROWS.procCheckOrg, { operator_check: false }, CTX)
        .ok,
    ).toBe(true);
    // the machine's check is the asset's rule, unchanged: managers and up (not a machine-note field)
    const patch = { check_procedure_id: IDS.procCheckA };
    expect(canWrite(tech, "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(actor("operator"), "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(actor("viewer"), "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(manager, "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(true);
    expect(
      canWrite(manager, "asset", "update", ROWS.assetA, { check_procedure_id: null }, CTX).ok,
    ).toBe(true);
    // a technician's pinned machine note still passes while the same patch with a check does not
    expect(
      canWrite(tech, "asset", "update", ROWS.assetA, { machine_note: "Wipe the eye" }, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(
        tech,
        "asset",
        "update",
        ROWS.assetA,
        { machine_note: "Wipe the eye", check_procedure_id: IDS.procCheckA },
        CTX,
      ).ok,
    ).toBe(false);
    // a manager whose role has «edit assets» switched off loses it
    const noAssets: Actor = { ...manager, site_switches: { [IDS.siteA]: ["edit_assets"] } };
    expect(canWrite(noAssets, "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
  });

  it("a washdown checklist is read by the operators like any flagged procedure; the matrix does not change (contracts §172.2)", () => {
    const op = actor("operator");
    // the list carries the switch, so §170.3's rule covers it — a site's in its site, none of site B's
    expect(isOperatorCheck(ROWS.procWashdownA)).toBe(true);
    expect((ROWS.procWashdownA as Row).check_kind).toBe("washdown");
    expect(canRead(op, "procedure", ROWS.procWashdownA, CTX)).toBe(true);
    expect(canRead(op, "procedure", ROWS.procWashdownSiteB, CTX)).toBe(false);
    expect(canRead(actor("operator", [IDS.siteB]), "procedure", ROWS.procWashdownSiteB, CTX)).toBe(
      true,
    );
    // the kind is no part of the rule: a list whose switch is off is hidden from operators
    const unflagged = { ...ROWS.procWashdownA, operator_check: false };
    expect(canRead(op, "procedure", unflagged, CTX)).toBe(false);
    // the roles that read procedures read lists by the same scope
    for (const role of ["viewer", "technician", "manager", "admin"] as const) {
      expect(canRead(actor(role), "procedure", ROWS.procWashdownA, CTX)).toBe(true);
      expect(canRead(actor(role), "procedure", ROWS.procWashdownSiteB, CTX)).toBe(false);
    }
    // an operator reads the site's runs and appends their own as a check; another site's run is not read
    expect(canRead(op, "inspection", ROWS.runMine, CTX)).toBe(true);
    expect(canWrite(op, "inspection", "append", ROWS.runMine, undefined, CTX).ok).toBe(true);
    expect(canRead(op, "inspection", { ...ROWS.runMine, site_id: IDS.siteB }, CTX)).toBe(false);
    expect(
      canWrite(op, "inspection", "append", { ...ROWS.runMine, by: IDS.technician }, undefined, CTX)
        .ok,
    ).toBe(false);
    // a manager retracts a run, an operator does not
    expect(
      canWrite(actor("manager"), "inspection", "retract", ROWS.runMine, undefined, CTX).ok,
    ).toBe(true);
    expect(canWrite(op, "inspection", "retract", ROWS.runMine, undefined, CTX).ok).toBe(false);
    // the filter of an operator's group is the one it was
    expect(readFilter(op, "procedure", "p")).toEqual({
      kind: "where",
      sql: "(p.site_id IS NULL OR p.site_id IN (?)) AND p.operator_check = 1",
      params: [IDS.siteA],
    });
  });

  it("only managers and up name a machine's washdown checklist or kind a procedure; a technician cannot (contracts §172.2)", () => {
    const tech = actor("technician");
    const manager = actor("manager");
    const patch = { washdown_procedure_id: IDS.procWashdownA };
    expect(canWrite(tech, "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(actor("operator"), "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(actor("viewer"), "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(false);
    expect(canWrite(manager, "asset", "update", ROWS.assetA, patch, CTX).ok).toBe(true);
    expect(
      canWrite(manager, "asset", "update", ROWS.assetA, { washdown_procedure_id: null }, CTX).ok,
    ).toBe(true);
    // not a machine-note field either: the note alone passes for a technician, the note with a list does not
    expect(
      canWrite(
        tech,
        "asset",
        "update",
        ROWS.assetA,
        { machine_note: "Wipe the eye", washdown_procedure_id: IDS.procWashdownA },
        CTX,
      ).ok,
    ).toBe(false);
    // the kind of a procedure is the procedure's rule: managers and up
    expect(
      canWrite(tech, "procedure", "update", ROWS.procA, { check_kind: "washdown" }, CTX).ok,
    ).toBe(false);
    expect(
      canWrite(
        actor("operator"),
        "procedure",
        "update",
        ROWS.procA,
        { check_kind: "washdown" },
        CTX,
      ).ok,
    ).toBe(false);
    expect(
      canWrite(manager, "procedure", "update", ROWS.procCheckA, { check_kind: "washdown" }, CTX).ok,
    ).toBe(true);
    expect(
      canWrite(manager, "procedure", "update", ROWS.procWashdownA, { check_kind: null }, CTX).ok,
    ).toBe(true);
  });

  it("property: a check is read by every role at its site and by nobody outside it", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES), (a, site) => {
        const row = { ...ROWS.checkMine, site_id: site };
        expect(canRead(a, "inspection", row, CTX)).toBe(holds(a, site) && a.site_ids.length > 0);
      }),
    );
  });

  it("property: operators and up append as themselves at their site; retract is a manager's; nothing is updated or deleted", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom(...ACTIONS),
        fc.constantFrom(...PEOPLE),
        (a, site, action, by) => {
          const row = { ...ROWS.checkMine, site_id: site, by };
          const role = roleAt(a, site);
          const siteRole = role === null || a.site_ids.length === 0 ? null : role;
          // Contracts §118.3: an actor with no site is no role at all.
          const expected =
            siteRole !== null &&
            ((action === "append" && siteRole !== "viewer" && by === a.person_id) ||
              (action === "retract" && roleAtLeast(siteRole, "manager")));
          expect(canWrite(a, "inspection", action, row, undefined, CTX).ok).toBe(expected);
        },
      ),
    );
  });

  it("property: an operator group reads a procedure only when it is switched on; every other role as before", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES, null), fc.boolean(), (a, site, flagged) => {
        const row = { ...ROWS.procA, site_id: site, operator_check: flagged };
        const roles = rolesOf(a);
        const expected =
          site === null
            ? roles.some((r) => r !== "operator") || (flagged && roles.length > 0)
            : readsLikeTechnicianAt(a, site) || (flagged && roleAt(a, site) === "operator");
        expect(canRead(a, "procedure", row, CTX)).toBe(expected && a.site_ids.length > 0);
      }),
    );
  });

  it("readFilter ≡ canRead in SQLite for inspection and procedure × operator (per-site roles, flagged or not)", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE procedure (id TEXT PRIMARY KEY, site_id TEXT, operator_check INTEGER)");
    db.exec("CREATE TABLE inspection (id TEXT PRIMARY KEY, site_id TEXT)");
    const arbSiteOrNone = fc.option(fc.constantFrom(...SITES), { nil: null });
    try {
      fc.assert(
        fc.property(
          arbActor,
          fc.array(fc.record({ site: arbSiteOrNone, flagged: fc.boolean() }), { maxLength: 10 }),
          (a, generated) => {
            db.exec("DELETE FROM procedure");
            db.exec("DELETE FROM inspection");
            const procs = generated.map((g, i) => ({
              id: `p${i}`,
              site_id: g.site,
              operator_check: g.flagged,
            }));
            for (const p of procs) {
              db.run("INSERT INTO procedure VALUES (?, ?, ?)", [
                p.id,
                p.site_id,
                p.operator_check ? 1 : 0,
              ]);
            }
            const checks = generated.map((g, i) => ({
              id: `c${i}`,
              site_id: g.site ?? SITE_C,
            }));
            for (const c of checks)
              db.run("INSERT INTO inspection VALUES (?, ?)", [c.id, c.site_id]);

            const select = (entity: "procedure" | "inspection", rows: Row[]): string[] => {
              const f = readFilter(a, entity, "t");
              if (f.kind === "none") return [];
              if (f.kind === "all") return rows.map((r) => String(r.id)).sort();
              if (f.kind !== "where") throw new Error(`unexpected filter ${f.kind}`);
              return db
                .all<{ id: string }>(
                  `SELECT t.id FROM ${entity} t WHERE ${f.sql} ORDER BY t.id`,
                  f.params,
                )
                .map((r) => r.id);
            };
            const allowed = (entity: "procedure" | "inspection", rows: Row[]) =>
              rows
                .filter((r) => canRead(a, entity, r, CTX))
                .map((r) => String(r.id))
                .sort();
            expect(select("procedure", procs)).toEqual(allowed("procedure", procs));
            expect(select("inspection", checks)).toEqual(allowed("inspection", checks));
          },
        ),
        { numRuns: 200 },
      );
    } finally {
      db.close();
    }
  });
});
