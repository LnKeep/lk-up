// «Today on the floor» (contracts §169.1, §170.5): the remarks sent, seen and fixed, the quick fixes
// with their minutes and the operators' checks, from the replica — the site's day in the site's zone,
// floor-only remarks left out, a retracted check not counted by either sign of it.

import type { EditableState, EntityState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { downtimeFromFields } from "./downtime.ts";
import { floorToday, isQuickFixState } from "./floor-today.ts";

const HOUR = 3_600_000;
// 2026-10-22 18:00 in Los Angeles (PDT) = 2026-10-23 01:00 UTC.
const NOW = Date.UTC(2026, 9, 23, 1, 0);
const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const zoneOf = (site: string) => (site === "S2" ? TOKYO : LA);

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} } as EditableState;
}

const remark = (id: string, created_at: number, extra: Record<string, unknown> = {}) =>
  editable("request", id, { site_id: "S1", kind: "remark", status: "new", created_at, ...extra });

function comment(
  id: string,
  requestId: string,
  kind: "seen" | "fixed",
  at: number,
  retracted_by: string | null = null,
  extra: Record<string, unknown> = {},
): EntityState {
  return {
    cls: "row",
    entity: "comment",
    entity_id: id,
    op_id: id,
    hlc: String(at),
    actor_id: "tom",
    fields: { entity: "request", entity_id: requestId, kind, body: kind, by: "tom", at, ...extra },
    retracted_by,
  } as EntityState;
}

function labour(
  id: string,
  workOrder: string,
  minutes: number,
  retracted_by: string | null = null,
) {
  return {
    cls: "row",
    entity: "labor_entry",
    entity_id: id,
    op_id: id,
    hlc: "1",
    actor_id: "tom",
    fields: { work_order_id: workOrder, minutes, at: NOW - HOUR },
    retracted_by,
  } as EntityState;
}

const quick = (id: string, closed_at: number, extra: Record<string, unknown> = {}) =>
  editable("work_order", id, {
    site_id: "S1",
    type: "corrective",
    status: "done",
    quick_fix: true,
    closed_at,
    ...extra,
  });

/** An operator's check (contracts §170.2): `no` of its answers are a No, the rest Yes. */
function check(
  id: string,
  at: number,
  no: number,
  extra: {
    site?: string;
    retracted_by?: string | null;
    retracts?: string;
    /** `washdown` makes it a run of a washdown checklist (contracts §172.2). */
    kind?: string;
  } = {},
): EntityState {
  const answers = [
    ...Array.from({ length: no }, (_, i) => ({ item_id: `n${i}`, pass: false })),
    { item_id: "y", pass: true },
  ];
  return {
    cls: "row",
    entity: "inspection",
    entity_id: id,
    op_id: id,
    hlc: String(at),
    actor_id: "olga",
    fields: {
      site_id: extra.site ?? "S1",
      asset_id: "A1",
      answers,
      at,
      ...(extra.retracts ? { retracts: extra.retracts } : {}),
      ...(extra.kind ? { kind: extra.kind } : {}),
    },
    retracted_by: extra.retracted_by ?? null,
  } as EntityState;
}

const none = {
  requests: [],
  comments: [],
  workOrders: [],
  labor: [],
  inspections: [],
  assets: [],
  procedures: [],
  shifts: [],
  stops: [],
  now: NOW,
  zoneOf,
};

