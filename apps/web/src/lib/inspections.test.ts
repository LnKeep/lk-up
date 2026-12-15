// The operator's check as pure functions (contracts §170.4): which check a machine has, who may run
// it, the machine's newest live check and the procedures its form offers.

import type { Actor } from "@lkup/schema";
import { type AppendRow, type EditableState, isMachineCheck, isWashdownList } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  answersOfCheck,
  checkById,
  checkPagePath,
  checkProcedureOptions,
  inspectionNewPath,
  isRetractedCheck,
  lastCheckOf,
  liveChecks,
  liveChecksOf,
  liveRuns,
  liveRunsOf,
  machineCheckOf,
  machineWashdownOf,
  mayRunCheck,
  noCountOf,
  retractedCheckIds,
  runnerName,
  runnerOf,
  stillNoTargets,
  washdownLeftOf,
  washdownProcedureOptions,
} from "./inspections.ts";

const SITE = "SITE-1";
const ITEMS = [
  { id: "head", label: "Before you start", kind: "section" },
  { id: "guard", label: "Guard intact?", kind: "pass_fail" },
  { id: "bar", label: "Air pressure", kind: "number", unit: "bar", min: 5, max: 7 },
];

function editable(id: string, fields: Record<string, unknown>): EditableState {
  return {
    cls: "editable",
    entity: "procedure",
    entity_id: id,
    fields,
    clocks: {},
  } as unknown as EditableState;
}

const procedure = (id: string, extra: Record<string, unknown> = {}) =>
  editable(id, {
    site_id: SITE,
    title: "Start-up check",
    checklist: { version: 3, items: ITEMS },
    active: true,
    operator_check: true,
    deleted_at: null,
    ...extra,
  });

const asset = (checkId: string | null) =>
  ({
    ...editable("A1", { site_id: SITE, check_procedure_id: checkId }),
    entity: "asset",
  }) as EditableState;

function check(
  id: string,
  at: number,
  answers: Array<{ pass: boolean }>,
  extra: Partial<AppendRow> & { fields?: Record<string, unknown> } = {},
): AppendRow {
  const { fields, ...rest } = extra;
  return {
    cls: "row",
    entity: "inspection",
    entity_id: id,
    op_id: `op-${id}`,
    hlc: "h",
    actor_id: "P1",
    retracted_by: null,
    fields: {
      asset_id: "A1",
      site_id: SITE,
      title: "Start-up check",
      at,
      by: "P1",
      by_name: "Olga",
      answers,
      retracts: null,
      ...fields,
    },
    ...rest,
  };
}

describe("machineCheckOf: the machine's check", () => {
  it("a live, active, flagged procedure of the site with something to answer", () => {
    const got = machineCheckOf(asset("PR1"), SITE, [procedure("PR1")]);
    expect(got).toMatchObject({ id: "PR1", title: "Start-up check" });
    expect(got?.checklist.version).toBe(3);
    expect(got?.checklist.items.map((i) => i.id)).toEqual(["head", "guard", "bar"]);
  });

  it("an org-wide procedure serves a machine of any site", () => {
    expect(
      machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { site_id: null })]),
    ).not.toBeNull();
  });

  it("none: nothing attached, not in the replica, unflagged, inactive, deleted, another site's, nothing to answer", () => {
    expect(machineCheckOf(asset(null), SITE, [procedure("PR1")])).toBeNull();
    expect(machineCheckOf(undefined, SITE, [procedure("PR1")])).toBeNull();
    expect(machineCheckOf(asset("PR1"), SITE, [])).toBeNull();
    expect(machineCheckOf(asset("PR1"), SITE, [procedure("PR2")])).toBeNull();
    expect(
      machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { operator_check: false })]),
    ).toBeNull();
    expect(
      machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { operator_check: undefined })]),
    ).toBeNull();
    expect(machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { active: false })])).toBeNull();
    expect(machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { deleted_at: 5 })])).toBeNull();
    expect(
      machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { site_id: "SITE-2" })]),
    ).toBeNull();
    const nothing = [
      { id: "t", label: "Note", kind: "text" },
      { id: "p", label: "Photo", kind: "photo" },
      { id: "s", label: "Sign", kind: "signature" },
    ];
    expect(
      machineCheckOf(asset("PR1"), SITE, [
        procedure("PR1", { checklist: { version: 1, items: nothing } }),
      ]),
    ).toBeNull();
    expect(
      machineCheckOf(asset("PR1"), SITE, [procedure("PR1", { checklist: "broken" })]),
    ).toBeNull();
  });
});

