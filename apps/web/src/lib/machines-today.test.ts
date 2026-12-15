// «My machines today» (contracts §172.4) as a pure function: which machines the crew washes, what is
// said of each today in its site's zone, the order and the counts — and the team side, which teams are a
// crew (`kind` exactly `washdown`) and which machines a crew covers.

import type { EditableState, EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { type MachinesTodayInput, machinesToday } from "./machines-today.ts";
import { crewsCoverSite, crewsOf, isWashdownCrew, type TeamRow, toTeamRow } from "./teams.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
// 2026-10-22 18:00 in Los Angeles (PDT) = 2026-10-23 01:00 UTC = 2026-10-23 10:00 in Tokyo.
const NOW = Date.UTC(2026, 9, 23, 1, 0);
const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const zoneOf = (site: string) => (site === "S2" ? TOKYO : LA);

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} } as EditableState;
}

function appendRow(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  retracted_by: string | null = null,
): EntityState {
  return {
    cls: "row",
    entity,
    entity_id: id,
    op_id: id,
    hlc: id,
    actor_id: "wes",
    fields,
    retracted_by,
  } as EntityState;
}

const ITEMS = [{ id: "guards", label: "Guards in place", kind: "pass_fail" }];

const list = (id = "L1", extra: Record<string, unknown> = {}) =>
  editable("procedure", id, {
    site_id: "S1",
    title: "Washdown checklist",
    checklist: { version: 1, items: ITEMS },
    active: true,
    operator_check: true,
    check_kind: "washdown",
    deleted_at: null,
    ...extra,
  });

const check = (id: string, when: unknown = null) =>
  editable("procedure", id, {
    site_id: "S1",
    title: "Start-up check",
    checklist: { version: 1, items: ITEMS },
    active: true,
    operator_check: true,
    check_when: when,
    deleted_at: null,
  });

const machine = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  editable("asset", id, {
    site_id: "S1",
    name,
    status: "operational",
    washdown_procedure_id: "L1",
    deleted_at: null,
    ...extra,
  });

const team = (id: string, extra: Record<string, unknown> = {}): TeamRow =>
  toTeamRow(
    editable("team", id, {
      site_id: "S1",
      name: "Washdown",
      member_ids: ["wes"],
      lead_id: null,
      kind: "washdown",
      deleted_at: null,
      ...extra,
    }),
  );

const washdown = (
  id: string,
  assetId: string,
  at: number,
  extra: Record<string, unknown> = {},
  retracted_by: string | null = null,
) =>
  appendRow(
    "comment",
    id,
    {
      entity: "asset",
      entity_id: assetId,
      kind: "washdown",
      body: "Washdown done",
      by: "wes",
      by_name: "Wes",
      at,
      ...extra,
    },
    retracted_by,
  );

const run = (
  id: string,
  assetId: string,
  at: number,
  no: Record<string, string> = {},
  extra: Record<string, unknown> = {},
  retracted_by: string | null = null,
) =>
  appendRow(
    "inspection",
    id,
    {
      site_id: "S1",
      asset_id: assetId,
      title: "Washdown checklist",
      kind: "washdown",
      at,
      answers: ITEMS.map((item) =>
        item.id in no
          ? {
              item_id: item.id,
              label: item.label,
              kind: "pass_fail",
              pass: false,
              remark_id: no[item.id],
            }
          : { item_id: item.id, label: item.label, kind: "pass_fail", pass: true },
      ),
      ...extra,
    },
    retracted_by,
  );

const remark = (id: string, status = "new") =>
  editable("request", id, {
    site_id: "S1",
    kind: "remark",
    status,
    title: "Guards in place",
    deleted_at: null,
  });

function input(extra: Partial<MachinesTodayInput> = {}): MachinesTodayInput {
  return {
    crews: [team("T1")],
    assets: [machine("A1", "Filler")],
    procedures: [list()],
    shifts: [],
    stops: [],
    comments: [],
    inspections: [],
    requests: [],
    now: NOW,
    zoneOf,
    ...extra,
  };
}

const names = (extra: Partial<MachinesTodayInput> = {}) =>
  machinesToday(input(extra)).rows.map((r) => r.name);

