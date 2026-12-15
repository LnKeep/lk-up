// «Check due» on a phone as pure functions (contracts §171): which rows of the replica the reader gets
// — the machine's check and its moments, the site's live shifts and zone, the machine's own stops, its
// live washdowns and live checks (retracted by either sign) — and what it makes of them; who may record
// a washdown.

import type { Actor } from "@lkup/schema";
import type { AppendRow, EditableState, EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  asksWashdown,
  checkShiftsOf,
  dueKindsText,
  liveWashdowns,
  type MachineDueInput,
  machineDue,
  mayWashdown,
  washdownTimes,
} from "./check-due.ts";
import { downtimeFromFields } from "./downtime.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const utc = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);
const NOW = utc("2026-10-21 09:00");

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function row(
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  retracted_by: string | null = null,
): AppendRow {
  return {
    cls: "row",
    entity,
    entity_id: id,
    op_id: id,
    hlc: "h",
    actor_id: "P",
    fields,
    retracted_by,
  };
}

const ITEMS = [{ id: "g", label: "Guard intact?", kind: "pass_fail" }];

function procedure(extra: Record<string, unknown> = {}, id = "PR"): EditableState {
  return rec("procedure", id, {
    site_id: "S1",
    title: "Start-up check",
    checklist: { version: 1, items: ITEMS },
    active: true,
    operator_check: true,
    ...extra,
  });
}

const press = (extra: Record<string, unknown> = {}) =>
  rec("asset", "M", { site_id: "S1", name: "Press 4", check_procedure_id: "PR", ...extra });

const wash = (
  id: string,
  at: number,
  extra: Record<string, unknown> = {},
  by: string | null = null,
) =>
  row(
    "comment",
    id,
    {
      entity: "asset",
      entity_id: "M",
      body: "Washdown done",
      kind: "washdown",
      by: "OLG",
      at,
      ...extra,
    },
    by,
  );

const check = (
  id: string,
  at: number,
  extra: Record<string, unknown> = {},
  by: string | null = null,
) =>
  row(
    "inspection",
    id,
    {
      asset_id: "M",
      site_id: "S1",
      title: "Another check",
      at,
      answers: [{ item_id: "g", label: "Guard", kind: "pass_fail", pass: true }],
      ...extra,
    },
    by,
  );

const stop = (id: string, startedAt: number, endedAt: number | null, extra = {}) =>
  downtimeFromFields(id, { asset_id: "M", started_at: startedAt, ended_at: endedAt, ...extra });

function input(over: Partial<MachineDueInput> = {}): MachineDueInput {
  return {
    asset: press(),
    assetId: "M",
    siteId: "S1",
    zone: "UTC",
    procedures: [procedure({ check_when: { moments: ["washdown_done"], since: 0 } })],
    shifts: [],
    stops: [],
    comments: [],
    inspections: [],
    now: NOW,
    ...over,
  };
}