describe("machineCheckOf and the server's digest ask the same question (contracts §171.5)", () => {
  it("whatever the procedure, the machine has a check exactly when `isMachineCheck` says so", () => {
    const text = { id: "t", label: "Note", kind: "text" };
    const cases: Record<string, unknown>[] = [
      {},
      { site_id: null },
      { site_id: "SITE-2" },
      { operator_check: false },
      { operator_check: undefined },
      { active: false },
      { deleted_at: 5 },
      { checklist: "broken" },
      { checklist: { version: 1, items: [text] } },
      { checklist: { version: 1, items: [] } },
      { checklist: { version: 1, items: [{ label: "no id", kind: "pass_fail" }] } },
      { checklist: { version: 1, items: [{ id: "u", label: "newer kind", kind: "thermometer" }] } },
      { checklist: { version: 1, items: [text, { id: "n", label: "N", kind: "number" }] } },
    ];
    for (const extra of cases) {
      const p = procedure("PR1", extra);
      expect(machineCheckOf(asset("PR1"), SITE, [p]) !== null, JSON.stringify(extra)).toBe(
        isMachineCheck(p.fields, SITE),
      );
    }
  });
});

describe("mayRunCheck: the matrix", () => {
  const person = (role: Actor["role"], site: string = SITE): Actor => ({
    person_id: `P-${role}`,
    role,
    site_ids: [site],
  });

  it("every role of the site but a viewer, as themselves", () => {
    for (const [role, ok] of [
      ["operator", true],
      ["technician", true],
      ["manager", true],
      ["admin", true],
      ["viewer", false],
    ] as const) {
      expect(mayRunCheck(person(role), SITE, `P-${role}`), role).toBe(ok);
    }
  });

  it("not without a person, a site, a role at that site — nor as someone else", () => {
    expect(mayRunCheck(null, SITE, "P-operator")).toBe(false);
    expect(mayRunCheck(person("operator"), null, "P-operator")).toBe(false);
    expect(mayRunCheck(person("operator"), SITE, null)).toBe(false);
    expect(mayRunCheck(person("operator", "SITE-2"), SITE, "P-operator")).toBe(false);
    expect(mayRunCheck(person("operator"), SITE, "P-technician")).toBe(false);
  });
});

describe("the newest live check", () => {
  it("lists the machine's checks newest first, ties by id, without retracted ones and retract rows", () => {
    const rows = [
      check("c1", 100, [{ pass: true }]),
      check("c2", 300, [{ pass: false }]),
      check("c3", 300, [{ pass: true }]),
      check("c4", 400, [{ pass: false }], { retracted_by: "r1" }),
      check("r1", 500, [], { fields: { retracts: "c4" } }),
      check("c5", 900, [{ pass: false }], { fields: { asset_id: "OTHER" } }),
    ];
    expect(liveChecksOf(rows, "A1").map((r) => r.entity_id)).toEqual(["c3", "c2", "c1"]);
    expect(lastCheckOf(rows, "A1")).toMatchObject({ id: "c3", at: 300, no: 0, byName: "Olga" });
    expect(lastCheckOf(rows, "NONE")).toBeNull();
    expect(lastCheckOf([], "A1")).toBeNull();
    // an editable row of the same name is never a check
    expect(lastCheckOf([procedure("PR1")], "A1")).toBeNull();
  });

  it("counts the No of either kind; a number out of limits is one; the count is derived", () => {
    const answers = [
      { kind: "pass_fail", pass: true },
      { kind: "pass_fail", pass: false },
      { kind: "number", pass: false, value: 7.2 },
      { kind: "number", pass: true, value: 6 },
    ];
    expect(noCountOf(check("c", 1, answers))).toBe(2);
    expect(noCountOf(check("c", 1, []))).toBe(0);
    expect(noCountOf(check("c", 1, [], { fields: { answers: "broken" } }))).toBe(0);
    expect(lastCheckOf([check("c", 1, answers)], "A1")?.no).toBe(2);
  });

  it("the runner's name is their person row when this device holds it, else the snapshot", () => {
    const last = lastCheckOf([check("c", 1, [])], "A1");
    if (!last) throw new Error("no check");
    expect(runnerName(last, new Map())).toBe("Olga");
    expect(runnerName(last, new Map([["P1", "Olga K."]]))).toBe("Olga K.");
    const bare = lastCheckOf([check("c", 1, [], { fields: { by_name: null } })], "A1");
    if (!bare) throw new Error("no check");
    expect(runnerName(bare, new Map())).toBeNull();
  });
});