describe("which machines the crew washes (contracts §172.4)", () => {
  it("lists the live machines of the crew's site that have a usable washdown checklist", () => {
    const today = machinesToday(
      input({
        assets: [
          machine("A1", "Filler"),
          machine("A2", "Conveyor", { washdown_procedure_id: null }), // no list
          machine("A3", "Capper", { washdown_procedure_id: "NOPE" }), // a list the phone does not hold
          machine("A4", "Labeller", { status: "retired" }),
          machine("A5", "Wrapper", { deleted_at: 1 }),
          machine("A6", "Sealer", { site_id: "S2" }), // another site's machine
          machine("A7", "Mixer", { washdown_procedure_id: "C1" }), // the machine's check, not a list
        ],
        procedures: [list(), check("C1")],
      }),
    );
    expect(today.rows.map((r) => r.name)).toEqual(["Filler"]);
    expect(today).toMatchObject({ washed: 0, total: 1 });
  });

  it("a list that was unmarked, deactivated, deleted or emptied no longer counts", () => {
    for (const extra of [
      { check_kind: null },
      { operator_check: false },
      { active: false },
      { deleted_at: 1 },
      { checklist: { version: 1, items: [] } },
    ]) {
      expect(names({ procedures: [list("L1", extra)] }), JSON.stringify(extra)).toEqual([]);
    }
  });

  it("an org-wide crew covers every site the phone holds; a crew of a site only that site", () => {
    const assets = [
      machine("A1", "Filler"),
      machine("A2", "Sealer", { site_id: "S2", washdown_procedure_id: "L2" }),
    ];
    const procedures = [list(), list("L2", { site_id: "S2" })];
    expect(names({ assets, procedures })).toEqual(["Filler"]);
    expect(names({ assets, procedures, crews: [team("T1", { site_id: "S2" })] })).toEqual([
      "Sealer",
    ]);
    expect(names({ assets, procedures, crews: [team("T1", { site_id: null })] })).toEqual([
      "Filler",
      "Sealer",
    ]);
    // two crews of two sites: both
    expect(
      names({ assets, procedures, crews: [team("T1"), team("T2", { site_id: "S2" })] }),
    ).toEqual(["Filler", "Sealer"]);
  });

  it("no crew, no machines", () => {
    expect(machinesToday(input({ crews: [] }))).toEqual({ rows: [], washed: 0, total: 0 });
    expect(machinesToday(input({ assets: [] }))).toEqual({ rows: [], washed: 0, total: 0 });
  });
});