describe("what the reader is given", () => {
  it("no check, an unflagged or inactive procedure, or no moments: nothing is asked and no washdown is offered", () => {
    const bare = { check: null, asksWashdown: false, due: null };
    expect(machineDue(input({ asset: undefined }))).toEqual(bare);
    expect(machineDue(input({ asset: press({ check_procedure_id: null }) }))).toEqual(bare);
    expect(machineDue(input({ procedures: [procedure({ operator_check: false })] }))).toEqual(bare);
    expect(machineDue(input({ procedures: [procedure({ active: false })] }))).toEqual(bare);
    // a check without moments: the check exists, nothing is asked
    const none = machineDue(input({ procedures: [procedure()] }));
    expect(none.check?.title).toBe("Start-up check");
    expect(none).toMatchObject({ asksWashdown: false, due: null });
  });

  it("the machine's check carries its moments; a washdown is offered only where the moment is on", () => {
    const asks = machineDue(input());
    expect(asks.check?.when).toEqual({ moments: ["washdown_done"], since: 0 });
    expect(asks.asksWashdown).toBe(true);
    const other = machineDue(
      input({ procedures: [procedure({ check_when: { moments: ["after_stop"], since: 0 } })] }),
    );
    expect(other.asksWashdown).toBe(false);
    expect(asksWashdown(null)).toBe(false);
  });

  it("a washdown comment is due until a check; a retracted one — by either sign — asks nothing", () => {
    const comments = [wash("W1", NOW - 30 * MIN)];
    const due = machineDue(input({ comments }));
    expect(due.due?.kinds).toEqual(["washdown_done"]);
    expect(due.due?.since).toBe(NOW - 30 * MIN);
    expect(
      dueKindsText(due.due as NonNullable<typeof due.due>, {
        shift_start: "shift start",
        shift_end: "shift end",
        washdown_done: "after washdown",
        after_stop: "after a stop",
      }),
    ).toBe("after washdown");
    // the replica marks it …
    expect(machineDue(input({ comments: [wash("W1", NOW - 30 * MIN, {}, "R")] })).due).toBeNull();
    // … or only a retract row says so (the I.7a persistence gotcha)
    expect(
      machineDue(
        input({
          comments: [wash("W1", NOW - 30 * MIN), wash("R1", NOW - 29 * MIN, { retracts: "W1" })],
        }),
      ).due,
    ).toBeNull();
    // another machine's washdown and a plain comment are none
    expect(
      machineDue(
        input({
          comments: [
            wash("W2", NOW - 30 * MIN, { entity_id: "X" }),
            row("comment", "N1", { entity: "asset", entity_id: "M", body: "Noisy", at: NOW - MIN }),
            wash("W3", NOW - 30 * MIN, { entity: "request" }),
          ],
        }),
      ).due,
    ).toBeNull();
  });

  it("a live check of the machine — by any procedure — answers it; a taken-back check does not", () => {
    const comments = [wash("W1", NOW - 30 * MIN)];
    expect(
      machineDue(input({ comments, inspections: [check("C1", NOW - 10 * MIN)] })).due,
    ).toBeNull();
    // a check before the washdown does not
    expect(
      machineDue(input({ comments, inspections: [check("C0", NOW - 40 * MIN)] })).due?.kinds,
    ).toEqual(["washdown_done"]);
    // taken back, by the mark or by a retract row alone
    expect(
      machineDue(input({ comments, inspections: [check("C1", NOW - 10 * MIN, {}, "R")] })).due
        ?.kinds,
    ).toEqual(["washdown_done"]);
    expect(
      machineDue(
        input({
          comments,
          inspections: [
            check("C1", NOW - 10 * MIN),
            check("R2", NOW - 9 * MIN, { retracts: "C1" }),
          ],
        }),
      ).due?.kinds,
    ).toEqual(["washdown_done"]);
    // another machine's check
    expect(
      machineDue(input({ comments, inspections: [check("C3", NOW - 10 * MIN, { asset_id: "X" })] }))
        .due?.kinds,
    ).toEqual(["washdown_done"]);
  });

  it("a washdown run answers no moment (contracts §172.1 c): the check after a washdown is a check, not the run beside it", () => {
    // the washdown at 30 min ago with its run 1 ms before it, as Done writes them, and a run after it
    const comments = [wash("W1", NOW - 30 * MIN)];
    const run = (id: string, at: number) => check(id, at, { kind: "washdown", title: "Washdown" });
    const runs = [run("RUN1", NOW - 30 * MIN - 1), run("RUN2", NOW - 10 * MIN)];
    const open = machineDue(input({ comments, inspections: runs }));
    expect(open.due?.kinds).toEqual(["washdown_done"]);
    expect(open.due?.since).toBe(NOW - 30 * MIN);
    // a real check after the washdown clears it, with the runs beside it
    expect(
      machineDue(input({ comments, inspections: [...runs, check("C1", NOW - 5 * MIN)] })).due,
    ).toBeNull();
    // and with no washdown at all a run is no check for a shift start either
    const shift = [
      rec("shift", "SH", { site_id: "S1", starts: "08:00", ends: "16:00", days: [3] }),
    ];
    const shiftInput = input({
      procedures: [procedure({ check_when: { moments: ["shift_start"], since: 0 } })],
      shifts: shift,
    });
    expect(
      machineDue({ ...shiftInput, inspections: [run("RUN3", NOW - 30 * MIN)] }).due?.kinds,
    ).toEqual(["shift_start"]);
    expect(
      machineDue({ ...shiftInput, inspections: [check("C2", NOW - 30 * MIN)] }).due,
    ).toBeNull();
  });

  it("the shifts of the machine's site: shift start and end in the site's zone; another site's, a deleted and a malformed shift are left out", () => {
    const shift = (id: string, extra: Record<string, unknown> = {}) =>
      rec("shift", id, {
        site_id: "S1",
        name: id,
        starts: "07:00",
        ends: "15:00",
        days: [1, 2, 3, 4, 5, 6, 7],
        ...extra,
      });
    const shifts = [
      shift("DAY"),
      shift("OTHER", { site_id: "S2", starts: "08:30" }),
      shift("GONE", { deleted_at: 1, starts: "08:00" }),
      shift("BAD", { days: [] }),
      shift("WORSE", { starts: "7am" }),
    ];
    expect(checkShiftsOf(shifts, "S1")).toEqual([
      { starts: "07:00", ends: "15:00", days: [1, 2, 3, 4, 5, 6, 7] },
    ]);
    const asks = procedure({ check_when: { moments: ["shift_start", "shift_end"], since: 0 } });
    // 09:00 UTC on a Wednesday: this morning's shift start is due; the end is hours off
    const morning = machineDue(input({ procedures: [asks], shifts, now: utc("2026-10-21 09:00") }));
    expect(morning.due?.kinds).toEqual(["shift_end", "shift_start"]);
    // …the same instant is 02:00 in Los Angeles: the day shift has not started there (yesterday's did)
    const la = machineDue(
      input({
        procedures: [asks],
        shifts,
        zone: "America/Los_Angeles",
        now: utc("2026-10-21 09:00"),
        inspections: [check("C1", utc("2026-10-20 23:00"))],
      }),
    );
    expect(la.due).toBeNull();
    // a check made after the start clears the morning
    expect(
      machineDue(
        input({
          procedures: [asks],
          shifts,
          inspections: [check("C2", utc("2026-10-21 08:00"))],
        }),
      ).due,
    ).toBeNull();
  });

  it("the machine's own stops: a long one ended is asked after, a short one or a part's is not; a retired or down machine is never asked", () => {
    const asks = procedure({ check_when: { moments: ["after_stop"], since: 0 } });
    const long = stop("D1", NOW - 50 * MIN, NOW - 5 * MIN);
    expect(machineDue(input({ procedures: [asks], stops: [long] })).due?.kinds).toEqual([
      "after_stop",
    ]);
    const short = stop("D2", NOW - 20 * MIN, NOW - 10 * MIN);
    expect(machineDue(input({ procedures: [asks], stops: [short] })).due).toBeNull();
    const part = downtimeFromFields("D3", {
      asset_id: "P1",
      started_at: NOW - 50 * MIN,
      ended_at: NOW - 5 * MIN,
    });
    expect(machineDue(input({ procedures: [asks], stops: [part] })).due).toBeNull();
    // a stop that still lasts holds everything back
    const ongoing = stop("D4", NOW - 5 * MIN, null);
    expect(machineDue(input({ procedures: [asks], stops: [long, ongoing] })).due).toBeNull();
    // retired and down
    for (const status of ["retired", "down"]) {
      expect(
        machineDue(input({ asset: press({ status }), procedures: [asks], stops: [long] })).due,
      ).toBeNull();
    }
    expect(
      machineDue(input({ asset: press({ status: "degraded" }), procedures: [asks], stops: [long] }))
        .due,
    ).not.toBeNull();
  });
});