describe("the machine form's options", () => {
  it("lists live, active, flagged procedures of the site and org-wide ones, by title", () => {
    const options = checkProcedureOptions(
      [
        procedure("own", { title: "Own check" }),
        procedure("org", { title: "Afternoon check", site_id: null }),
        procedure("unmarked", { operator_check: false }),
        procedure("retired", { active: false }),
        procedure("gone", { deleted_at: 9 }),
        procedure("else", { site_id: "SITE-2" }),
      ],
      SITE,
    );
    expect(options).toEqual([
      { id: "org", title: "Afternoon check", orgWide: true },
      { id: "own", title: "Own check", orgWide: false },
    ]);
  });
});

describe("the path", () => {
  it("is /inspections/new with the machine", () => {
    expect(inspectionNewPath("A1")).toBe("/inspections/new?asset=A1");
  });
});

describe("a retracted check, by either sign (the I.7a persistence gotcha)", () => {
  // `PersistentClientNode.applyPull` stores the retract row but not the target whose `retracted_by`
  // changed: a node opened later on that database reads the target as live (STATUS → Gotchas).
  const lost = [
    check("c1", 100, [{ pass: false }]),
    check("r1", 150, [{ pass: false }], { fields: { retracts: "c1" } }),
    check("c2", 200, [{ pass: true }]),
  ];

  it("a retract row takes its target out of «Last» though the target reads live", () => {
    expect(lost[0]?.retracted_by).toBeNull();
    expect(retractedCheckIds(lost)).toEqual(new Set(["c1"]));
    expect(liveChecksOf(lost, "A1").map((r) => r.entity_id)).toEqual(["c2"]);
    expect(lastCheckOf(lost.slice(0, 2), "A1")).toBeNull();
    expect(liveChecks(lost).map((r) => r.entity_id)).toEqual(["c2"]);
  });

  it("the page asks the same: removed when the row says so or a retract row names it", () => {
    const retracted = retractedCheckIds(lost);
    expect(isRetractedCheck(lost[0] as AppendRow, retracted)).toBe(true);
    expect(isRetractedCheck(lost[2] as AppendRow, retracted)).toBe(false);
    const marked = check("c3", 300, [], { retracted_by: "r9" });
    expect(isRetractedCheck(marked, new Set())).toBe(true);
  });

  it("checkById finds a check, live or removed, and never a retract row", () => {
    expect(checkById(lost, "c1")?.entity_id).toBe("c1");
    expect(checkById(lost, "r1")).toBeNull();
    expect(checkById(lost, "nope")).toBeNull();
    expect(checkById(lost, undefined)).toBeNull();
  });
});

describe("the answers of a check and its page", () => {
  it("reads them defensively and in order", () => {
    const row = check("c", 1, [], {
      fields: {
        answers: [
          { item_id: "g", label: "Guard intact?", kind: "pass_fail", pass: false, remark_id: "R1" },
          {
            item_id: "b",
            label: "Air pressure",
            kind: "number",
            pass: false,
            value: 7.2,
            unit: "bar",
            min: 5,
            max: 7,
          },
          { item_id: "x" },
          "junk",
          null,
        ],
      },
    });
    expect(answersOfCheck(row)).toEqual([
      {
        itemId: "g",
        label: "Guard intact?",
        kind: "pass_fail",
        pass: false,
        value: null,
        unit: null,
        min: null,
        max: null,
        remarkId: "R1",
      },
      {
        itemId: "b",
        label: "Air pressure",
        kind: "number",
        pass: false,
        value: 7.2,
        unit: "bar",
        min: 5,
        max: 7,
        remarkId: null,
      },
    ]);
    expect(answersOfCheck(check("c", 1, [], { fields: { answers: "broken" } }))).toEqual([]);
  });

  it("the path and the runner", () => {
    expect(checkPagePath("01J")).toBe("/inspections/01J");
    expect(runnerOf(check("c", 1, []))).toEqual({ by: "P1", byName: "Olga" });
    expect(runnerOf(check("c", 1, [], { fields: { by: undefined, by_name: "" } }))).toEqual({
      by: "P1",
      byName: null,
    });
  });
});