describe("floorToday (contracts §169.1)", () => {
  it("counts the remarks sent today in the site's zone, not the UTC day", () => {
    // 18:00 in Los Angeles: the site's day began at 07:00 UTC; a remark at 06:59 UTC is yesterday's
    const start = Date.UTC(2026, 9, 22, 7, 0);
    const requests = [
      remark("a", start),
      remark("b", NOW - HOUR),
      remark("c", start - 1),
      remark("gone", NOW - HOUR, { deleted_at: NOW }),
      editable("request", "plain", { site_id: "S1", status: "new", created_at: NOW - HOUR }),
    ];
    expect(floorToday({ ...none, requests }).sent).toBe(2);
    // the same instant is already the 23rd in Tokyo: 08:00 UTC on the 22nd is yesterday's there,
    // 16:00 UTC (01:00 on the 23rd) is today's
    const tokyo = [
      remark("t1", start + HOUR, { site_id: "S2" }),
      remark("t2", Date.UTC(2026, 9, 22, 16, 0), { site_id: "S2" }),
    ];
    expect(floorToday({ ...none, requests: tokyo }).sent).toBe(1);
  });

  it("leaves floor-only remarks out of all three counts, answers included", () => {
    const requests = [
      remark("open", NOW - HOUR),
      remark("floor", NOW - HOUR, { floor_only: true }),
    ];
    const comments = [
      comment("s1", "open", "seen", NOW - HOUR / 2),
      comment("s2", "floor", "seen", NOW - HOUR / 2),
      comment("f2", "floor", "fixed", NOW - HOUR / 3),
    ];
    expect(floorToday({ ...none, requests, comments })).toMatchObject({
      sent: 1,
      seen: 1,
      fixed: 0,
    });
  });

  it("counts a remark as seen or fixed by its earliest live comment, once, today", () => {
    const requests = [
      remark("a", NOW - 40 * HOUR), // long ago
      remark("b", NOW - 3 * HOUR),
      remark("c", NOW - 2 * HOUR),
    ];
    const comments = [
      comment("a1", "a", "seen", NOW - 40 * HOUR), // first seen long ago ...
      comment("a2", "a", "seen", NOW - HOUR), // ... a second person today is not its first
      comment("b1", "b", "seen", NOW - HOUR),
      comment("b2", "b", "seen", NOW - HOUR / 2), // the same remark twice counts once
      comment("c1", "c", "seen", NOW - HOUR, "R"), // retracted: not seen
      comment("c2", "c", "fixed", NOW - HOUR / 2),
      comment("a3", "a", "fixed", NOW - 30 * 60_000),
      comment("x", "missing", "seen", NOW - HOUR), // a remark the device does not hold
      comment("ret", "b", "fixed", NOW - HOUR, null, { retracts: "f" }), // a retract row itself
    ];
    expect(floorToday({ ...none, requests, comments })).toMatchObject({
      sent: 2,
      seen: 1, // b
      fixed: 2, // c and a (fixed today although sent long ago)
    });
  });

  it("counts the quick fixes closed today and sums their live labour", () => {
    const workOrders = [
      quick("q1", NOW - HOUR),
      quick("q2", NOW - 2 * HOUR),
      quick("old", NOW - 30 * HOUR),
      quick("gone", NOW - HOUR, { deleted_at: NOW }),
      editable("work_order", "plain", {
        site_id: "S1",
        status: "done",
        closed_at: NOW - HOUR,
      }),
    ];
    const rows = [
      labour("l1", "q1", 15),
      labour("l2", "q2", 30),
      labour("l3", "q2", 60, "R"),
      labour("l4", "plain", 45),
      labour("l5", "old", 99),
    ];
    expect(floorToday({ ...none, workOrders, labor: rows })).toMatchObject({
      quickFixes: 2,
      quickFixMinutes: 45,
    });
    expect(floorToday(none)).toEqual({
      sent: 0,
      seen: 0,
      fixed: 0,
      quickFixes: 0,
      quickFixMinutes: 0,
      checks: 0,
      checksNo: 0,
      checksAsked: 0,
      checksOnTime: 0,
      checksMissed: 0,
      washdowns: 0,
      washdownsNo: 0,
    });
  });

  it("counts the checks run today in the site's zone and the No answers among them (contracts §170.5)", () => {
    const start = Date.UTC(2026, 9, 22, 7, 0);
    const inspections = [
      check("a", start, 0),
      check("b", NOW - HOUR, 2),
      check("c", NOW - 2 * HOUR, 1),
      // yesterday in Los Angeles, though today in UTC
      check("old", start - 1, 3),
      // another site's day: in Tokyo it is the 23rd at 01:00 UTC, and 00:00 UTC is today there too
      check("tokyo", NOW - HOUR, 1, { site: "S2" }),
    ];
    expect(floorToday({ ...none, inspections })).toMatchObject({ checks: 4, checksNo: 4 });
    // the same instant is the next day in Tokyo: the site's own zone decides, per check
    expect(
      floorToday({
        ...none,
        inspections: [check("t", Date.UTC(2026, 9, 22, 20, 0), 1, { site: "S2" })],
      }),
    ).toMatchObject({ checks: 1, checksNo: 1 });
    expect(
      floorToday({
        ...none,
        inspections: [check("t", Date.UTC(2026, 9, 22, 6, 0), 1, { site: "S2" })],
      }),
    ).toMatchObject({ checks: 0, checksNo: 0 });
  });

  it("leaves a retracted check out — whether the replica marks it or only the retract row says so", () => {
    const inspections = [
      check("marked", NOW - HOUR, 1, { retracted_by: "r1" }),
      check("r1", NOW - HOUR, 1, { retracts: "marked" }),
      // a node reopened on a database that missed the target's mark: only the retract row says so
      check("unmarked", NOW - HOUR, 2),
      check("r2", NOW - HOUR, 2, { retracts: "unmarked" }),
      check("live", NOW - HOUR, 1),
    ];
    expect(floorToday({ ...none, inspections })).toMatchObject({ checks: 1, checksNo: 1 });
  });

  it("Checks sees no washdown run (contracts §172.1 c): a run is neither a check done nor a No answer counted here", () => {
    const inspections = [
      check("c", NOW - HOUR, 1),
      check("run", NOW - HOUR, 3, { kind: "washdown" }),
      check("run2", NOW - 2 * HOUR, 0, { kind: "washdown" }),
    ];
    expect(floorToday({ ...none, inspections })).toMatchObject({ checks: 1, checksNo: 1 });
    expect(floorToday({ ...none, inspections: inspections.slice(1) })).toMatchObject({
      checks: 0,
      checksNo: 0,
    });
  });

  it("reads the quick-fix mark as true or 1", () => {
    expect(isQuickFixState(editable("work_order", "w", { quick_fix: true }))).toBe(true);
    expect(isQuickFixState(editable("work_order", "w", { quick_fix: 1 }))).toBe(true);
    expect(isQuickFixState(editable("work_order", "w", { quick_fix: false }))).toBe(false);
    expect(isQuickFixState(editable("work_order", "w", {}))).toBe(false);
  });
});

