// Contracts §107.2: the requester's «did it help?» answer in the matrix. A `request_feedback` row
// is read by its author and the managers and admins of its site; appended in the app by the
// request's reporter as themselves, or by a survey actor (`survey_of`, an anonymous requester
// through the emailed link) for its own request only; never retracted. `source_work_order_id` on a
// request is a triage field. Property tests (CLAUDE.md: the matrix has fast-check tests) judge
// against oracles built on `roleAt(actor, row.site_id)` with per-site roles and viewers (§68),
// never `actor.role`; the SQL of `readFilter` selects exactly what `canRead` allows.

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
  type WriteAction,
} from "../src/permissions.ts";
import { type EntityName, SYNCED_ENTITIES } from "../src/registry.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { actor, CTX, IDS, ROWS, siteActor } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const LINK_ID = "01SURVEYLINK00000000000000";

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

/** The survey actor of a link (contracts §107.4): an operator at the request's site. */
function surveyActor(requestId: string, site: string = IDS.siteA): Actor {
  return {
    person_id: LINK_ID,
    role: "operator",
    site_ids: [site],
    site_roles: { [site]: "operator" },
    survey_of: requestId,
  };
}

const at = (a: Actor, site: unknown, minimum: Role) => roleAtLeast(roleAt(a, site), minimum);