describe("Still no: the remark an earlier No made, while it is still new (contracts §170.5)", () => {
  const remark = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      ...editable(id, { kind: "remark", status: "new", asset_id: "A1", ...extra }),
      entity: "request",
    }) as EditableState;
  const answers = (...nos: Array<[string, string | null]>) =>
    nos.map(([item_id, remark_id]) => ({
      item_id,
      label: item_id,
      kind: "pass_fail",
      pass: false,
      ...(remark_id ? { remark_id } : {}),
    }));

  it("maps each item whose No in the newest earlier live check has a remark still new", () => {
    const inspections = [
      check("old", 100, answers(["guard", "R0"])),
      check("last", 200, answers(["guard", "R1"], ["bar", "R2"], ["seal", null])),
    ];
    const requests = [remark("R0"), remark("R1"), remark("R2")];
    expect(stillNoTargets(inspections, requests, "A1")).toEqual({ guard: "R1", bar: "R2" });
  });

  it("not a remark that was seen into a work order, merged, rejected, deleted or is not held", () => {
    const inspections = [
      check("last", 200, answers(["a", "RA"], ["b", "RB"], ["c", "RC"], ["d", "RD"], ["e", "RE"])),
    ];
    const requests = [
      remark("RA", { status: "accepted" }),
      remark("RB", { status: "merged" }),
      remark("RC", { status: "rejected" }),
      remark("RD", { deleted_at: 5 }),
      // RE is not in the replica at all
    ];
    expect(stillNoTargets(inspections, requests, "A1")).toEqual({});
    // an absent status reads as new, as a request's does
    expect(
      stillNoTargets(
        [check("last", 1, answers(["a", "RA"]))],
        [remark("RA", { status: undefined })],
        "A1",
      ),
    ).toEqual({ a: "RA" });
    // a plain request of that id is no remark
    expect(
      stillNoTargets(
        [check("last", 1, answers(["a", "RA"]))],
        [remark("RA", { kind: "request" })],
        "A1",
      ),
    ).toEqual({});
  });

  it("only the newest earlier live check counts: a Yes since resets, a retracted check is passed over", () => {
    const requests = [remark("R1")];
    // the newest check answered Yes on the item: nothing to reuse though an older No has a new remark
    const yesSince = [
      check("old", 100, answers(["guard", "R1"])),
      check("last", 200, [{ item_id: "guard", pass: true }] as never),
    ];
    expect(stillNoTargets(yesSince, requests, "A1")).toEqual({});
    // the newest check was retracted: the one before it is the newest earlier live one
    const retracted = [
      check("old", 100, answers(["guard", "R1"])),
      check("last", 200, answers(["guard", "R9"]), { retracted_by: "r" }),
    ];
    expect(stillNoTargets(retracted, requests, "A1")).toEqual({ guard: "R1" });
    // the same screen's own first try is not an earlier check
    const own = [
      check("old", 100, answers(["guard", "R1"])),
      check("mine", 200, answers(["guard", "R7"])),
    ];
    expect(stillNoTargets(own, [remark("R1"), remark("R7")], "A1", "mine")).toEqual({
      guard: "R1",
    });
    // another machine's checks are not this machine's
    expect(stillNoTargets(own, requests, "OTHER")).toEqual({});
    expect(stillNoTargets([], requests, "A1")).toEqual({});
  });
});

// ----- the washdown list and its run (contracts §172) -----