describe("floorToday: the checks asked by moment, on time and missed (contracts §171.5)", () => {
  const MIN = 60_000;
  const START = Date.UTC(2026, 9, 22, 7, 0); // the site's day began: 00:00 in Los Angeles
  const procedure = (id: string, site: string, moments: string[], extra = {}) =>
    editable("procedure", id, {
      site_id: site,
      title: "Start-up check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      active: true,
      operator_check: true,
      check_when: { moments, since: NOW - 10 * 24 * HOUR },
      ...extra,
    });
  const machine = (id: string, site: string, check: string | null, extra = {}) =>
    editable("asset", id, {
      site_id: site,
      name: id,
      status: "operational",
      check_procedure_id: check,
      ...extra,
    });
  const washdown = (
    id: string,
    at: number,
    asset = "A1",
    extra: { retracted_by?: string | null; retracts?: string } = {},
  ): EntityState =>
    ({
      cls: "row",
      entity: "comment",
      entity_id: id,
      op_id: id,
      hlc: String(at),
      actor_id: "olga",
      fields: {
        entity: "asset",
        entity_id: asset,
        kind: "washdown",
        body: "Washdown done",
        by: "olga",
        at,
        ...(extra.retracts ? { retracts: extra.retracts } : {}),
      },
      retracted_by: extra.retracted_by ?? null,
    }) as EntityState;
  const base = {
    ...none,
    assets: [machine("A1", "S1", "PR")],
    procedures: [procedure("PR", "S1", ["washdown_done"])],
  };
  const figures = (r: ReturnType<typeof floorToday>) => [
    r.checksAsked,
    r.checksOnTime,
    r.checksMissed,
  ];

  it("each of today's moments is asked once; a check inside its hour is on time, none after the hour is missed, an open hour is neither; yesterday's moment is not today's", () => {
    const comments = [
      washdown("w1", NOW - 5 * HOUR),
      washdown("w2", NOW - 3 * HOUR),
      washdown("w3", NOW - 30 * MIN),
      washdown("old", START - 1),
    ];
    const inspections = [check("c1", NOW - 5 * HOUR + 10 * MIN, 0)];
    expect(figures(floorToday({ ...base, comments, inspections }))).toEqual([3, 1, 1]);
    // nothing asked, nothing counted
    expect(figures(floorToday(base))).toEqual([0, 0, 0]);
  });

  it("a washdown run answers no moment: asked, missed, whatever runs sit beside it (contracts §172.1 c)", () => {
    const comments = [washdown("w1", NOW - 5 * HOUR), washdown("w2", NOW - 3 * HOUR)];
    // runs on both washdowns, within the hour — none is a check
    const runs = [
      check("r1", NOW - 5 * HOUR - 1, 0, { kind: "washdown" }),
      check("r2", NOW - 3 * HOUR + 10 * MIN, 1, { kind: "washdown" }),
    ];
    expect(figures(floorToday({ ...base, comments, inspections: runs }))).toEqual([2, 0, 2]);
    // a real check on the first one counts, and the run beside it does not make a second
    const withCheck = [...runs, check("c1", NOW - 5 * HOUR + 10 * MIN, 0)];
    expect(figures(floorToday({ ...base, comments, inspections: withCheck }))).toEqual([2, 1, 1]);
  });

  it("a late check does not undo a miss; a retracted washdown is not asked; a retracted check answers nothing, by either sign", () => {
    const late = floorToday({
      ...base,
      comments: [washdown("w", NOW - 5 * HOUR)],
      inspections: [check("late", NOW - 2 * HOUR, 0)],
    });
    expect(figures(late)).toEqual([1, 0, 1]);
    const comments = [
      washdown("w1", NOW - 5 * HOUR, "A1", { retracted_by: "x" }), // the replica marks it
      washdown("w2", NOW - 4 * HOUR), // only the retract row says so
      washdown("x2", NOW - 4 * HOUR, "A1", { retracts: "w2" }),
      washdown("w3", NOW - 3 * HOUR),
    ];
    expect(figures(floorToday({ ...base, comments }))).toEqual([1, 0, 1]);
    const inspections = [
      check("marked", NOW - 3 * HOUR + 5 * MIN, 0, { retracted_by: "r" }),
      check("unmarked", NOW - 3 * HOUR + 6 * MIN, 0),
      check("r2", NOW - 3 * HOUR + 7 * MIN, 0, { retracts: "unmarked" }),
    ];
    expect(
      figures(floorToday({ ...base, comments: [washdown("w", NOW - 3 * HOUR)], inspections })),
    ).toEqual([1, 0, 1]);
  });

  it("a machine's own site decides its day: the same instant is today at one site and yesterday at another", () => {
    // 2026-10-22 20:00 UTC is 05:00 on the 23rd in Tokyo (today there), 13:00 on the 22nd in Los Angeles;
    // 14:00 UTC is 23:00 on the 22nd in Tokyo (yesterday there), 07:00 on the 22nd in Los Angeles
    const comments = [
      washdown("t1", Date.UTC(2026, 9, 22, 20, 0), "A2"),
      washdown("t2", Date.UTC(2026, 9, 22, 14, 0), "A2"),
      washdown("l1", Date.UTC(2026, 9, 22, 14, 0), "A1"),
    ];
    const result = floorToday({
      ...base,
      assets: [machine("A1", "S1", "PR"), machine("A2", "S2", "PR2")],
      procedures: [
        procedure("PR", "S1", ["washdown_done"]),
        procedure("PR2", "S2", ["washdown_done"]),
      ],
      comments,
    });
    expect(figures(result)).toEqual([2, 0, 2]);
  });

  it("shift moments use the shifts of the machine's site; a site without shifts asks only the other moments", () => {
    const shift = editable("shift", "SH", {
      site_id: "S1",
      starts: "07:00",
      ends: "15:00",
      days: [1, 2, 3, 4, 5, 6, 7],
    });
    const asking = {
      ...base,
      procedures: [procedure("PR", "S1", ["shift_start", "washdown_done"])],
    };
    const noShifts = floorToday({ ...asking, comments: [washdown("w", NOW - 3 * HOUR)] });
    expect(figures(noShifts)).toEqual([1, 0, 1]);
    // today's start was 07:00 in Los Angeles (14:00 UTC); a check at 07:30 answers it, the washdown stays missed
    const shifts = [shift];
    const withShift = floorToday({
      ...asking,
      shifts,
      comments: [washdown("w", NOW - 3 * HOUR)],
      inspections: [check("c", Date.UTC(2026, 9, 22, 14, 30), 0)],
    });
    expect(figures(withShift)).toEqual([2, 1, 1]);
    // a shift of another site is not this machine's
    const other = editable("shift", "SH2", {
      site_id: "S2",
      starts: "07:00",
      ends: "15:00",
      days: [1, 2, 3, 4, 5, 6, 7],
    });
    expect(figures(floorToday({ ...asking, shifts: [other] }))).toEqual([0, 0, 0]);
  });

  it("a long stop asks at its end; a short one asks nothing", () => {
    const stop = (id: string, from: number, to: number) =>
      downtimeFromFields(id, {
        site_id: "S1",
        asset_id: "A1",
        started_at: from,
        ended_at: to,
        reason: "breakdown",
      });
    const asking = { ...base, procedures: [procedure("PR", "S1", ["after_stop"])] };
    const long = stop("D1", NOW - 8 * HOUR, NOW - 6 * HOUR);
    const short = stop("D2", NOW - 3 * HOUR, NOW - 3 * HOUR + 10 * MIN);
    expect(figures(floorToday({ ...asking, stops: [long, short] }))).toEqual([1, 0, 1]);
    expect(figures(floorToday({ ...asking, stops: [short] }))).toEqual([0, 0, 0]);
    // a check before the restart (the stop's last hour) is on time
    expect(
      figures(
        floorToday({
          ...asking,
          stops: [long],
          inspections: [check("c", NOW - 6 * HOUR - 20 * MIN, 0)],
        }),
      ),
    ).toEqual([1, 1, 0]);
  });

  it("a machine without a usable check, without a moment, retired or deleted, asks nothing", () => {
    const comments = [washdown("w", NOW - 3 * HOUR)];
    const cases = [
      { assets: [machine("A1", "S1", null)] },
      { assets: [machine("A1", "S1", "PR", { status: "retired" })] },
      { assets: [machine("A1", "S1", "PR", { deleted_at: NOW })] },
      { procedures: [procedure("PR", "S1", ["washdown_done"], { operator_check: false })] },
      { procedures: [procedure("PR", "S1", ["washdown_done"], { check_when: null })] },
      { procedures: [procedure("PR", "S1", ["washdown_done"], { active: false })] },
      { procedures: [procedure("PR", "S2", ["washdown_done"])] },
    ];
    for (const over of cases) {
      expect(
        figures(floorToday({ ...base, ...over, comments })),
        JSON.stringify(Object.keys(over)),
      ).toEqual([0, 0, 0]);
    }
  });
});

