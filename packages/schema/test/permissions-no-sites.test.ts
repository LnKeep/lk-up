// Contracts §118.3 and §127.1, «an actor with no sites»: a person whose last membership was removed
// keeps the last highest role with no sites (`syncPersonActor`, `membershipActorHook`). The matrix
// used to let that role write whatever has no site to check — admin tables, org-wide rows, reference
// data — with no custom role's switch applying either (§118.3), and to read every org-wide row, the
// admin's every site, person and membership, and the files of all that (§127.1). The rules: an actor
// with no sites writes nothing, and reads their own person row and nothing else, whatever the role
// kept. The actors built on other paths — a contractor link, a survey link, a station — always carry
// the site they act in, and the system actor never reaches the matrix; the units at the end say so.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ROLE_SWITCHES, type RoleSwitch } from "../src/custom-roles.ts";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { SYSTEM_ACTOR_ID } from "../src/ids.ts";
import {
  type Actor,
  canOpenRestricted,
  canRead,
  canReadBlob,
  canWrite,
  type ReadFilter,
  type Row,
  readFilter,
  visibleEntityIds,
} from "../src/permissions.ts";
import { ENTITY_NAMES, TABLES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import {
  ACTIONS,
  arbAction,
  arbFixture,
  arbPatchOf,
  CTX,
  FIXTURES,
  IDS,
  ROWS,
  siteActor,
  T0,
} from "./helpers.ts";

const A = IDS.siteA;
const B = IDS.siteB;

/** The actor the registry keeps for a person whose last membership went: their role, no sites. */
function exMember(role: Role, person: string = IDS.manager, switches?: RoleSwitch[]): Actor {
  return {
    person_id: person,
    role,
    site_ids: [],
    site_roles: {},
    // Whatever switches the previous actor carried: the rule must not need them to refuse.
    ...(switches ? { site_switches: { [A]: switches, [B]: switches } } : {}),
  };
}

describe("an actor with a role and no sites writes nothing (contracts §118.3)", () => {
  it("every fixture row, every action, every role: refused — admin tables, org-wide rows and rows without a site included", () => {
    let probed = 0;
    for (const role of ROLES) {
      for (const [entity, key] of FIXTURES) {
        for (const action of ACTIONS) {
          const row = ROWS[key] as Row;
          const patch = action === "update" ? { updated_at: T0 + 1 } : undefined;
          const got = canWrite(exMember(role), entity, action, row, patch, CTX);
          expect(got.ok, `${role} ${action} ${entity} (${key})`).toBe(false);
          probed++;
        }
      }
    }
    expect(probed).toBe(ROLES.length * FIXTURES.length * ACTIONS.length);
  });

  it("property: any role, person, switches, fixture row, action and patch — refused", () => {
    const arbCase = arbFixture.chain(([entity, key]) =>
      arbPatchOf(ROWS[key] as Row).map((patch) => ({ entity, row: ROWS[key] as Row, patch })),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.constantFrom(IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer),
        fc.option(fc.subarray([...ROLE_SWITCHES]), { nil: undefined }),
        arbCase,
        arbAction,
        (role, person, switches, c, action) =>
          !canWrite(
            exMember(role, person, switches),
            c.entity,
            action,
            c.row,
            action === "update" ? c.patch : undefined,
            CTX,
          ).ok,
      ),
      { numRuns: 1000 },
    );
  });

  it("an ex-admin loses the admin tables too (people, memberships, sites, custom roles, the org)", () => {
    const ex = exMember("admin", IDS.admin);
    for (const [entity, key, action] of [
      ["membership", "membershipTechnician", "delete"],
      ["person", "personOperator", "update"],
      ["site", "siteA", "update"],
      ["custom_role", "customRoleNoParts", "delete"],
      ["org", "org", "update"],
    ] as const) {
      expect(canWrite(ex, entity, action, ROWS[key] as Row, { name: "x" }, CTX).ok, entity).toBe(
        false,
      );
    }
    // the same admin with a site is the admin of before
    const withSite: Actor = { person_id: IDS.admin, role: "admin", site_ids: [A] };
    expect(
      canWrite(withSite, "membership", "delete", ROWS.membershipTechnician as Row, undefined, CTX)
        .ok,
    ).toBe(true);
  });

  it("an ex-manager writes no org-wide part or vendor; with one site back, the same writes pass", () => {
    const orgPart = { ...ROWS.partA, site_id: null } as Row;
    const orgVendor = ROWS.vendorOrg as Row;
    const ex = exMember("manager", IDS.manager, ["edit_parts", "edit_vendors"]);
    expect(canWrite(ex, "part", "update", orgPart, { name: "x" }, CTX).ok).toBe(false);
    expect(canWrite(ex, "vendor", "update", orgVendor, { name: "x" }, CTX).ok).toBe(false);
    const back = siteActor(IDS.manager, { [A]: "manager" });
    expect(canWrite(back, "part", "update", orgPart, { name: "x" }, CTX).ok).toBe(true);
    expect(canWrite(back, "vendor", "update", orgVendor, { name: "x" }, CTX).ok).toBe(true);
  });

  it("the reason says the person has no site and holds « may not » (an old phone words it as a permission)", () => {
    const orgPart = { ...ROWS.partA, site_id: null } as Row;
    expect(canWrite(exMember("manager"), "part", "update", orgPart, { name: "x" }, CTX)).toEqual({
      ok: false,
      reason: "a person without a site may not update part (no membership left)",
    });
  });
});