describe("the requester's answer in the matrix (contracts §107.2)", () => {
  const fb = ROWS.feedbackOnAccepted;

  it("fixtures: the reporter answers and reads it; the site's manager reads it; a technician neither; nobody retracts", () => {
    const op = actor("operator");
    expect(canWrite(op, "request_feedback", "append", fb, undefined, CTX)).toEqual({ ok: true });
    expect(canRead(op, "request_feedback", fb, CTX)).toBe(true);
    // the manager of the site reads it but does not answer for the requester
    const mgr = actor("manager");
    expect(canRead(mgr, "request_feedback", fb, CTX)).toBe(true);
    expect(
      canWrite(mgr, "request_feedback", "append", { ...fb, by: IDS.manager }, undefined, CTX),
    ).toEqual({ ok: false, reason: "only the request's reporter answers «Did it help?»" });
    // a technician of the site (the work order's assignee, say) never reads an answer
    expect(canRead(actor("technician"), "request_feedback", fb, CTX)).toBe(false);
    expect(canRead(actor("viewer"), "request_feedback", fb, CTX)).toBe(false);
    // a manager of another site does not either
    expect(canRead(actor("manager", [IDS.siteB]), "request_feedback", fb, CTX)).toBe(false);
    // an answer under someone else's name, or sent "by email" from the app
    expect(
      canWrite(op, "request_feedback", "append", { ...fb, by: IDS.technician }, undefined, CTX),
    ).toEqual({ ok: false, reason: "request_feedback is appended by its author only" });
    expect(
      canWrite(op, "request_feedback", "append", { ...fb, via: "email" }, undefined, CTX),
    ).toEqual({ ok: false, reason: "operator answers in the app" });
    // nobody retracts an answer, admins neither
    expect(canWrite(actor("admin"), "request_feedback", "retract", fb, fb, CTX).ok).toBe(false);
    expect(canWrite(op, "request_feedback", "retract", fb, fb, CTX).ok).toBe(false);
    // never guessed without the request
    expect(canWrite(op, "request_feedback", "append", fb).ok).toBe(false);
  });

  it("fixtures: a survey link answers its own request by email and does nothing else", () => {
    const link = surveyActor(IDS.reqAccepted);
    const row = { ...fb, by: LINK_ID, via: "email" };
    expect(canWrite(link, "request_feedback", "append", row, undefined, CTX)).toEqual({ ok: true });
    expect(
      canWrite(link, "request_feedback", "append", { ...row, request_id: IDS.reqMine }),
    ).toEqual({ ok: false, reason: "a survey link writes only its own answer" });
    expect(canWrite(link, "request_feedback", "append", { ...row, via: "app" })).toEqual({
      ok: false,
      reason: "a survey link answers by email, as itself",
    });
    expect(canWrite(link, "request_feedback", "append", { ...row, by: IDS.operator })).toEqual({
      ok: false,
      reason: "a survey link answers by email, as itself",
    });
    expect(canWrite(link, "request", "create", ROWS.reqAnon).ok).toBe(false);
    expect(canWrite(link, "comment", "append", ROWS.commentOnReqMine, undefined, CTX).ok).toBe(
      false,
    );
    expect(canRead(link, "request_feedback", row, CTX)).toBe(false);
    expect(canRead(link, "request", ROWS.reqAccepted, CTX)).toBe(false);
  });

  it("read by the author and the managers and admins at its site; appended by the reporter as themselves in the app; never retracted", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...SITES),
        fc.constantFrom(...PEOPLE),
        fc.constantFrom(...PEOPLE),
        fc.constantFrom("app", "email"),
        fc.constantFrom<WriteAction>("append", "retract", "create", "update", "delete"),
        (a, site, reporter, by, via, action) => {
          const request: Row = { ...ROWS.reqAccepted, site_id: site, reporter_id: reporter };
          const row = { ...fb, site_id: site, by, via };
          const ctx: ReadContext = {
            ...CTX,
            parent: (e, id) => (e === "request" && id === request.id ? request : undefined),
          };
          const role = roleAt(a, site);
          // An author reads their answer only while they keep a role at its site (§107.2).
          const reads = (by === a.person_id && role !== null) || at(a, site, "manager");
          const writes =
            action === "append" &&
            role !== null &&
            role !== "viewer" &&
            by === a.person_id &&
            via === "app" &&
            reporter === a.person_id;
          const d = canWrite(
            a,
            "request_feedback",
            action,
            row,
            action === "retract" ? row : undefined,
            ctx,
          );
          return (
            canRead(a, "request_feedback", row, ctx) === reads &&
            d.ok === writes &&
            (d.ok || d.reason.length > 0)
          );
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("a survey actor writes exactly its own request's answer and reads nothing at all", () => {
    const entities = SYNCED_ENTITIES as readonly EntityName[];
    fc.assert(
      fc.property(
        fc.constantFrom(IDS.reqAccepted, IDS.reqMine),
        fc.constantFrom(...entities),
        fc.constantFrom<WriteAction>("append", "retract", "create", "update", "delete"),
        fc.constantFrom(...SITES),
        (requestId, entity, action, site) => {
          const link = surveyActor(IDS.reqAccepted);
          const row: Row = {
            ...fb,
            id: "01ANYROW000000000000000000",
            request_id: requestId,
            site_id: site,
            by: LINK_ID,
            via: "email",
          };
          const expected =
            entity === "request_feedback" &&
            action === "append" &&
            requestId === IDS.reqAccepted &&
            site === IDS.siteA;
          const d = canWrite(link, entity, action, row, action === "update" ? {} : undefined, CTX);
          const f = readFilter(link, entity);
          return (
            d.ok === expected && !canRead(link, entity, row, CTX) && f.kind === "none" // reads nothing
          );
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("without survey_of nothing changes: the same actor decides the same on every fixture row", () => {
    fc.assert(
      fc.property(
        arbActor,
        fc.constantFrom(...(Object.keys(ROWS) as Array<keyof typeof ROWS>)),
        (a, key) => {
          const row = ROWS[key] as Row;
          const entities = SYNCED_ENTITIES as readonly EntityName[];
          return entities.every((e) => {
            const plain = canRead(a, e, row, CTX);
            const withUndefined = canRead({ ...a, survey_of: undefined }, e, row, CTX);
            return plain === withUndefined;
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a follow-up's work order is a triage field: a reporter's create may not name it", () => {
    const followUp = { ...ROWS.reqMine, source_work_order_id: IDS.woMine };
    expect(canWrite(actor("operator"), "request", "create", followUp)).toEqual({
      ok: false,
      reason: "operator may not set source_work_order_id on a request",
    });
    expect(canWrite(actor("technician"), "request", "create", followUp).ok).toBe(false);
    expect(canWrite(actor("manager"), "request", "create", followUp).ok).toBe(true);
    // nor may the reporter set it later while the request is new
    expect(
      canWrite(actor("operator"), "request", "update", ROWS.reqMine, {
        source_work_order_id: IDS.woMine,
      }).ok,
    ).toBe(false);
  });
});

describe("readFilter of request_feedback ≡ canRead (contracts §107.2, §68.2)", () => {
  const arbSite = fc.constantFrom(...SITES, "01SITEDNOBODY0000000000000");
  const arbRow = fc.record({ site_id: arbSite, by: arbPerson });

  for (const alias of ["t", ""]) {
    it(`the SQL selects exactly what canRead allows (alias ${alias === "" ? "none" : alias})`, () => {
      const db = createBetterSqlite3Driver(":memory:");
      db.exec('CREATE TABLE request_feedback (id TEXT PRIMARY KEY, site_id TEXT, "by" TEXT)');
      try {
        fc.assert(
          fc.property(arbActor, fc.array(arbRow, { maxLength: 10 }), (a, rows) => {
            db.exec("DELETE FROM request_feedback");
            const all = rows.map((r, i) => ({ id: `f${i}`, ...r }));
            for (const r of all) {
              db.run("INSERT INTO request_feedback VALUES (?, ?, ?)", [r.id, r.site_id, r.by]);
            }
            const expected = all
              .filter((r) => canRead(a, "request_feedback", r, CTX))
              .map((r) => r.id)
              .sort();
            const f = readFilter(a, "request_feedback", alias);
            if (f.kind === "none") return expected.length === 0;
            if (f.kind === "all") return expected.length === all.length;
            if (f.kind !== "where") return false;
            const from = alias ? `request_feedback ${alias}` : "request_feedback";
            const idCol = alias ? `${alias}.id` : "id";
            const got = db
              .all<{ id: string }>(
                `SELECT ${idCol} AS id FROM ${from} WHERE ${f.sql} ORDER BY ${idCol}`,
                f.params,
              )
              .map((r) => r.id);
            return JSON.stringify(got) === JSON.stringify(expected);
          }),
          { numRuns: 400 },
        );
      } finally {
        db.close();
      }
    });
  }
});