describe("floorToday: the washdowns of the day (contracts §172.4)", () => {
  const START = Date.UTC(2026, 9, 22, 7, 0); // the site's day began: 00:00 in Los Angeles
  const machine = (id: string, site: string, extra = {}) =>
    editable("asset", id, { site_id: site, name: id, status: "operational", ...extra });
  const washdown = (
    id: string,
    at: number,
    asset = "A1",
    extra: { retracted_by?: string | null; retracts?: string } = {},
  ): EntityState =>
    ({
      cls: "row",
      entity: "comment",
      entity_id: id,
      op_id: id,
      hlc: String(at),
      actor_id: "wes",
      fields: {
        entity: "asset",
        entity_id: asset,
        kind: "washdown",
        body: "Washdown done",
        by: "wes",
        at,
        ...(extra.retracts ? { retracts: extra.retracts } : {}),
      },
      retracted_by: extra.retracted_by ?? null,
    }) as EntityState;
  const base = { ...none, assets: [machine("A1", "S1"), machine("A2", "S2")] };
  const figures = (r: ReturnType<typeof floorToday>) => [r.washdowns, r.washdownsNo];

  it("counts the live washdown comments of today, each in its machine's site day, with a checklist or without", () => {
    const comments = [
      washdown("w1", NOW - 5 * HOUR),
      washdown("w2", NOW - 3 * HOUR),
      washdown("old", START - 1), // yesterday in Los Angeles
    ];
    expect(figures(floorToday({ ...base, comments }))).toEqual([2, 0]);
    // the same instant is today at one site and yesterday at another
    const at = NOW - 12 * HOUR; // 06:00 on the 22nd in Los Angeles, 22:00 on the 22nd in Tokyo
    expect(figures(floorToday({ ...base, comments: [washdown("a", at, "A1")] }))[0]).toBe(1);
    expect(figures(floorToday({ ...base, comments: [washdown("b", at, "A2")] }))[0]).toBe(0);
    // none, and a machine the phone does not hold or a deleted one, has no day to count in
    expect(figures(floorToday(base))).toEqual([0, 0]);
    expect(
      figures(
        floorToday({
          ...base,
          assets: [machine("A1", "S1", { deleted_at: NOW })],
          comments: [washdown("a", NOW - HOUR), washdown("b", NOW - HOUR, "A9")],
        }),
      ),
    ).toEqual([0, 0]);
  });

  it("counts the runs of today with at least one No as «with a No»; a run with all Yes, an old one or a check is not", () => {
    const inspections = [
      check("r1", NOW - 3 * HOUR, 2, { kind: "washdown" }), // two Nos: one run with a No
      check("r2", NOW - 2 * HOUR, 1, { kind: "washdown" }),
      check("r3", NOW - HOUR, 0, { kind: "washdown" }), // all Yes
      check("old", START - 1, 1, { kind: "washdown" }), // yesterday
      check("c", NOW - HOUR, 1), // a check is no run
    ];
    expect(figures(floorToday({ ...base, inspections }))).toEqual([0, 2]);
    // the run's site decides its day
    expect(
      figures(
        floorToday({
          ...base,
          inspections: [check("t", NOW - 12 * HOUR, 1, { kind: "washdown", site: "S2" })],
        }),
      )[1],
    ).toBe(0);
  });

  it("a washdown or a run retracted by either sign is not counted: the replica's retracted_by, or a retract row naming it", () => {
    const comments = [
      washdown("w1", NOW - 3 * HOUR),
      washdown("w2", NOW - 2 * HOUR, "A1", { retracted_by: "someone" }),
      washdown("w3", NOW - HOUR),
      washdown("w3r", NOW - HOUR, "A1", { retracts: "w3" }),
    ];
    expect(figures(floorToday({ ...base, comments }))[0]).toBe(1);
    const inspections = [
      check("r1", NOW - 3 * HOUR, 1, { kind: "washdown" }),
      check("r2", NOW - 2 * HOUR, 1, { kind: "washdown", retracted_by: "someone" }),
      check("r3", NOW - HOUR, 1, { kind: "washdown" }),
      check("r3r", NOW - HOUR, 1, { kind: "washdown", retracts: "r3" }),
    ];
    expect(figures(floorToday({ ...base, inspections }))[1]).toBe(1);
  });

  it("the Nos are remarks and count once: the remark is in «sent», the run only in «with a No», Checks sees neither", () => {
    const requests = [remark("R1", NOW - 3 * HOUR)];
    const comments = [washdown("w1", NOW - 3 * HOUR)];
    const inspections = [check("r1", NOW - 3 * HOUR, 1, { kind: "washdown" })];
    expect(floorToday({ ...base, requests, comments, inspections })).toMatchObject({
      sent: 1,
      washdowns: 1,
      washdownsNo: 1,
      checks: 0,
      checksNo: 0,
    });
  });
});