describe("an actor with a role and no sites reads their own person row and nothing else (contracts §127.1)", () => {
  const ME = IDS.manager;
  /** The person row of the actor themselves, whatever fixture person it is copied from. */
  const mine: Row = { ...ROWS.personOperator, id: ME };

  it("R1: every fixture row, every role, with or without switches: unreadable — their own person row alone excepted", () => {
    let probed = 0;
    for (const role of ROLES) {
      for (const switches of [undefined, [...ROLE_SWITCHES]]) {
        const ex = exMember(role, ME, switches);
        for (const [entity, key] of FIXTURES) {
          const row = ROWS[key] as Row;
          expect(canRead(ex, entity, row, CTX), `${role} ${entity} (${key})`).toBe(false);
          probed++;
        }
        // their own person row, whatever the role they kept (an ex-admin included) …
        expect(canRead(ex, "person", mine, CTX), role).toBe(true);
        // … and nobody else's, however close: a colleague's, a contractor's, a row of another kind
        // that merely carries their id
        expect(canRead(ex, "person", ROWS.personTechnician as Row, CTX), role).toBe(false);
        expect(canRead(ex, "person", ROWS.personOther as Row, CTX), role).toBe(false);
        expect(
          canRead(ex, "notification", { ...ROWS.notifOperator, id: ME, person_id: ME }),
          role,
        ).toBe(false);
        expect(
          canRead(ex, "membership", { ...ROWS.membershipTechnician, person_id: ME }, CTX),
          role,
        ).toBe(false);
        expect(canRead(ex, "saved_view", { ...ROWS.viewOperator, person_id: ME }, CTX), role).toBe(
          false,
        );
        // the files and the documents of everything above
        const links = [ROWS.attachmentOnMine, ROWS.attachmentOnReqMine] as Row[];
        const revisions = [ROWS.revisionOnRestricted] as Row[];
        expect(canReadBlob(ex, links, revisions, CTX), role).toBe(false);
        const grants = [{ document_id: IDS.docRestricted, person_id: ME, revoked_at: null }];
        expect(canOpenRestricted(ex, ROWS.docRestricted as Row, grants), role).toBe(false);
        expect(canOpenRestricted(ex, ROWS.docRestricted as Row, []), role).toBe(false);
      }
    }
    expect(probed).toBe(ROLES.length * 2 * FIXTURES.length);
  });

  it("R1: the same person with one site back reads what their role reads there (the rule asks about no site only)", () => {
    const admin = siteActor(ME, { [A]: "admin" });
    expect(canRead(admin, "category", ROWS.categoryAsset as Row)).toBe(true);
    expect(canRead(admin, "site", ROWS.siteA as Row)).toBe(true);
    expect(canRead(admin, "person", ROWS.personTechnician as Row, CTX)).toBe(true);
    expect(canOpenRestricted(admin, ROWS.docRestricted as Row, [])).toBe(true);
    const technician = siteActor(ME, { [A]: "technician" });
    expect(canRead(technician, "asset", ROWS.assetA as Row)).toBe(true);
    expect(canRead(technician, "procedure", ROWS.procOrg as Row)).toBe(true);
    expect(canRead(technician, "asset", ROWS.assetB as Row)).toBe(false);
    // operator isolation is untouched: an operator reads their own work only, and no org-wide
    // procedure or part
    const operator = siteActor(IDS.operator, { [A]: "operator" });
    expect(canRead(operator, "work_order", ROWS.woMine as Row)).toBe(true);
    expect(canRead(operator, "work_order", ROWS.woTheirs as Row)).toBe(false);
    expect(canRead(operator, "procedure", ROWS.procOrg as Row)).toBe(false);
    expect(readFilter(operator, "inventory_movement")).toEqual({ kind: "none" });
  });

  it("R2 property: any role, person, switches, entity and row — canRead and visibleEntityIds read the own person row and nothing else", () => {
    const arbCase = arbFixture.chain(([entity, key]) =>
      fc.boolean().map((asThem) => ({
        entity,
        // a row of any entity may carry the actor's own id: only a person row is theirs
        row: (asThem ? { ...(ROWS[key] as Row), id: ME } : (ROWS[key] as Row)) as Row,
      })),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.option(fc.subarray([...ROLE_SWITCHES]), { nil: undefined }),
        arbCase,
        (role, switches, c) => {
          const ex = exMember(role, ME, switches);
          const want = c.entity === "person" && c.row.id === ME;
          return (
            canRead(ex, c.entity, c.row, CTX) === want &&
            (visibleEntityIds(ex, c.entity, [c.row], CTX).length === 1) === want
          );
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("R2 property: the person row is theirs by id alone — any other id, in any person's shape, is not", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
        fc.constantFrom<Row>(
          ROWS.personOperator as Row,
          ROWS.personTechnician as Row,
          { ...ROWS.personOther, kind: "contractor", contractor_site_id: A } as Row,
          { ...ROWS.personOther, kind: null } as Row,
        ),
        (role, id, shape) => {
          const ex = exMember(role, ME);
          const row = { ...shape, id };
          return canRead(ex, "person", row, CTX) === (id === ME);
        },
      ),
      { numRuns: 500 },
    );
  });

  /** The SQL fragment's own-row shape, with the alias spelled or not. */
  const ownRowFilter = (alias: string, person: string): ReadFilter => ({
    kind: "where",
    sql: `${alias ? `${alias}.` : ""}id = ?`,
    params: [person],
  });

  it("R3: readFilter is none for every entity but person, and the own-row fragment for person, with or without an alias", () => {
    for (const role of ROLES) {
      for (const alias of ["", "t"]) {
        const ex = exMember(role, ME, [...ROLE_SWITCHES]);
        for (const entity of ENTITY_NAMES) {
          const got = readFilter(ex, entity, alias);
          if (entity === "person") expect(got, `${role} ${alias}`).toEqual(ownRowFilter(alias, ME));
          else expect(got, `${role} ${entity} ${alias}`).toEqual({ kind: "none" });
        }
      }
    }
    // a table that never syncs is none either way
    expect(Object.values(TABLES).some((t) => !t.syncable)).toBe(true);
  });

  it("R3 property: the person SQL selects exactly the rows canRead allows, on random ids with the actor's among them", () => {
    const db = createBetterSqlite3Driver(":memory:");
    db.exec("CREATE TABLE person (id TEXT PRIMARY KEY, kind TEXT, contractor_site_id TEXT)");
    const arbId = fc.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    try {
      fc.assert(
        fc.property(
          fc.constantFrom(...ROLES),
          arbId,
          fc.uniqueArray(arbId, { maxLength: 8 }),
          fc.boolean(),
          fc.constantFrom("", "p"),
          (role, me, others, includeMe, alias) => {
            db.exec("DELETE FROM person");
            const ids = includeMe
              ? [...others.filter((i) => i !== me), me]
              : others.filter((i) => i !== me);
            ids.forEach((id, i) => {
              // some of them contractors of a site the actor once held: still not theirs
              if (i % 3 === 0) db.run("INSERT INTO person VALUES (?, 'contractor', ?)", [id, A]);
              else db.run("INSERT INTO person VALUES (?, NULL, NULL)", [id]);
            });
            const ex = exMember(role, me);
            const f = readFilter(ex, "person", alias || "p");
            if (f.kind !== "where") return false;
            const got = db
              .all<{ id: string }>(
                `SELECT ${alias || "p"}.id FROM person ${alias || "p"} WHERE ${f.sql} ORDER BY id`,
                f.params,
              )
              .map((r) => r.id);
            const expected = ids.filter((id) => canRead(ex, "person", { id }, CTX)).sort();
            return (
              JSON.stringify(got) === JSON.stringify(expected) && got.length === (includeMe ? 1 : 0)
            );
          },
        ),
        { numRuns: 300 },
      );
    } finally {
      db.close();
    }
  });
});

describe("the actors built on other paths carry their site and are not touched (contracts §118.8)", () => {
  it("a contractor link — operator at its site, confined to its work order — still writes that work order", () => {
    const contractor: Actor = {
      person_id: IDS.otherPerson,
      role: "operator",
      site_ids: [A],
      site_roles: { [A]: "operator" },
      confined_to: ROWS.woTheirs.id,
    };
    expect(
      canWrite(contractor, "work_order", "update", ROWS.woTheirs as Row, { status: "done" }, CTX),
    ).toEqual({ ok: true });
    expect(
      canWrite(contractor, "work_order", "update", ROWS.woMine as Row, { status: "done" }, CTX).ok,
    ).toBe(false);
  });

  it("a survey link — operator at the request's site — still answers its own request", () => {
    const link: Actor = {
      person_id: "01SURVEYLINK00000000000000",
      role: "operator",
      site_ids: [A],
      site_roles: { [A]: "operator" },
      survey_of: IDS.reqAccepted,
    };
    const row = { ...ROWS.feedbackOnAccepted, by: link.person_id, via: "email" } as Row;
    expect(canWrite(link, "request_feedback", "append", row, undefined, CTX)).toEqual({ ok: true });
  });

  it("a station — the person at its one site with their role there — still writes at that site", () => {
    const station: Actor = {
      person_id: IDS.technician,
      role: "technician",
      site_ids: [A],
      site_roles: { [A]: "technician" },
    };
    expect(
      canWrite(station, "work_order", "update", ROWS.woMine as Row, { title: "x" }, CTX),
    ).toEqual({ ok: true });
  });

  it("R4: reads — a contractor link reads its work order, a survey link nothing, a station its site's asset, as before (contracts §127.1)", () => {
    const contractor: Actor = {
      person_id: IDS.otherPerson,
      role: "operator",
      site_ids: [A],
      site_roles: { [A]: "operator" },
      confined_to: ROWS.woTheirs.id,
    };
    expect(canRead(contractor, "work_order", ROWS.woTheirs as Row, CTX)).toBe(true);
    expect(canRead(contractor, "work_order", ROWS.woMine as Row, CTX)).toBe(false);
    expect(readFilter(contractor, "work_order", "w")).toEqual({
      kind: "where",
      sql: "w.site_id IN (?) AND w.id = ?",
      params: [A, ROWS.woTheirs.id],
    });
    expect(readFilter(contractor, "category")).toEqual({ kind: "none" });

    const link: Actor = {
      person_id: "01SURVEYLINK00000000000000",
      role: "operator",
      site_ids: [A],
      site_roles: { [A]: "operator" },
      survey_of: IDS.reqAccepted,
    };
    for (const [entity, key] of FIXTURES) {
      expect(canRead(link, entity, ROWS[key] as Row, CTX), `${entity} ${key}`).toBe(false);
      expect(readFilter(link, entity), entity).toEqual({ kind: "none" });
    }

    const station: Actor = {
      person_id: IDS.technician,
      role: "technician",
      site_ids: [A],
      site_roles: { [A]: "technician" },
    };
    expect(canRead(station, "asset", ROWS.assetA as Row, CTX)).toBe(true);
    expect(canRead(station, "category", ROWS.categoryAsset as Row, CTX)).toBe(true);
    expect(readFilter(station, "asset")).toEqual({
      kind: "where",
      sql: "site_id IN (?)",
      params: [A],
    });
  });

  it("R4: reads — the system actor, which never reaches the matrix, reads as the admin of its sites if it ever did", () => {
    const system: Actor = { person_id: SYSTEM_ACTOR_ID, role: "admin", site_ids: [A, B] };
    expect(canRead(system, "site", ROWS.siteA as Row, CTX)).toBe(true);
    expect(canRead(system, "category", ROWS.categoryAsset as Row, CTX)).toBe(true);
    expect(readFilter(system, "site")).toEqual({ kind: "all" });
    expect(canOpenRestricted(system, ROWS.docRestricted as Row, [])).toBe(true);
  });
});