describe("a machine's state today (contracts §172.4)", () => {
  it("is Not washed until a live washdown comment of today, then Washed with the time and who", () => {
    const none = machinesToday(input()).rows[0];
    expect(none).toMatchObject({ assetId: "A1", washed: null, left: 0, checkDue: false });
    const done = machinesToday(input({ comments: [washdown("W1", "A1", NOW - 2 * HOUR)] })).rows[0];
    expect(done?.washed).toEqual({ at: NOW - 2 * HOUR, by: "wes", byName: "Wes" });
    expect(done?.zone).toBe(LA);
  });

  it("the newest washdown of today is the one that is said; yesterday's is not today's", () => {
    const comments = [
      washdown("W1", "A1", NOW - 5 * HOUR, { by: "olga", by_name: "Olga" }),
      washdown("W2", "A1", NOW - 3 * HOUR, { by: "wes", by_name: "Wes" }),
    ];
    expect(machinesToday(input({ comments })).rows[0]?.washed).toMatchObject({
      at: NOW - 3 * HOUR,
      by: "wes",
    });
    // 24 hours ago is yesterday in Los Angeles
    expect(
      machinesToday(input({ comments: [washdown("W3", "A1", NOW - 24 * HOUR)] })).rows[0]?.washed,
    ).toBeNull();
  });

  it("today is the machine's own site day: the same instant is today in Los Angeles and yesterday in Tokyo", () => {
    const at = NOW - 12 * HOUR; // 06:00 on the 22nd in Los Angeles, 22:00 on the 22nd in Tokyo (now: the 23rd)
    const assets = [
      machine("A1", "Filler"),
      machine("A2", "Sealer", { site_id: "S2", washdown_procedure_id: "L2" }),
    ];
    const today = machinesToday(
      input({
        assets,
        procedures: [list(), list("L2", { site_id: "S2" })],
        crews: [team("T1", { site_id: null })],
        comments: [washdown("W1", "A1", at), washdown("W2", "A2", at)],
      }),
    );
    const byName = Object.fromEntries(today.rows.map((r) => [r.name, r]));
    expect(byName.Filler?.washed).not.toBeNull();
    expect(byName.Sealer?.washed).toBeNull();
    expect(byName.Sealer?.zone).toBe(TOKYO);
    expect(today).toMatchObject({ washed: 1, total: 2 });
  });

  it("a washdown retracted by either sign is not a washdown: the replica's retracted_by, or a retract row naming it", () => {
    const at = NOW - HOUR;
    expect(
      machinesToday(input({ comments: [washdown("W1", "A1", at, {}, "someone")] })).rows[0]?.washed,
    ).toBeNull();
    // a retract row is a full copy of its target plus `retracts`; the target is then passed over
    const retract = washdown("W2", "A1", at, { retracts: "W1" });
    expect(
      machinesToday(input({ comments: [washdown("W1", "A1", at), retract] })).rows[0]?.washed,
    ).toBeNull();
    // a washdown of another machine, or a comment of another kind, does not count
    expect(
      machinesToday(
        input({
          comments: [
            washdown("W3", "A9", at),
            washdown("W4", "A1", at, { kind: "seen" }),
            washdown("W5", "A1", at, { entity: "request" }),
          ],
        }),
      ).rows[0]?.washed,
    ).toBeNull();
  });

  it("says how many Nos of the newest run are still open, and stops saying it when the remark leaves new, is deleted, or a later run answers Yes", () => {
    const base = {
      comments: [washdown("W1", "A1", NOW - 2 * HOUR)],
      inspections: [run("I1", "A1", NOW - 2 * HOUR, { guards: "R1" })],
    };
    expect(machinesToday(input({ ...base, requests: [remark("R1")] })).rows[0]).toMatchObject({
      left: 1,
    });
    // «Seen» does not end it: the remark is still new
    expect(machinesToday(input({ ...base, requests: [remark("R1", "new")] })).rows[0]?.left).toBe(
      1,
    );
    for (const status of ["fixed", "accepted", "declined", "merged"]) {
      expect(
        machinesToday(input({ ...base, requests: [remark("R1", status)] })).rows[0]?.left,
        status,
      ).toBe(0);
    }
    const gone = editable("request", "R1", {
      site_id: "S1",
      kind: "remark",
      status: "new",
      deleted_at: 1,
    });
    expect(machinesToday(input({ ...base, requests: [gone] })).rows[0]?.left).toBe(0);
    // a newer run that answers Yes ends it
    const yes = [...base.inspections, run("I2", "A1", NOW - HOUR)];
    expect(
      machinesToday(input({ ...base, inspections: yes, requests: [remark("R1")] })).rows[0]?.left,
    ).toBe(0);
    // a run retracted by either sign is passed over
    const retracted = [run("I1", "A1", NOW - 2 * HOUR, { guards: "R1" }, {}, "someone")];
    expect(
      machinesToday(input({ ...base, inspections: retracted, requests: [remark("R1")] })).rows[0]
        ?.left,
    ).toBe(0);
    const copy = run("I3", "A1", NOW - 2 * HOUR, { guards: "R1" }, { retracts: "I1" });
    expect(
      machinesToday(
        input({
          ...base,
          inspections: [...base.inspections, copy],
          requests: [remark("R1")],
        }),
      ).rows[0]?.left,
    ).toBe(0);
  });

  it("another machine's run is another machine's", () => {
    expect(
      machinesToday(
        input({
          assets: [machine("A1", "Filler"), machine("A2", "Capper")],
          inspections: [run("I1", "A2", NOW - HOUR, { guards: "R1" })],
          requests: [remark("R1")],
        }),
      ).rows.map((r) => [r.name, r.left]),
    ).toEqual([
      ["Capper", 1],
      ["Filler", 0],
    ]);
  });
});