describe("washdown rows", () => {
  const states: EntityState[] = [
    wash("W1", 300),
    wash("W2", 100),
    wash("W3", 200, {}, "R"),
    wash("W4", 400),
    wash("R4", 401, { retracts: "W4" }),
    wash("WX", 500, { entity_id: "X" }),
    wash("WN", Number.NaN),
  ];
  it("live ones, oldest first, per machine", () => {
    expect(liveWashdowns(states, (id) => id === "M").map((r) => r.entity_id)).toEqual(["W2", "W1"]);
    expect(washdownTimes(states, "M")).toEqual([100, 300]);
    expect(washdownTimes(states, "X")).toEqual([500]);
    expect(washdownTimes([], "M")).toEqual([]);
  });
});

describe("who may record a washdown (the matrix)", () => {
  const asset = rec("asset", "M", { site_id: "S1", name: "Press 4" });
  const actor = (role: Actor["role"]): Actor => ({ person_id: "P1", role, site_ids: ["S1"] });
  it("every role of the site but a viewer, as themselves", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      expect(mayWashdown(actor(role), "P1", asset), role).toBe(true);
    }
    expect(mayWashdown(actor("viewer"), "P1", asset)).toBe(false);
    expect(mayWashdown(actor("operator"), null, asset)).toBe(false);
    expect(mayWashdown(null, "P1", asset)).toBe(false);
    expect(mayWashdown(actor("operator"), "P1", undefined)).toBe(false);
    // not on a machine of a site the person does not hold
    expect(
      mayWashdown(actor("operator"), "P1", rec("asset", "Y", { site_id: "S2", name: "Capper" })),
    ).toBe(false);
  });
});

describe("hours", () => {
  it("fixtures are in the look-back (a sanity check of the test clock)", () => {
    expect(NOW - 30 * MIN).toBeGreaterThan(NOW - 7 * 24 * HOUR);
  });
});