describe("a washdown list is not the machine's check (contracts §172.2)", () => {
  const list = (id: string, extra: Record<string, unknown> = {}) =>
    procedure(id, { title: "Washdown checklist", check_kind: "washdown", ...extra });
  const machine = (checkId: string | null, washdownId: string | null) =>
    ({
      ...editable("A1", {
        site_id: SITE,
        check_procedure_id: checkId,
        washdown_procedure_id: washdownId,
      }),
      entity: "asset",
    }) as EditableState;

  it("machineWashdownOf: the list the machine names, usable like a check; machineCheckOf never takes a list", () => {
    const got = machineWashdownOf(machine(null, "L1"), SITE, [list("L1")]);
    expect(got).toMatchObject({ id: "L1", title: "Washdown checklist", when: null });
    expect(got?.checklist.items.map((i) => i.id)).toEqual(["head", "guard", "bar"]);
    // an org-wide list serves a machine of any site
    expect(
      machineWashdownOf(machine(null, "L1"), SITE, [list("L1", { site_id: null })]),
    ).not.toBeNull();
    // the check column naming a list: no check (the authority refuses it, the entry hides if it got in)
    expect(machineCheckOf(machine("L1", null), SITE, [list("L1")])).toBeNull();
    // the washdown column naming a plain check: no list
    expect(machineWashdownOf(machine(null, "C1"), SITE, [procedure("C1")])).toBeNull();
    // a machine with both: each column reads its own
    const both = [procedure("C1"), list("L1")];
    expect(machineCheckOf(machine("C1", "L1"), SITE, both)?.id).toBe("C1");
    expect(machineWashdownOf(machine("C1", "L1"), SITE, both)?.id).toBe("L1");
  });

  it("none: nothing attached, not held, unmarked, inactive, deleted, another site's, nothing to answer", () => {
    expect(machineWashdownOf(machine(null, null), SITE, [list("L1")])).toBeNull();
    expect(machineWashdownOf(undefined, SITE, [list("L1")])).toBeNull();
    expect(machineWashdownOf(machine(null, "L1"), SITE, [])).toBeNull();
    for (const extra of [
      { operator_check: false },
      { active: false },
      { deleted_at: 5 },
      { site_id: "SITE-2" },
      { check_kind: null },
      { checklist: { version: 1, items: [{ id: "t", label: "Note", kind: "text" }] } },
      { checklist: "broken" },
    ]) {
      expect(
        machineWashdownOf(machine(null, "L1"), SITE, [list("L1", extra)]),
        JSON.stringify(extra),
      ).toBeNull();
    }
  });

  it("and the server's question agree: a procedure is the machine's check or a list, never both", () => {
    for (const extra of [
      {},
      { check_kind: "washdown" },
      { check_kind: null },
      { check_kind: "rinse" },
      { check_kind: "washdown", operator_check: false },
      { check_kind: "washdown", site_id: "SITE-2" },
    ]) {
      const p = procedure("P", extra);
      const isCheck = machineCheckOf(machine("P", null), SITE, [p]) !== null;
      const isList = machineWashdownOf(machine(null, "P"), SITE, [p]) !== null;
      expect(isCheck, JSON.stringify(extra)).toBe(isMachineCheck(p.fields, SITE));
      expect(isList, JSON.stringify(extra)).toBe(isWashdownList(p.fields, SITE));
      expect(isCheck && isList).toBe(false);
    }
  });

  it("the form's two selects: checks never list a list, lists only lists", () => {
    const rows = [
      procedure("own", { title: "Own check" }),
      list("crew", { title: "Crew list" }),
      list("org", { title: "Afternoon list", site_id: null }),
      list("unmarked", { operator_check: false }),
      list("retired", { active: false }),
      list("gone", { deleted_at: 9 }),
      list("else", { site_id: "SITE-2" }),
    ];
    expect(checkProcedureOptions(rows, SITE)).toEqual([
      { id: "own", title: "Own check", orgWide: false },
    ]);
    expect(washdownProcedureOptions(rows, SITE)).toEqual([
      { id: "org", title: "Afternoon list", orgWide: true },
      { id: "crew", title: "Crew list", orgWide: false },
    ]);
  });

  it("the path of the list's screen carries the kind", () => {
    expect(inspectionNewPath("A1", "washdown")).toBe("/inspections/new?asset=A1&kind=washdown");
    expect(inspectionNewPath("A1", "check")).toBe("/inspections/new?asset=A1");
  });
});

