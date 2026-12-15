// Contracts §163 (the builder moved out of the server's generator, contracts §24): the work order a
// PM schedule makes for one planned date. The server's PM suites cover it through the generator;
// these examples pin the shape the web's «Do it now» writes with the same code.

import { describe, expect, it } from "vitest";
import {
  type PmRows,
  pmChecklistOf,
  pmNeedsGenerator,
  pmSkillsOf,
  pmTeamOf,
  pmWorkOrderPayload,
} from "../src/pm-work-order.ts";

const SITE = "01J000000000000000000SITE1";
const OTHER_SITE = "01J000000000000000000SITE2";
const SCHEDULE = "01J000000000000000000SCHED";
const PROCEDURE = "01J000000000000000000PROCE";
const TEAM = "01J000000000000000000TEAM1";
const SKILL_A = "01J0000000000000000000SKA1";
const SKILL_B = "01J0000000000000000000SKB2";
const DUE = Date.UTC(2026, 9, 26, 23, 59, 59, 999);
const NOW = Date.UTC(2026, 9, 21, 12, 0, 0);

const OWN = { version: 1, items: [{ id: "a", label: "Guard closed", kind: "pass_fail" }] };
const PROC = {
  version: 3,
  items: [
    { id: "p1", label: "Oil level", kind: "pass_fail" },
    { id: "p2", label: "Belt, mm", kind: "number" },
  ],
};

function rows(entries: Record<string, Record<string, unknown>>): PmRows {
  return {
    get: (entity, id) => {
      const fields = entries[`${entity}/${id}`];
      return fields ? { cls: "editable", fields } : undefined;
    },
  };
}

const schedule = {
  site_id: SITE,
  title: "Gearbox oil",
  asset_id: "01J000000000000000000ASSET",
  assignee_id: "01J000000000000000000PERS1",
  priority: "high",
  description: "Check and top up.",
  estimate_min: 90,
  checklist: OWN,
};

describe("pmWorkOrderPayload (contracts §163, §24)", () => {
  it("carries everything the schedule says, dated at the planned date by default", () => {
    const { payload, note } = pmWorkOrderPayload({
      rows: rows({}),
      scheduleId: SCHEDULE,
      fields: schedule,
      siteId: SITE,
      due: DUE,
      now: NOW,
    });
    expect(note).toBeUndefined();
    expect(payload).toEqual({
      type: "preventive",
      status: "open",
      site_id: SITE,
      title: "Gearbox oil",
      priority: "high",
      due_at: DUE,
      source_pm_id: SCHEDULE,
      created_at: NOW,
      updated_at: NOW,
      asset_id: schedule.asset_id,
      assignee_id: schedule.assignee_id,
      description: "Check and top up.",
      estimate_min: 90,
      checklist_snapshot: OWN,
    });
  });

  it("a different due_at changes only that field; the planned date stays in the id's hands", () => {
    const today = NOW + 5_000;
    const base = pmWorkOrderPayload({
      rows: rows({}),
      scheduleId: SCHEDULE,
      fields: schedule,
      siteId: SITE,
      due: DUE,
      now: NOW,
    }).payload;
    const early = pmWorkOrderPayload({
      rows: rows({}),
      scheduleId: SCHEDULE,
      fields: schedule,
      siteId: SITE,
      due: DUE,
      now: NOW,
      dueAt: today,
    }).payload;
    expect(early).toEqual({ ...base, due_at: today });
  });

  it("defaults: title, priority; nothing optional is invented; a fractional or zero estimate is dropped", () => {
    const { payload } = pmWorkOrderPayload({
      rows: rows({}),
      scheduleId: SCHEDULE,
      fields: { site_id: SITE, estimate_min: 0, checklist: { version: 1, items: [] } },
      siteId: SITE,
      due: DUE,
      now: NOW,
    });
    expect(payload.title).toBe("Preventive maintenance");
    expect(payload.priority).toBe("medium");
    for (const key of [
      "asset_id",
      "assignee_id",
      "team_id",
      "required_skill_ids",
      "description",
      "estimate_min",
      "require_scan",
      "checklist_snapshot",
      "procedure_id",
    ])
      expect(key in payload, key).toBe(false);
  });

  it("the label scan the schedule asks for rides along; none stays out", () => {
    const make = (require_scan: unknown) =>
      pmWorkOrderPayload({
        rows: rows({}),
        scheduleId: SCHEDULE,
        fields: { ...schedule, require_scan },
        siteId: SITE,
        due: DUE,
        now: NOW,
      }).payload;
    expect(make("both").require_scan).toBe("both");
    expect("require_scan" in make("none")).toBe(false);
    expect("require_scan" in make("rubbish")).toBe(false);
  });

  it("a live, usable procedure's current checklist replaces the schedule's own", () => {
    const { payload } = pmWorkOrderPayload({
      rows: rows({
        [`procedure/${PROCEDURE}`]: { title: "Oil change", site_id: null, checklist: PROC },
      }),
      scheduleId: SCHEDULE,
      fields: { ...schedule, procedure_id: PROCEDURE },
      siteId: SITE,
      due: DUE,
      now: NOW,
    });
    expect(payload.procedure_id).toBe(PROCEDURE);
    expect(payload.checklist_snapshot).toEqual({
      version: 3,
      items: PROC.items,
      procedure_id: PROCEDURE,
      procedure_title: "Oil change",
    });
  });

  it("absorbed checklists ride as sections after the own items", () => {
    const { payload } = pmWorkOrderPayload({
      rows: rows({}),
      scheduleId: SCHEDULE,
      fields: schedule,
      siteId: SITE,
      due: DUE,
      now: NOW,
      absorbed: [
        {
          pm_id: "01J000000000000000000SHORT",
          title: "Weekly",
          items: [{ id: "w", label: "Wipe", kind: "pass_fail" }],
          dues: [DUE - 86_400_000],
        },
      ],
    });
    const snapshot = payload.checklist_snapshot as { items: Array<{ id: string; kind: string }> };
    expect(snapshot.items.map((i) => i.kind)).toEqual(["pass_fail", "section", "pass_fail"]);
  });
});

