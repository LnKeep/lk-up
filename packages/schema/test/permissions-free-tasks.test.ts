// Contracts §168: free tasks and Take it in the matrix. Taking a work order is the existing right to
// change its assignee, written as `{ assignee_id: <self> }`: the matrix does not look at who holds it
// (the authority's `already_taken` does, in `packages/sync`). Taking a request is the one new row: a
// technician of the site may accept a plain `new` request into a work order that is assigned to them
// and names the request as its source, and write nothing else on it. Property tests judge against an
// oracle built on `roleAt` with per-site roles.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Actor, canWrite, type Row, roleAt } from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import { REQUEST_TAKE_FIELDS } from "../src/zod/requests.ts";
import { actor, IDS, ROWS, siteActor } from "./helpers.ts";

const SELF = IDS.technician;
const NEW_WO = IDS.woMine;

/** A request waiting to be taken, and the work order a Take of it makes (assigned, sourced). */
const REQUEST: Row = { ...ROWS.reqMine };
const MADE: Row = {
  ...ROWS.woMine,
  id: NEW_WO,
  assignee_id: SELF,
  source_request_id: REQUEST.id,
};
const resolve = (made: Row | undefined) => ({
  parent: (_entity: string, id: string) => (made && id === made.id ? made : undefined),
});
const TAKE = {
  status: "accepted",
  work_order_id: NEW_WO,
  triaged_by: SELF,
  triaged_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
};

const FREE_WO: Row = { ...ROWS.woMine, assignee_id: null, status: "open" };

describe("Take it on a work order (contracts §168.2)", () => {
  const take = (who: Actor, row: Row = FREE_WO) =>
    canWrite(who, "work_order", "update", row, { assignee_id: who.person_id });

  it("a technician of the site, a manager and an administrator may; the write is the assignee alone", () => {
    for (const role of ["technician", "manager", "admin"] as const) {
      expect(take(actor(role)).ok, role).toBe(true);
    }
  });

  it("a team's work order takes the same: the team is a hint, not a lock", () => {
    const team = { ...FREE_WO, team_id: IDS.otherPerson };
    expect(take(actor("technician"), team).ok).toBe(true);
  });

  it("an operator and a viewer cannot, nor a technician of another site", () => {
    expect(take(actor("operator")).ok).toBe(false);
    expect(take(actor("viewer")).ok).toBe(false);
    const elsewhere = actor("technician", [IDS.siteB]);
    expect(take(elsewhere).ok).toBe(false);
  });

  it("the role at the work order's site decides: technician on A and viewer on B", () => {
    const person = siteActor(SELF, { [IDS.siteA]: "technician", [IDS.siteB]: "viewer" });
    expect(take(person, FREE_WO).ok).toBe(true);
    expect(take(person, { ...FREE_WO, site_id: IDS.siteB }).ok).toBe(false);
  });

  it("the matrix does not judge who holds it now: that is the authority's already_taken", () => {
    const held = { ...FREE_WO, assignee_id: IDS.manager };
    expect(take(actor("technician"), held).ok).toBe(true);
  });
});