describe("a run is no check (contracts §172.1 c)", () => {
  const run = (id: string, at: number, answers: Array<{ pass: boolean }>, extra = {}) =>
    check(id, at, answers, { fields: { kind: "washdown", ...extra } });

  it("liveChecks and liveChecksOf skip runs; liveRuns and liveRunsOf are only runs, newest first", () => {
    const states = [
      check("c1", 100, [{ pass: true }]),
      run("r1", 200, [{ pass: false }]),
      check("c2", 300, [{ pass: false }]),
      run("r2", 400, [{ pass: true }]),
      run("r3", 150, [{ pass: true }], { asset_id: "OTHER" }),
    ];
    expect(liveChecks(states).map((r) => r.entity_id)).toEqual(["c1", "c2"]);
    expect(liveChecksOf(states, "A1").map((r) => r.entity_id)).toEqual(["c2", "c1"]);
    expect(liveRuns(states).map((r) => r.entity_id)).toEqual(["r1", "r2", "r3"]);
    expect(liveRunsOf(states, "A1").map((r) => r.entity_id)).toEqual(["r2", "r1"]);
    // a kind of `check`, null or absent is a check
    expect(
      liveChecks([
        check("a", 1, [], { fields: { kind: "check" } }),
        check("b", 2, [], { fields: { kind: null } }),
      ]),
    ).toHaveLength(2);
  });

  it("«Last» is never a run, however new", () => {
    const states = [check("c1", 100, [{ pass: true }]), run("r1", 900, [{ pass: false }])];
    expect(lastCheckOf(states, "A1")).toMatchObject({ id: "c1", no: 0 });
    expect(lastCheckOf([run("r1", 900, [{ pass: false }])], "A1")).toBeNull();
  });

  it("a run retracted by either sign is no run: the replica's mark, or a retract row naming it", () => {
    const marked = run("r1", 200, [{ pass: false }], {});
    marked.retracted_by = "r";
    const target = run("r2", 300, [{ pass: false }]);
    const retractRow = run("rr", 301, [{ pass: false }], { retracts: "r2" });
    const states = [marked, target, retractRow, run("r3", 100, [{ pass: true }])];
    expect(liveRuns(states).map((r) => r.entity_id)).toEqual(["r3"]);
    // and the retract row of a run is no check either
    expect(liveChecks(states)).toEqual([]);
  });

  describe("Still no compares runs with runs and checks with checks", () => {
    const remark = (id: string, extra: Record<string, unknown> = {}) =>
      ({
        ...editable(id, { kind: "remark", status: "new", asset_id: "A1", ...extra }),
        entity: "request",
      }) as EditableState;
    const no = (item_id: string, remark_id: string) => ({
      item_id,
      label: item_id,
      kind: "pass_fail",
      pass: false,
      remark_id,
    });
    const requests = [remark("RC"), remark("RW")];

    it("a check between two runs changes nothing for a run, and a run between two checks nothing for a check", () => {
      const states = [
        run("w1", 100, [no("guards", "RW")] as never),
        check("c1", 200, [no("guards", "RC")] as never),
        run("w2", 300, [] as never),
      ];
      // for a washdown the newest earlier run is w2 (all Yes since): nothing to reuse though w1 had a No
      expect(stillNoTargets(states, requests, "A1", null, "washdown")).toEqual({});
      // without w2 the earlier run is w1, whatever the check in between said
      expect(stillNoTargets(states.slice(0, 2), requests, "A1", null, "washdown")).toEqual({
        guards: "RW",
      });
      // for a check the runs are not in sight: c1 is the earlier check
      expect(stillNoTargets(states, requests, "A1")).toEqual({ guards: "RC" });
      expect(
        stillNoTargets([states[0] as AppendRow, states[2] as AppendRow], requests, "A1"),
      ).toEqual({});
      // the screen's own first try is not an earlier run
      expect(stillNoTargets(states.slice(0, 2), requests, "A1", "w1", "washdown")).toEqual({});
    });
  });
});

