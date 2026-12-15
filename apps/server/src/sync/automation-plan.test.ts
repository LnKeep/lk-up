// Contracts §119.5–119.6, §119.12, §119.17: the planner — every guard and write of each action, the
// `_base` of a fill, a category one action sets and the next reads, who a notice reaches, the ids
// derived from the run, and what an automation may never write (a status, a delete, an approval,
// money, stock, a role): the planner cannot produce such an op, and `assertAllowed` stops one that
// somebody else might.

import { AUTOMATION_PEOPLE_MAX, type AutomationAction, PRIORITIES } from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { subjectOf } from "./automation-match.ts";
import {
  ALLOWED_WRITES,
  actionOpId,
  assertAllowed,
  assignableAt,
  createdWorkOrderId,
  noticeIds,
  type PlannedWrite,
  type PlanRun,
  planAction,
  recipientsOf,
  writeProblem,
} from "./automation-plan.ts";
import {
  ADA,
  ASSET,
  CAT,
  CAT_ASSET,
  editable,
  GONE,
  MIA,
  NOBODY,
  OPE,
  planRun,
  REQ,
  reqState,
  SITE,
  SITE2,
  STOP,
  stamp,
  stopState,
  TEAM,
  TOM,
  TPL,
  WO,
  world,
  woState,
  ZED,
} from "./automation-testkit.ts";

const NOW = 1_700_000_000_000;

/** The plan as a write list (throws when it is not a write). */
function writesOf(plan: ReturnType<typeof planAction>): PlannedWrite[] {
  if (plan.outcome !== "write") throw new Error(`not a write: ${JSON.stringify(plan)}`);
  return plan.writes;
}

const reasonOf = (plan: ReturnType<typeof planAction>): string | null =>
  plan.outcome === "skip" ? plan.reason : null;