describe("Take it on a request (contracts §168.3)", () => {
  const take = (who: Actor, patch: Row = TAKE, row: Row = REQUEST, made: Row | null = MADE) =>
    canWrite(who, "request", "update", row, patch, resolve(made ?? undefined));

  it("a technician of the site accepts a new plain request into a work order of their own", () => {
    expect(take(actor("technician"))).toEqual({ ok: true });
  });

  it("only that exact write: no other field, no other status, nobody else's name", () => {
    const tech = actor("technician");
    expect(take(tech, { ...TAKE, priority: "high" }).ok).toBe(false);
    expect(take(tech, { ...TAKE, title: "Mine now" }).ok).toBe(false);
    expect(take(tech, { ...TAKE, status: "rejected", reject_reason: "no" }).ok).toBe(false);
    expect(take(tech, { ...TAKE, status: "merged", merged_into_id: IDS.reqTheirs }).ok).toBe(false);
    expect(take(tech, { ...TAKE, triaged_by: IDS.manager }).ok).toBe(false);
    const { triaged_by: _by, ...noStamp } = TAKE;
    expect(take(tech, noStamp).ok).toBe(false);
    const { status: _status, ...noStatus } = TAKE;
    expect(take(tech, noStatus).ok).toBe(false);
    const { work_order_id: _wo, ...noWo } = TAKE;
    expect(take(tech, noWo).ok).toBe(false);
    for (const key of Object.keys(TAKE)) expect(REQUEST_TAKE_FIELDS).toContain(key);
  });

  it("the work order must be the person's own and name this request", () => {
    const tech = actor("technician");
    expect(take(tech, TAKE, REQUEST, { ...MADE, assignee_id: IDS.manager }).ok).toBe(false);
    expect(take(tech, TAKE, REQUEST, { ...MADE, assignee_id: null }).ok).toBe(false);
    expect(take(tech, TAKE, REQUEST, { ...MADE, source_request_id: IDS.reqTheirs }).ok).toBe(false);
    expect(take(tech, TAKE, REQUEST, { ...MADE, source_request_id: null }).ok).toBe(false);
    // a work order the context cannot resolve is a refusal, not a pass
    expect(take(tech, TAKE, REQUEST, null).ok).toBe(false);
    expect(canWrite(tech, "request", "update", REQUEST, TAKE).ok).toBe(false);
  });

  it("only while the request is new, and only a plain request: a remark has its own answers", () => {
    const tech = actor("technician");
    expect(take(tech, TAKE, { ...REQUEST, status: "accepted" }).ok).toBe(false);
    expect(take(tech, TAKE, { ...REQUEST, status: "rejected" }).ok).toBe(false);
    // a remark is judged by §165.3, which let a technician accept it with a work order anyway
    expect(take(tech, TAKE, { ...ROWS.remarkTheirs }).ok).toBe(true);
  });

  it("an operator and a viewer cannot; another site's technician cannot; a manager still may", () => {
    expect(take(actor("operator")).ok).toBe(false);
    expect(take(actor("viewer")).ok).toBe(false);
    expect(take(actor("technician", [IDS.siteB])).ok).toBe(false);
    expect(take(actor("manager")).ok).toBe(true);
    expect(take(actor("admin")).ok).toBe(true);
    // the reporter of a request, as an operator, is no closer to it
    expect(take(actor("operator"), TAKE, { ...REQUEST, reporter_id: IDS.operator }).ok).toBe(false);
  });

  it("Reject, Merge and Reopen are still the manager's", () => {
    const tech = actor("technician");
    expect(
      canWrite(tech, "request", "update", REQUEST, { status: "rejected", reject_reason: "x" }).ok,
    ).toBe(false);
    expect(
      canWrite(tech, "request", "update", { ...REQUEST, status: "rejected" }, { status: "new" }).ok,
    ).toBe(false);
  });

  it("a custom role without «triage requests» loses the Take like the manager's Accept", () => {
    const tech: Actor = {
      ...siteActor(SELF, { [IDS.siteA]: "technician" }),
      site_switches: { [IDS.siteA]: ["triage_requests"] },
    };
    expect(take(tech).ok).toBe(false);
  });

  it("property: per-site roles — a technician takes exactly the shape, a manager or admin anything, below nothing", () => {
    const arbRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });
    const arbActor = fc
      .record({ a: arbRole, b: arbRole })
      .map(({ a, b }): Actor => {
        const roles: Record<string, Role> = {};
        if (a) roles[IDS.siteA] = a;
        if (b) roles[IDS.siteB] = b;
        return siteActor(SELF, roles);
      })
      .filter((who) => who.site_ids.length > 0);
    const arbPatch = fc.constantFrom<Row>(
      TAKE,
      { ...TAKE, priority: "low" },
      { ...TAKE, status: "rejected", reject_reason: "no" },
      { ...TAKE, triaged_by: IDS.manager },
      { status: "accepted" },
    );
    const arbMade = fc.constantFrom<Row | undefined>(
      MADE,
      { ...MADE, assignee_id: IDS.manager },
      { ...MADE, source_request_id: IDS.reqTheirs },
      undefined,
    );
    const arbSite = fc.constantFrom(IDS.siteA, IDS.siteB);
    fc.assert(
      fc.property(arbActor, arbPatch, arbMade, arbSite, (who, patch, made, site) => {
        const row = { ...REQUEST, site_id: site };
        const decision = canWrite(who, "request", "update", row, patch, resolve(made ?? undefined));
        const role = roleAt(who, site);
        const exact =
          patch === TAKE &&
          made !== undefined &&
          made.assignee_id === SELF &&
          made.source_request_id === REQUEST.id;
        if (role === "manager" || role === "admin") return decision.ok;
        if (role === "technician") return decision.ok === exact;
        return !decision.ok;
      }),
      { numRuns: 400 },
    );
  });
});