describe("Washdown left: the newest run's Nos whose remark is still new (contracts §172.1 e)", () => {
  const remark = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      ...editable(id, { kind: "remark", status: "new", asset_id: "A1", ...extra }),
      entity: "request",
    }) as EditableState;
  const answers = (...nos: Array<[string, string | null]>) =>
    nos.map(([item_id, remark_id]) => ({
      item_id,
      label: `Words of ${item_id}`,
      kind: "pass_fail",
      pass: false,
      ...(remark_id ? { remark_id } : {}),
    }));
  const run = (id: string, at: number, a: unknown[], extra: Record<string, unknown> = {}) =>
    check(id, at, a as never, { fields: { kind: "washdown", ...extra } });

  it("one item per open No of the newest live run, in the run's order, with the item's words", () => {
    const states = [
      run("w1", 100, answers(["old", "R0"])),
      run("w2", 200, answers(["guards", "R1"], ["tags", "R2"], ["seal", null])),
    ];
    const requests = [remark("R0"), remark("R1"), remark("R2")];
    expect(washdownLeftOf(states, requests, "A1")).toEqual([
      { itemId: "guards", label: "Words of guards", remarkId: "R1" },
      { itemId: "tags", label: "Words of tags", remarkId: "R2" },
    ]);
    // another machine, and none
    expect(washdownLeftOf(states, requests, "OTHER")).toEqual([]);
    expect(washdownLeftOf([], requests, "A1")).toEqual([]);
  });

  it("clears with a remark that left new — a work order, merged, declined — or was deleted or is not held", () => {
    const states = [
      run("w", 200, answers(["a", "RA"], ["b", "RB"], ["c", "RC"], ["d", "RD"], ["e", "RE"])),
    ];
    const requests = [
      remark("RA", { status: "accepted" }),
      remark("RB", { status: "merged" }),
      remark("RC", { status: "rejected" }),
      remark("RD", { deleted_at: 5 }),
    ];
    expect(washdownLeftOf(states, requests, "A1")).toEqual([]);
  });

  it("Seen does not clear it: the remark is still new after a mechanic pressed Seen", () => {
    // «Seen» is a comment; the remark's own status stays `new`
    const states = [run("w", 200, answers(["guards", "R1"]))];
    expect(washdownLeftOf(states, [remark("R1", { status: "new" })], "A1")).toHaveLength(1);
    expect(washdownLeftOf(states, [remark("R1", { status: undefined })], "A1")).toHaveLength(1);
  });

  it("a newer run that answers the item Yes ends it; a newer run that says No again keeps it", () => {
    const requests = [remark("R1")];
    const yes = [
      run("w1", 100, answers(["guards", "R1"])),
      run("w2", 200, [{ item_id: "guards", label: "Guards", kind: "pass_fail", pass: true }]),
    ];
    expect(washdownLeftOf(yes, requests, "A1")).toEqual([]);
    const again = [
      run("w1", 100, answers(["guards", "R1"])),
      run("w2", 200, answers(["guards", "R1"])),
    ];
    expect(washdownLeftOf(again, requests, "A1").map((x) => x.remarkId)).toEqual(["R1"]);
  });

  it("a run retracted by either sign falls back to the run before it; a check's No is never «left»", () => {
    const requests = [remark("R1"), remark("R2")];
    const marked = run("w2", 200, answers(["guards", "R2"]));
    marked.retracted_by = "r";
    expect(
      washdownLeftOf([run("w1", 100, answers(["guards", "R1"])), marked], requests, "A1").map(
        (x) => x.remarkId,
      ),
    ).toEqual(["R1"]);
    const states = [
      run("w1", 100, answers(["guards", "R1"])),
      run("w2", 200, answers(["guards", "R2"])),
      run("rr", 201, [], { retracts: "w2" }),
    ];
    expect(washdownLeftOf(states, requests, "A1").map((x) => x.remarkId)).toEqual(["R1"]);
    // a check with an open No and no run at all
    expect(
      washdownLeftOf([check("c", 100, answers(["guards", "R1"]) as never)], requests, "A1"),
    ).toEqual([]);
  });
});