describe("derived ids (119.12)", () => {
  const run = planRun();
  it("are a function of the run id, its created_at, the action and the op's index", () => {
    expect(actionOpId(run, 0, 0)).toBe(actionOpId(planRun(), 0, 0));
    const ids = new Set([
      actionOpId(run, 0, 0),
      actionOpId(run, 0, 1),
      actionOpId(run, 1, 0),
      actionOpId(planRun({ id: "01K00000000000000000000R02" }), 0, 0),
      actionOpId(planRun({ created_at: NOW + 1 }), 0, 0),
      createdWorkOrderId(run, 0),
      noticeIds(run, 0, TOM).notification,
      noticeIds(run, 0, TOM).op,
      noticeIds(run, 0, MIA).notification,
      noticeIds(run, 1, TOM).notification,
    ]);
    expect(ids.size).toBe(10);
    for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});

describe("assign (119.5)", () => {
  const action = (to: object = { person_id: TOM }): AutomationAction =>
    ({ type: "assign", to }) as AutomationAction;
  const plan = (fields: Record<string, unknown>, a = action(), extra = []) => {
    const w = world([woState(fields), ...extra]);
    return planAction(w, planRun({ created_at: NOW }), a, 0);
  };

  it("writes the assignee, the time, the base of the value it saw and the rule", () => {
    const [write] = writesOf(plan({}));
    expect(write).toEqual({
      op_id: actionOpId(planRun({ created_at: NOW }), 0, 0),
      entity: "work_order",
      entity_id: WO,
      kind: "update",
      payload: {
        assignee_id: TOM,
        updated_at: NOW,
        _base: { assignee_id: null },
        _rule: { id: "01K00000000000000000000RL1" },
      },
    });
  });

  it("the base is the op id of the value it saw: an assignee cleared by a person has a clock", () => {
    const w = world([
      woState({ assignee_id: null }, { assignee_id: stamp("OP-CLEARED", NOW - 1000) }),
    ]);
    const [write] = writesOf(planAction(w, planRun(), action(), 0));
    expect(write?.payload._base).toEqual({ assignee_id: "OP-CLEARED" });
  });

  it("skips a work order that is not open, started or on hold", () => {
    for (const status of ["done", "closed"])
      expect(reasonOf(plan({ status }))).toBe("record_closed");
    for (const status of ["open", "in_progress", "on_hold"]) {
      expect(plan({ status }).outcome).toBe("write");
    }
  });

  it("skips when an assignee is set; a team alone is no assignee", () => {
    expect(reasonOf(plan({ assignee_id: MIA }))).toBe("already_set");
    expect(plan({ team_id: TEAM }).outcome).toBe("write");
  });

  it("category_responsible assigns the category's live responsible person, else nobody", () => {
    const [write] = writesOf(plan({ category_id: CAT }, action({ category_responsible: true })));
    expect(write?.payload.assignee_id).toBe(TOM);
    expect(reasonOf(plan({}, action({ category_responsible: true })))).toBe("no_responsible");
    expect(reasonOf(plan({ category_id: CAT_ASSET }, action({ category_responsible: true })))).toBe(
      "no_responsible",
    );
    const gone = [
      editable("category", "01K00000000000000000000C09", {
        applies_to: "work_order",
        responsible_id: GONE,
      }),
    ];
    expect(
      reasonOf(
        plan(
          { category_id: "01K00000000000000000000C09" },
          action({ category_responsible: true }),
          gone as never,
        ),
      ),
    ).toBe("no_responsible");
    const deleted = [
      editable("category", "01K00000000000000000000C08", {
        applies_to: "work_order",
        responsible_id: TOM,
        deleted_at: 3,
      }),
    ];
    expect(
      reasonOf(
        plan(
          { category_id: "01K00000000000000000000C08" },
          action({ category_responsible: true }),
          deleted as never,
        ),
      ),
    ).toBe("no_responsible");
  });

  it("only a technician, manager or admin at the work order's site can be assigned", () => {
    expect(plan({}, action({ person_id: MIA })).outcome).toBe("write");
    expect(plan({}, action({ person_id: ADA })).outcome).toBe("write");
    for (const person of [OPE, ZED, GONE, NOBODY, "01K0000000000000000000ZZZZ"]) {
      expect(reasonOf(plan({}, action({ person_id: person }))), person).toBe("not_at_site");
    }
    // ZED is a technician, but at the other site
    expect(plan({ site_id: SITE2 }, action({ person_id: ZED })).outcome).toBe("write");
    const w = world([woState()]);
    expect(assignableAt(w, TOM, SITE)).toBe(true);
    expect(assignableAt(w, TOM, null)).toBe(false);
    expect(assignableAt(w, TOM, SITE2)).toBe(false);
  });

  it("skips a helper of the work order (the authority refuses helper_is_assignee)", () => {
    expect(reasonOf(plan({ helper_ids: [TOM, MIA] }))).toBe("already_helper");
    expect(plan({ helper_ids: [MIA] }).outcome).toBe("write");
  });

  it("checks in the order of the section: closed, set, no responsible, not at site, helper", () => {
    expect(reasonOf(plan({ status: "done", assignee_id: MIA }))).toBe("record_closed");
    expect(reasonOf(plan({ assignee_id: MIA }, action({ category_responsible: true })))).toBe(
      "already_set",
    );
    expect(reasonOf(plan({}, action({ category_responsible: true })))).toBe("no_responsible");
    expect(reasonOf(plan({ helper_ids: [OPE] }, action({ person_id: OPE })))).toBe("not_at_site");
  });
});

describe("set_team (119.5)", () => {
  const action: AutomationAction = { type: "set_team", team_id: TEAM };
  const plan = (fields: Record<string, unknown> = {}, extra: never[] = []) =>
    planAction(world([woState(fields), ...extra]), planRun({ created_at: NOW }), action, 0);

  it("writes the team with its base; skips closed work and a team already set", () => {
    const [write] = writesOf(plan());
    expect(write?.payload).toEqual({
      team_id: TEAM,
      updated_at: NOW,
      _base: { team_id: null },
      _rule: { id: "01K00000000000000000000RL1" },
    });
    expect(reasonOf(plan({ status: "done" }))).toBe("record_closed");
    expect(reasonOf(plan({ team_id: "01K00000000000000000000T02" }))).toBe("already_set");
  });

  it("skips a team that is not live or not in the site's scope; an organization-wide team is", () => {
    const planWith = (team: Record<string, unknown>, fields = {}) => {
      const w = world([woState(fields)]);
      w.put(editable("team", TEAM, team));
      return planAction(w, planRun(), action, 0);
    };
    expect(planWith({ site_id: null, member_ids: [] }).outcome).toBe("write");
    expect(reasonOf(planWith({ site_id: SITE2, member_ids: [] }))).toBe("team_out_of_scope");
    expect(reasonOf(planWith({ site_id: SITE, member_ids: [], deleted_at: 9 }))).toBe(
      "team_out_of_scope",
    );
    expect(
      reasonOf(
        planAction(
          world([woState()]),
          planRun(),
          { type: "set_team", team_id: "01K0000000000000000000ZZZZ" },
          0,
        ),
      ),
    ).toBe("team_out_of_scope");
  });
});

describe("raise_priority (119.5)", () => {
  const raise = (priority: (typeof PRIORITIES)[number]): AutomationAction => ({
    type: "raise_priority",
    priority,
  });

  it("raises a work order or a request, with no base (a raise is not a fill)", () => {
    const wo = writesOf(
      planAction(
        world([woState({ priority: "low" })]),
        planRun({ created_at: NOW }),
        raise("high"),
        0,
      ),
    );
    expect(wo[0]?.payload).toEqual({
      priority: "high",
      updated_at: NOW,
      _rule: { id: "01K00000000000000000000RL1" },
    });
    const req = writesOf(
      planAction(
        world([reqState({ priority: "low" })]),
        planRun({ entity: "request", entity_id: REQ, created_at: NOW }),
        raise("critical"),
        0,
      ),
    );
    expect(req[0]).toMatchObject({ entity: "request", entity_id: REQ, kind: "update" });
    expect("_base" in (req[0]?.payload ?? {})).toBe(false);
  });

  it("skips what is already as high, closed work orders and requests no longer new", () => {
    const plan = (
      state: ReturnType<typeof woState>,
      run: Partial<PlanRun>,
      p: (typeof PRIORITIES)[number],
    ) => planAction(world([state]), planRun(run), raise(p), 0);
    expect(reasonOf(plan(woState({ priority: "high" }), {}, "high"))).toBe("already_higher");
    expect(reasonOf(plan(woState({ priority: "critical" }), {}, "high"))).toBe("already_higher");
    expect(plan(woState({ priority: "medium" }), {}, "high").outcome).toBe("write");
    expect(reasonOf(plan(woState({ status: "done", priority: "low" }), {}, "high"))).toBe(
      "record_closed",
    );
    for (const status of ["accepted", "merged", "rejected"]) {
      expect(
        reasonOf(
          planAction(
            world([reqState({ status, priority: "low" })]),
            planRun({ entity: "request", entity_id: REQ }),
            raise("high"),
            0,
          ),
        ),
        status,
      ).toBe("record_closed");
    }
  });

  it("never lowers: over every pair of priorities the planned priority is above the current one", () => {
    for (const from of PRIORITIES) {
      for (const to of PRIORITIES) {
        const p = planAction(world([woState({ priority: from })]), planRun(), raise(to), 0);
        if (p.outcome === "write") {
          expect(PRIORITIES.indexOf(to)).toBeGreaterThan(PRIORITIES.indexOf(from));
        } else {
          expect(PRIORITIES.indexOf(to)).toBeLessThanOrEqual(PRIORITIES.indexOf(from));
        }
      }
    }
  });
});

describe("set_category (119.5)", () => {
  const action: AutomationAction = { type: "set_category", category_id: CAT };

  it("fills an empty category of a new request or an open work order, with its base", () => {
    const req = writesOf(
      planAction(
        world([reqState()]),
        planRun({ entity: "request", entity_id: REQ, created_at: NOW }),
        action,
        0,
      ),
    );
    expect(req[0]?.payload).toEqual({
      category_id: CAT,
      updated_at: NOW,
      _base: { category_id: null },
      _rule: { id: "01K00000000000000000000RL1" },
    });
    const wo = planAction(world([woState()]), planRun(), action, 0);
    expect(wo.outcome).toBe("write");
  });

  it("skips: closed, not new, already set, not a live work-order category", () => {
    const plan = (
      state: ReturnType<typeof woState>,
      entity: "work_order" | "request",
      a = action,
      extra: never[] = [],
    ) =>
      planAction(world([state, ...extra]), planRun({ entity, entity_id: state.entity_id }), a, 0);
    expect(reasonOf(plan(woState({ status: "closed" }), "work_order"))).toBe("record_closed");
    expect(reasonOf(plan(reqState({ status: "accepted" }), "request"))).toBe("record_closed");
    expect(reasonOf(plan(reqState({ category_id: CAT }), "request"))).toBe("already_set");
    expect(
      reasonOf(plan(reqState(), "request", { type: "set_category", category_id: CAT_ASSET })),
    ).toBe("category_unknown");
    expect(
      reasonOf(
        plan(reqState(), "request", {
          type: "set_category",
          category_id: "01K0000000000000000000ZZZZ",
        }),
      ),
    ).toBe("category_unknown");
    const deleted = editable("category", "01K00000000000000000000C07", {
      applies_to: "work_order",
      deleted_at: 4,
    });
    expect(
      reasonOf(
        plan(reqState(), "request", { type: "set_category", category_id: deleted.entity_id }, [
          deleted,
        ] as never),
      ),
    ).toBe("category_unknown");
  });
});

describe("set_due (119.5)", () => {
  const action: AutomationAction = { type: "set_due", minutes: 90 };

  it("sets the due date from the run's time, with its base", () => {
    const [write] = writesOf(
      planAction(world([woState()]), planRun({ created_at: NOW }), action, 0),
    );
    expect(write?.payload).toEqual({
      due_at: NOW + 90 * 60_000,
      updated_at: NOW,
      _base: { due_at: null },
      _rule: { id: "01K00000000000000000000RL1" },
    });
  });

  it("skips a closed work order and one that has a due date", () => {
    expect(reasonOf(planAction(world([woState({ status: "done" })]), planRun(), action, 0))).toBe(
      "record_closed",
    );
    expect(reasonOf(planAction(world([woState({ due_at: 5 })]), planRun(), action, 0))).toBe(
      "already_set",
    );
  });
});

describe("create_work_order (119.5)", () => {
  const tpl = (fields: Record<string, unknown> = {}) =>
    editable("work_order_template", TPL, { site_id: SITE, name: "Inspect press", ...fields });
  const action = (assign_to: { person_id: string } | null = null): AutomationAction => ({
    type: "create_work_order",
    template_id: TPL,
    assign_to,
  });
  const fromDone = (template: ReturnType<typeof tpl>, a = action(), extra: never[] = []) =>
    planAction(
      world([woState({ status: "done", asset_id: ASSET }), template, ...extra]),
      planRun({ created_at: NOW, line: "work_order_done" }),
      a,
      2,
    );
  const fromStop = (
    template: ReturnType<typeof tpl>,
    stop = stopState(),
    a = action(),
    extra: never[] = [],
  ) =>
    planAction(
      world([stop, template, ...extra]),
      planRun({
        entity: "downtime_event",
        entity_id: STOP,
        created_at: NOW,
        line: "downtime_started",
      }),
      a,
      0,
    );

  it("makes an open work order as the generator does, from the template, linked to the done one", () => {
    const plan = fromDone(
      tpl({
        title: "Check {x}",
        description: "Look",
        type: "inspection",
        priority: "high",
        estimate_min: 45,
        require_scan: "start",
        category_id: CAT,
      }),
    );
    const [create] = writesOf(plan);
    const run = planRun({ created_at: NOW });
    expect(create).toMatchObject({
      op_id: actionOpId(run, 2, 0),
      entity: "work_order",
      entity_id: createdWorkOrderId(run, 2),
      kind: "create",
    });
    expect(create?.payload).toEqual({
      type: "inspection",
      status: "open",
      site_id: SITE,
      title: "Check {x}",
      description: "Look",
      priority: "high",
      category_id: CAT,
      estimate_min: 45,
      require_scan: "start",
      asset_id: ASSET,
      template_id: TPL,
      source_work_order_id: WO,
      created_at: NOW,
      updated_at: NOW,
      _rule: { id: "01K00000000000000000000RL1" },
    });
    expect(plan).toMatchObject({
      created: { entity: "work_order", id: createdWorkOrderId(run, 2) },
      people: [],
      reason: null,
    });
  });

  it("defaults: the title is the template's name, corrective, medium; custom values and a 'none' scan are not copied", () => {
    const [create] = writesOf(fromDone(tpl({ require_scan: "none", custom_values: { k: 1 } })));
    expect(create?.payload).toMatchObject({
      title: "Inspect press",
      type: "corrective",
      priority: "medium",
    });
    expect("require_scan" in (create?.payload ?? {})).toBe(false);
    expect("custom_values" in (create?.payload ?? {})).toBe(false);
  });

  it("the template's asset wins when it is live, else the record's", () => {
    const other = editable("asset", "01K00000000000000000000A02", {
      site_id: SITE,
      name: "Press 2",
    });
    const own = writesOf(fromDone(tpl({ asset_id: other.entity_id }), action(), [other] as never));
    expect(own[0]?.payload.asset_id).toBe(other.entity_id);
    const gone = editable("asset", "01K00000000000000000000A03", { site_id: SITE, deleted_at: 1 });
    const fallback = writesOf(
      fromDone(tpl({ asset_id: gone.entity_id }), action(), [gone] as never),
    );
    expect(fallback[0]?.payload.asset_id).toBe(ASSET);
  });

  it("copies the procedure's checklist, the team in scope, and drops a team that is not", () => {
    const procedure = editable("procedure", "01K00000000000000000000R09", {
      title: "Lube",
      active: true,
      checklist: { version: 2, items: [{ id: "i1", label: "Grease", kind: "pass_fail" }] },
    });
    const [create] = writesOf(
      fromDone(tpl({ procedure_id: procedure.entity_id, team_id: TEAM }), action(), [
        procedure,
      ] as never),
    );
    expect(create?.payload.procedure_id).toBe(procedure.entity_id);
    expect(create?.payload.checklist_snapshot).toMatchObject({
      procedure_id: procedure.entity_id,
      procedure_title: "Lube",
      version: 2,
    });
    expect(create?.payload.team_id).toBe(TEAM);
    const away = editable("team", "01K00000000000000000000T09", { site_id: SITE2, member_ids: [] });
    const [no] = writesOf(fromDone(tpl({ team_id: away.entity_id }), action(), [away] as never));
    expect("team_id" in (no?.payload ?? {})).toBe(false);
    const inactive = editable("procedure", "01K00000000000000000000R08", {
      title: "Old",
      active: false,
      checklist: { version: 1, items: [{ id: "i", label: "x", kind: "pass_fail" }] },
    });
    const [none] = writesOf(
      fromDone(tpl({ procedure_id: inactive.entity_id }), action(), [inactive] as never),
    );
    expect("procedure_id" in (none?.payload ?? {})).toBe(false);
  });

  it("assigns the named person when they can take the work, else makes it unassigned and says so", () => {
    const ok = fromDone(tpl(), action({ person_id: TOM }));
    expect(writesOf(ok)[0]?.payload.assignee_id).toBe(TOM);
    expect(ok).toMatchObject({ people: [TOM], reason: null });
    const no = fromDone(tpl(), action({ person_id: OPE }));
    expect("assignee_id" in (writesOf(no)[0]?.payload ?? {})).toBe(false);
    expect(no).toMatchObject({ people: [], reason: "not_at_site" });
  });

  it("skips a template that is not live or not in the record site's scope; an organization-wide one is", () => {
    expect(reasonOf(fromDone(tpl({ site_id: SITE2 })))).toBe("template_out_of_scope");
    expect(reasonOf(fromDone(tpl({ deleted_at: 3 })))).toBe("template_out_of_scope");
    expect(fromDone(tpl({ site_id: null })).outcome).toBe("write");
    expect(
      reasonOf(
        planAction(
          world([woState({ status: "done" })]),
          planRun(),
          { type: "create_work_order", template_id: "01K0000000000000000000ZZZZ", assign_to: null },
          0,
        ),
      ),
    ).toBe("template_out_of_scope");
  });

  it("from a stop it also links the stop in the same push; a stop that has work is skipped", () => {
    const plan = fromStop(tpl());
    const writes = writesOf(plan);
    const run = planRun({ created_at: NOW });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({
      entity: "work_order",
      kind: "create",
      op_id: actionOpId(run, 0, 0),
    });
    expect(writes[0]?.payload.asset_id).toBe(ASSET);
    expect("source_work_order_id" in (writes[0]?.payload ?? {})).toBe(false);
    expect(writes[1]).toEqual({
      op_id: actionOpId(run, 0, 1),
      entity: "downtime_event",
      entity_id: STOP,
      kind: "update",
      payload: {
        work_order_id: createdWorkOrderId(run, 0),
        updated_at: NOW,
        _base: { work_order_id: null },
        _rule: { id: "01K00000000000000000000RL1" },
      },
    });
    expect(reasonOf(fromStop(tpl(), stopState({ request_id: REQ })))).toBe("stop_has_work");
    expect(reasonOf(fromStop(tpl(), stopState({ work_order_id: WO })))).toBe("stop_has_work");
  });
});

describe("notify (119.6)", () => {
  const to = (...r: object[]): AutomationAction =>
    ({ type: "notify", to: r, note: null }) as AutomationAction;

  it("reaches each kind of recipient, once, sorted", () => {
    const w = world([woState({ assignee_id: TOM, helper_ids: [MIA], category_id: CAT })]);
    const plan = (a: AutomationAction, over: Partial<PlanRun> = {}) =>
      planAction(w, planRun(over), a, 0);
    const people = (a: AutomationAction) => {
      const p = plan(a);
      return p.outcome === "notify" ? p.people : [];
    };
    expect(people(to({ person_id: TOM }))).toEqual([TOM]);
    expect(people(to({ team_id: TEAM }))).toEqual([TOM, MIA].sort());
    expect(people(to({ role: "site_managers" }))).toEqual([ADA, MIA].sort());
    expect(people(to({ assignee: true }))).toEqual([TOM, MIA].sort());
    expect(people(to({ category_responsible: true }))).toEqual([TOM]);
    expect(people(to({ person_id: TOM }, { team_id: TEAM }, { assignee: true }))).toEqual(
      [TOM, MIA].sort(),
    );
  });

  it("leaves out deleted people, people who cannot read the record and those this run assigned", () => {
    const w = world([woState({ assignee_id: TOM })]);
    const plan = (recipients: object[], assigned: string[] = [], state = w) =>
      planAction(state, planRun({ assigned: new Set(assigned) }), to(...recipients), 0);
    expect(plan([{ person_id: GONE }, { person_id: MIA }])).toMatchObject({ people: [MIA] });
    expect(plan([{ person_id: NOBODY }, { person_id: MIA }])).toMatchObject({ people: [MIA] });
    // the person the run assigned has wo_assigned already
    expect(plan([{ assignee: true }, { person_id: MIA }], [TOM])).toMatchObject({ people: [MIA] });
    expect(reasonOf(plan([{ person_id: TOM }], [TOM]))).toBe("no_recipients");
    // another site's technician does not read this site's work order
    expect(reasonOf(plan([{ person_id: ZED }]))).toBe("no_recipients");
    // an operator reads only their own request
    const reqWorld = world([reqState({ reporter_id: TOM })]);
    const forReq = (recipients: object[], state = reqWorld) =>
      planAction(
        state,
        planRun({ entity: "request", entity_id: REQ, line: "request_created" }),
        to(...recipients),
        0,
      );
    expect(reasonOf(forReq([{ person_id: OPE }]))).toBe("no_recipients");
    expect(forReq([{ person_id: TOM }, { person_id: OPE }])).toMatchObject({ people: [TOM] });
    const own = world([reqState({ reporter_id: OPE })]);
    expect(forReq([{ person_id: OPE }], own)).toMatchObject({ people: [OPE] });
  });

  it("a team's deleted members and a deleted team reach nobody", () => {
    const w = world([
      woState(),
      editable("team", "01K00000000000000000000T05", {
        site_id: SITE,
        member_ids: [TOM],
        deleted_at: 2,
      }),
    ]);
    expect(
      reasonOf(planAction(w, planRun(), to({ team_id: "01K00000000000000000000T05" }), 0)),
    ).toBe("no_recipients");
    expect(
      reasonOf(planAction(w, planRun(), to({ team_id: "01K0000000000000000000ZZZZ" }), 0)),
    ).toBe("no_recipients");
  });

  it("cuts at 50 and says so", () => {
    const crowd = Array.from({ length: 60 }, (_, i) => {
      const id = `01K000000000000000000X${String(i).padStart(4, "0")}`;
      return [
        editable("person", id, { name: `T${i}` }),
        editable("membership", `01K000000000000000000Y${String(i).padStart(4, "0")}`, {
          person_id: id,
          site_id: SITE,
          role: "technician",
        }),
      ];
    }).flat();
    const w = world([woState(), ...crowd]);
    const plan = planAction(
      w,
      planRun(),
      to(...crowd.filter((s) => s.entity === "person").map((s) => ({ person_id: s.entity_id }))),
      0,
    );
    if (plan.outcome !== "notify") throw new Error("not a notify");
    expect(plan.people).toHaveLength(AUTOMATION_PEOPLE_MAX);
    expect(plan.cut).toBe(true);
    expect(plan.people).toEqual([...plan.people].sort());
    const small = planAction(w, planRun(), to({ person_id: TOM }), 0);
    expect(small).toMatchObject({ cut: false });
  });

  it("recipientsOf is what the plan used", () => {
    const w = world([woState({ assignee_id: TOM })]);
    const subject = subjectOf(w.state, "work_order", WO);
    if (!subject) throw new Error("no subject");
    expect(recipientsOf(w, { assigned: new Set() }, subject, [{ assignee: true }])).toEqual({
      people: [TOM],
      cut: false,
    });
  });

  it("drafts one automation_notice per person with derived ids and the params of 119.6", () => {
    const w = world([woState({ assignee_id: null, asset_id: ASSET, title: "Grease the press" })]);
    const run = planRun({ created_at: NOW, line: "work_order_unassigned", minutes: 15 });
    const plan = planAction(
      w,
      run,
      {
        type: "notify",
        to: [{ person_id: MIA }, { person_id: ADA }],
        note: "Please look at {number} on {asset} ({site}), waiting {minutes} min — {rule}",
      },
      1,
    );
    if (plan.outcome !== "notify") throw new Error("not a notify");
    expect(plan.drafts).toHaveLength(2);
    const mia = plan.drafts.find((d) => d.person_id === MIA);
    expect(mia).toEqual({
      id: noticeIds(run, 1, MIA).notification,
      op_id: noticeIds(run, 1, MIA).op,
      person_id: MIA,
      kind: "automation_notice",
      entity: "work_order",
      entity_id: WO,
      params: {
        rule: "Route",
        line: "work_order_unassigned",
        number: "WO-7",
        title: "Grease the press",
        asset: "A-1 Press 1",
        minutes: 15,
        to: null,
        note: "Please look at WO-7 on A-1 Press 1 (Main), waiting 15 min — Route",
      },
    });
    expect(new Set(plan.drafts.map((d) => d.id)).size).toBe(2);
    expect(new Set(plan.drafts.map((d) => d.op_id)).size).toBe(2);
  });

  it("a blank note is no note; a status change says the work order's status now; a note stays text", () => {
    const w = world([woState({ status: "on_hold", title: "<b>x</b> [link](http://e)" })]);
    const draft = (note: string | null, line: PlanRun["line"] = "work_order_status_changed") => {
      const p = planAction(
        w,
        planRun({ line }),
        { type: "notify", to: [{ person_id: MIA }], note },
        0,
      );
      if (p.outcome !== "notify") throw new Error("not a notify");
      return p.drafts[0]?.params;
    };
    expect(draft(null)?.note).toBeNull();
    expect(draft("   ")?.note).toBeNull();
    expect(draft(null)?.to).toBe("on_hold");
    expect(draft(null, "work_order_created")?.to).toBeNull();
    expect(draft("{title}")?.note).toBe("<b>x</b> [link](http://e)");
  });

  it("a stop opens its asset, a part and a purchase order themselves; numbers and titles are the record's", () => {
    const part = editable("part", "01K00000000000000000000X01", {
      code: "P-9",
      name: "Belt",
      site_id: null,
    });
    const po = editable("purchase_order", "01K00000000000000000000O01", {
      site_id: SITE,
      number: "PO-4",
      status: "submitted",
    });
    const w = world([stopState(), part, po]);
    const draftOf = (
      entity: string,
      id: string,
      line: PlanRun["line"],
      site: string | null = SITE,
    ) => {
      const p = planAction(
        w,
        planRun({ entity, entity_id: id, line, site_id: site }),
        { type: "notify", to: [{ person_id: MIA }], note: null },
        0,
      );
      if (p.outcome !== "notify") throw new Error(`not a notify: ${JSON.stringify(p)}`);
      return p.drafts[0];
    };
    expect(draftOf("downtime_event", STOP, "downtime_started")).toMatchObject({
      entity: "asset",
      entity_id: ASSET,
      params: { number: null, title: "", asset: "A-1 Press 1" },
    });
    expect(draftOf("part", part.entity_id, "part_below_min")).toMatchObject({
      entity: "part",
      entity_id: part.entity_id,
      params: { number: "P-9", title: "Belt", asset: null },
    });
    expect(draftOf("purchase_order", po.entity_id, "purchase_order_submitted")).toMatchObject({
      entity: "purchase_order",
      params: { number: "PO-4", title: "" },
    });
  });

  it("a category one action set is the one the next notify reads (the record is re-read after each action)", () => {
    const w = world([reqState({ reporter_id: TOM })]);
    const run = planRun({
      entity: "request",
      entity_id: REQ,
      line: "request_created",
      created_at: NOW,
    });
    const tell: AutomationAction = {
      type: "notify",
      to: [{ category_responsible: true }],
      note: null,
    };
    // before: no category, nobody to tell
    expect(reasonOf(planAction(w, run, tell, 1))).toBe("no_recipients");
    // the first action's write lands (what the authority would apply), the second action re-reads
    const [write] = writesOf(planAction(w, run, { type: "set_category", category_id: CAT }, 0));
    w.patch("request", REQ, { category_id: write?.payload.category_id });
    const after = planAction(w, run, tell, 1);
    expect(after).toMatchObject({ outcome: "notify", people: [TOM] });
  });
});

describe("post_webhook (119.5)", () => {
  const action: AutomationAction = {
    type: "post_webhook",
    webhook_id: "01K00000000000000000000H01",
  };
  it("asks for a webhook that exists and covers the record's site", () => {
    const w = world([woState()]);
    expect(reasonOf(planAction(w, planRun(), action, 0))).toBe("webhook_unknown");
    const known = {
      ...w,
      webhook: (id: string) => (id === action.webhook_id ? { site_id: null } : undefined),
    };
    expect(planAction(known, planRun(), action, 0)).toEqual({
      outcome: "webhook",
      webhook_id: action.webhook_id,
    });
    const here = { ...w, webhook: () => ({ site_id: SITE }) };
    expect(planAction(here, planRun(), action, 0).outcome).toBe("webhook");
    const elsewhere = { ...w, webhook: () => ({ site_id: SITE2 }) };
    expect(reasonOf(planAction(elsewhere, planRun(), action, 0))).toBe("webhook_out_of_site");
  });
});

describe("the record is gone, the action unknown", () => {
  it("skips with record_gone for a deleted or missing record and writes nothing for a type it does not know", () => {
    const action: AutomationAction = { type: "raise_priority", priority: "high" };
    expect(reasonOf(planAction(world([woState({ deleted_at: 4 })]), planRun(), action, 0))).toBe(
      "record_gone",
    );
    expect(reasonOf(planAction(world(), planRun(), action, 0))).toBe("record_gone");
    expect(
      reasonOf(
        planAction(
          world([woState()]),
          planRun(),
          { type: "set_status", status: "done" } as never,
          0,
        ),
      ),
    ).toBe("unknown_action");
  });
});

describe("what an automation may never write (119.5, 119.17)", () => {
  const forbidden: Array<[string, Parameters<typeof writeProblem>[0]]> = [
    [
      "a status change of a work order",
      { entity: "work_order", kind: "update", payload: { status: "done" } },
    ],
    [
      "a status change of a request",
      { entity: "request", kind: "update", payload: { status: "accepted" } },
    ],
    [
      "a status transition",
      { entity: "wo_status_transition", kind: "append", payload: { to_status: "done" } },
    ],
    [
      "a work order made already done",
      { entity: "work_order", kind: "create", payload: { status: "done" } },
    ],
    [
      "closing a work order",
      { entity: "work_order", kind: "update", payload: { closed_at: 1, closed_by: TOM } },
    ],
    [
      "a delete of a work order",
      { entity: "work_order", kind: "delete", payload: { deleted_at: 1 } },
    ],
    [
      "a soft delete through an update",
      { entity: "work_order", kind: "update", payload: { deleted_at: 1 } },
    ],
    ["a delete of a request", { entity: "request", kind: "delete", payload: {} }],
    [
      "an approval of a work order",
      { entity: "approval", kind: "append", payload: { decision: "approved" } },
    ],
    ["the approval of a purchase order", { entity: "po_approval", kind: "append", payload: {} }],
    [
      "a purchase order's approval by status",
      { entity: "purchase_order", kind: "update", payload: { status: "approved" } },
    ],
    ["a labor cost", { entity: "labor_entry", kind: "append", payload: { minutes: 5 } }],
    ["an additional cost", { entity: "additional_cost", kind: "append", payload: { amount: 5 } }],
    ["a part's price", { entity: "part", kind: "update", payload: { unit_cost: 1 } }],
    [
      "an invoice amount",
      { entity: "purchase_order", kind: "update", payload: { invoice_amount: 9 } },
    ],
    ["a stock movement", { entity: "inventory_movement", kind: "append", payload: { delta: -1 } }],
    ["a role", { entity: "membership", kind: "create", payload: { role: "admin" } }],
    ["a person's rate", { entity: "person", kind: "update", payload: { hourly_rate: 1 } }],
    ["a comment", { entity: "comment", kind: "append", payload: { body: "x" } }],
    ["a notification", { entity: "notification", kind: "create", payload: {} }],
    [
      "a work order's cost-bearing or closing fields",
      { entity: "work_order", kind: "update", payload: { cause: "x" } },
    ],
    ["a stop's end", { entity: "downtime_event", kind: "update", payload: { ended_at: 5 } }],
    [
      "another record of the stop",
      { entity: "asset", kind: "update", payload: { status: "down" } },
    ],
    ["a retract", { entity: "work_order", kind: "retract", payload: {} }],
  ];

  it.each(forbidden)("the allow-list refuses %s", (_name, write) => {
    expect(writeProblem(write)).not.toBeNull();
    expect(() => assertAllowed(write)).toThrow(/automation write refused/);
  });

  it("accepts exactly the writes of 119.5", () => {
    const meta = { _rule: { id: "x" }, _base: { a: null } };
    for (const [entity, fields] of [
      ["work_order", ["assignee_id", "team_id", "priority", "category_id", "due_at", "updated_at"]],
      ["request", ["priority", "category_id", "updated_at"]],
      ["downtime_event", ["work_order_id", "updated_at"]],
    ] as const) {
      for (const f of fields) {
        expect(
          writeProblem({ entity, kind: "update", payload: { [f]: 1, ...meta } }),
          `${entity}.${f}`,
        ).toBeNull();
      }
    }
    expect(
      writeProblem({
        entity: "work_order",
        kind: "create",
        payload: { status: "open", title: "t", ...meta },
      }),
    ).toBeNull();
    expect(Object.keys(ALLOWED_WRITES).sort()).toEqual(["downtime_event", "request", "work_order"]);
  });

  it("the planner cannot produce such an op: forged actions of every forbidden class plan nothing", () => {
    const w = world([woState(), reqState(), stopState()]);
    for (const type of [
      "set_status",
      "close",
      "cancel",
      "delete",
      "approve",
      "reject_approval",
      "set_cost",
      "add_labor",
      "adjust_stock",
      "consume_part",
      "set_role",
      "grant_admin",
      "post_comment",
    ]) {
      for (const run of [
        planRun(),
        planRun({ entity: "request", entity_id: REQ }),
        planRun({ entity: "downtime_event", entity_id: STOP }),
      ]) {
        const plan = planAction(w, run, { type, status: "done", role: "admin" } as never, 0);
        expect(plan, type).toEqual({ outcome: "skip", reason: "unknown_action" });
      }
    }
  });

  const SAMPLE: AutomationAction[] = [
    { type: "assign", to: { person_id: TOM } },
    { type: "assign", to: { category_responsible: true } },
    { type: "set_team", team_id: TEAM },
    { type: "raise_priority", priority: "high" },
    { type: "raise_priority", priority: "critical" },
    { type: "set_category", category_id: CAT },
    { type: "set_due", minutes: 60 },
    { type: "create_work_order", template_id: TPL, assign_to: { person_id: TOM } },
    { type: "create_work_order", template_id: TPL, assign_to: null },
    { type: "notify", to: [{ role: "site_managers" }, { assignee: true }], note: "{title}" },
    { type: "post_webhook", webhook_id: "01K00000000000000000000H01" },
  ];

  it("property: over random records, runs and actions every planned write is on the allow-list, carries the rule, creates only open work orders and never mutates the state", () => {
    const woStatus = fc.constantFrom("open", "in_progress", "on_hold", "done", "closed");
    fc.assert(
      fc.property(
        fc.record({
          status: woStatus,
          priority: fc.constantFrom(...PRIORITIES),
          assignee: fc.constantFrom(null, TOM, MIA, OPE),
          category: fc.constantFrom(null, CAT, CAT_ASSET),
          due: fc.constantFrom(null, 5),
          team: fc.constantFrom(null, TEAM),
          helpers: fc.constantFrom([], [TOM], [OPE]),
        }),
        fc.constantFrom<"work_order" | "request" | "downtime_event">(
          "work_order",
          "request",
          "downtime_event",
        ),
        fc.integer({ min: 0, max: SAMPLE.length - 1 }),
        fc.integer({ min: 0, max: 4 }),
        (wo, entity, which, i) => {
          const w = world([
            woState({
              status: wo.status,
              priority: wo.priority,
              assignee_id: wo.assignee,
              category_id: wo.category,
              due_at: wo.due,
              team_id: wo.team,
              helper_ids: wo.helpers,
              asset_id: ASSET,
            }),
            reqState({
              status: wo.status === "open" ? "new" : "accepted",
              priority: wo.priority,
              category_id: wo.category,
            }),
            stopState(),
            editable("work_order_template", TPL, { site_id: SITE, name: "T" }),
          ]);
          const before = structuredClone(w.states);
          const entityId = entity === "work_order" ? WO : entity === "request" ? REQ : STOP;
          const action = SAMPLE[which] as AutomationAction;
          const run = planRun({ entity, entity_id: entityId });
          const plan = planAction({ ...w, webhook: () => ({ site_id: null }) }, run, action, i);
          expect(w.states).toEqual(before);
          if (plan.outcome === "write") {
            for (const write of plan.writes) {
              expect(writeProblem(write)).toBeNull();
              expect(write.payload._rule).toEqual({ id: run.rule.id });
              expect(JSON.stringify(write.payload)).not.toContain(run.rule.name);
              expect(write.op_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
              if (write.kind === "create") expect(write.payload.status).toBe("open");
              if (write.entity === "work_order" && write.kind === "update")
                expect("status" in write.payload).toBe(false);
            }
            // the same state and the same action plan the same writes
            const again = planAction({ ...w, webhook: () => ({ site_id: null }) }, run, action, i);
            expect(again).toEqual(plan);
          }
          if (plan.outcome === "notify") {
            expect(plan.people.length).toBeLessThanOrEqual(AUTOMATION_PEOPLE_MAX);
            for (const d of plan.drafts) expect(d.kind).toBe("automation_notice");
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});