describe("Check due beside a machine (contracts §172.4, §171)", () => {
  const moments = { moments: ["washdown_done"], since: 0 };
  const withCheck = (extra: Partial<MachinesTodayInput> = {}) =>
    input({
      assets: [machine("A1", "Filler", { check_procedure_id: "C1" })],
      procedures: [list(), check("C1", moments)],
      ...extra,
    });

  it("is on while the machine's check has an unanswered moment after a washdown", () => {
    const washed = [washdown("W1", "A1", NOW - 20 * MIN)];
    expect(machinesToday(withCheck()).rows[0]?.checkDue).toBe(false);
    expect(machinesToday(withCheck({ comments: washed })).rows[0]?.checkDue).toBe(true);
  });

  it("a check after the washdown clears it; a washdown run does not", () => {
    const comments = [washdown("W1", "A1", NOW - 20 * MIN)];
    const aCheck = appendRow("inspection", "I1", {
      site_id: "S1",
      asset_id: "A1",
      at: NOW - 10 * MIN,
      answers: [],
    });
    expect(machinesToday(withCheck({ comments, inspections: [aCheck] })).rows[0]?.checkDue).toBe(
      false,
    );
    expect(
      machinesToday(withCheck({ comments, inspections: [run("I2", "A1", NOW - 10 * MIN)] })).rows[0]
        ?.checkDue,
    ).toBe(true);
  });

  it("a machine whose check asks at no moment, or has none, is never due", () => {
    const comments = [washdown("W1", "A1", NOW - 20 * MIN)];
    expect(
      machinesToday(withCheck({ comments, procedures: [list(), check("C1", null)] })).rows[0]
        ?.checkDue,
    ).toBe(false);
    expect(
      machinesToday(
        withCheck({
          comments,
          procedures: [list(), check("C1", { moments: ["shift_start"], since: 0 })],
        }),
      ).rows[0]?.checkDue,
    ).toBe(false);
    expect(machinesToday(input({ comments })).rows[0]?.checkDue).toBe(false);
  });
});

describe("the order and the counts (contracts §172.4)", () => {
  it("not washed first, then something left, then washed, each by name", () => {
    const assets = [
      machine("A1", "Zeta"),
      machine("A2", "Alpha"),
      machine("A3", "Mu"),
      machine("A4", "Beta"),
      machine("A5", "Kappa"),
    ];
    const comments = [
      washdown("W1", "A1", NOW - HOUR), // Zeta: washed
      washdown("W2", "A2", NOW - HOUR), // Alpha: washed
      washdown("W3", "A3", NOW - HOUR), // Mu: washed, a No left
    ];
    const today = machinesToday(
      input({
        assets,
        comments,
        inspections: [run("I1", "A3", NOW - HOUR, { guards: "R1" })],
        requests: [remark("R1")],
      }),
    );
    expect(today.rows.map((r) => r.name)).toEqual(["Beta", "Kappa", "Mu", "Alpha", "Zeta"]);
    expect(today).toMatchObject({ washed: 3, total: 5 });
  });

  it("a machine not washed today with a No still open from an earlier day is Not washed and says what is left", () => {
    const today = machinesToday(
      input({
        comments: [washdown("W1", "A1", NOW - 30 * HOUR)],
        inspections: [run("I1", "A1", NOW - 30 * HOUR, { guards: "R1" })],
        requests: [remark("R1")],
      }),
    );
    expect(today.rows[0]).toMatchObject({ washed: null, left: 1 });
    expect(today.washed).toBe(0);
  });
});

describe("which teams are a crew (contracts §172.2)", () => {
  it("kind washdown, exactly; a kind this build does not know is a plain team", () => {
    expect(isWashdownCrew(team("T1"))).toBe(true);
    expect(isWashdownCrew(team("T2", { kind: null }))).toBe(false);
    expect(isWashdownCrew(team("T3", { kind: "rinse" }))).toBe(false);
    expect(team("T3", { kind: "rinse" }).kind).toBe("rinse");
    expect(team("T4", { kind: undefined }).kind).toBeNull();
  });

  it("a person's crews are the live washdown teams they are a member of", () => {
    const teams = [
      team("T1"),
      team("T2", { member_ids: ["olga"] }), // not a member
      team("T3", { kind: null }), // a plain team
      team("T4", { deleted_at: 1 }), // deleted
      team("T5", { kind: "rinse" }), // an unknown kind
    ];
    expect(crewsOf(teams, "wes").map((t) => t.id)).toEqual(["T1"]);
    expect(crewsOf(teams, "olga").map((t) => t.id)).toEqual(["T2"]);
    expect(crewsOf(teams, "nobody")).toEqual([]);
    expect(crewsOf(teams, null)).toEqual([]);
  });

  it("a crew covers its own site and an org-wide crew every site", () => {
    expect(crewsCoverSite([team("T1")], "S1")).toBe(true);
    expect(crewsCoverSite([team("T1")], "S2")).toBe(false);
    expect(crewsCoverSite([team("T1", { site_id: null })], "S2")).toBe(true);
    expect(crewsCoverSite([], "S1")).toBe(false);
  });
});