describe("pmChecklistOf (contracts §53, §58.2)", () => {
  const fields = { ...schedule, procedure_id: PROCEDURE };
  const withProcedure = (extra: Record<string, unknown>) =>
    rows({ [`procedure/${PROCEDURE}`]: { title: "P", checklist: PROC, ...extra } });

  it("falls back to the schedule's own list, or none, and says why", () => {
    expect(pmChecklistOf(rows({}), SCHEDULE, fields)).toEqual({
      snapshot: OWN,
      procedure_id: null,
      note: `PM schedule ${SCHEDULE}: procedure ${PROCEDURE} is not on this server; the work order gets its own checklist`,
    });
    expect(pmChecklistOf(rows({}), SCHEDULE, { ...fields, checklist: null }).note).toContain(
      "gets no checklist",
    );
    expect(pmChecklistOf(withProcedure({ deleted_at: 1 }), SCHEDULE, fields).note).toContain(
      "was deleted",
    );
    expect(pmChecklistOf(withProcedure({ active: false }), SCHEDULE, fields).note).toContain(
      "is inactive",
    );
    expect(pmChecklistOf(withProcedure({ site_id: OTHER_SITE }), SCHEDULE, fields).note).toContain(
      "is of another site",
    );
    expect(
      pmChecklistOf(withProcedure({ checklist: { version: 1, items: [] } }), SCHEDULE, fields).note,
    ).toContain("has no items");
  });

  it("a procedure of the schedule's own site is copied", () => {
    expect(pmChecklistOf(withProcedure({ site_id: SITE }), SCHEDULE, fields).procedure_id).toBe(
      PROCEDURE,
    );
  });
});

describe("pmTeamOf and pmSkillsOf (contracts §69.2, §87.1)", () => {
  it("a team counts while live and of the whole organization or of the schedule's site", () => {
    const f = { team_id: TEAM };
    expect(pmTeamOf(rows({ [`team/${TEAM}`]: { site_id: null } }), f, SITE)).toBe(TEAM);
    expect(pmTeamOf(rows({ [`team/${TEAM}`]: { site_id: SITE } }), f, SITE)).toBe(TEAM);
    expect(pmTeamOf(rows({ [`team/${TEAM}`]: { site_id: OTHER_SITE } }), f, SITE)).toBeNull();
    expect(pmTeamOf(rows({ [`team/${TEAM}`]: { deleted_at: 5 } }), f, SITE)).toBeNull();
    expect(pmTeamOf(rows({}), f, SITE)).toBeNull();
    expect(pmTeamOf(rows({}), {}, SITE)).toBeNull();
  });

  it("skills: valid ids in order, each once, none when none", () => {
    expect(pmSkillsOf({ required_skill_ids: [SKILL_B, "nope", SKILL_A, SKILL_B, 7] })).toEqual([
      SKILL_B,
      SKILL_A,
    ]);
    expect(pmSkillsOf({ required_skill_ids: [] })).toBeNull();
    expect(pmSkillsOf({})).toBeNull();
  });
});

describe("pmNeedsGenerator (contracts §62.2, §98)", () => {
  it("a round and an absorber are the generator's alone; a plain schedule is not", () => {
    expect(pmNeedsGenerator({ asset_id: "A" })).toBe(false);
    expect(pmNeedsGenerator({ asset_id: "A", asset_ids: [] })).toBe(false);
    expect(pmNeedsGenerator({ asset_id: "A", asset_ids: ["A"] })).toBe(false);
    expect(pmNeedsGenerator({ asset_id: "A", asset_ids: ["A", "B"] })).toBe(true);
    expect(pmNeedsGenerator({ asset_id: "A", absorbs_ids: [SCHEDULE] })).toBe(true);
  });
});
