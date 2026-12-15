// Technician load (contracts §81.2, tests of §81): the remaining estimate after the labour
// already logged, the Typical fallback and «without an estimate», the planned PM of a person's
// schedules, the site zones and the week's edges, the overdue rule, the capacity by day — and a
// property: moving a work order between people keeps the sum of their loads; the day's capacity
// through `capacityOn` with a roster (contracts §88.1).

import { makeRoster, similarEstimate } from "@lkup/schema";
import type { AppendRow, EditableState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  hoursOf,
  type LoadRows,
  type LoadWo,
  loadLevel,
  loadRows,
  personLoad,
  remainingOf,
  typicalIndex,
} from "./load.ts";
import { endOfDayMs } from "./wo-form.ts";

const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const SITE_TOKYO = "01JAAAAAAAAAAAAAAAAAAAAAA2";
const TOM = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const ANN = "01JDDDDDDDDDDDDDDDDDDDDDDD";
const ASSET = "01JGGGGGGGGGGGGGGGGGGGGGGG";
const PM = "01JFFFFFFFFFFFFFFFFFFFFFFF";
/** Wednesday 2026-10-07, 09:00 in Los Angeles. */
const NOW = Date.UTC(2026, 9, 7, 16, 0);
const WEEK = "2026-10-05";
const zoneOf = (site: string) => (site === SITE_TOKYO ? TOKYO : LA);

function end(day: string, zone = LA): number {
  const ms = endOfDayMs(day, zone);
  if (ms === null) throw new Error(day);
  return ms;
}

function lwo(id: string, extra: Partial<LoadWo> = {}): LoadWo {
  return {
    id,
    assignee_id: TOM,
    status: "open",
    due_at: end("2026-10-06"),
    site_id: SITE,
    estimate_min: null,
    logged_min: 0,
    typical_min: null,
    ...extra,
  };
}

function rows(workOrders: LoadWo[], extra: Partial<LoadRows> = {}): LoadRows {
  return { workOrders, occurrences: [], zoneOf, now: NOW, settings: null, ...extra };
}

const tom = { id: TOM, weekly_capacity_min: null };

describe("the remaining estimate (contracts §81.2)", () => {
  it("is the estimate less the labour logged, never below zero; Typical when no estimate", () => {
    expect(remainingOf(240, null, 60)).toEqual({ minutes: 180, basis: "estimate" });
    expect(remainingOf(240, 90, 300)).toEqual({ minutes: 0, basis: "estimate" });
    expect(remainingOf(null, 90, 30)).toEqual({ minutes: 60, basis: "typical" });
    expect(remainingOf(null, null, 30)).toEqual({ minutes: 0, basis: "none" });
  });

  it("sums the person's open, in progress and on hold work orders due in the week, by day", () => {
    const load = personLoad(
      tom,
      WEEK,
      LA,
      rows([
        lwo("a", { estimate_min: 240, logged_min: 60 }), // Tue: 180
        lwo("b", { estimate_min: 120, status: "in_progress", due_at: end("2026-10-08") }), // Thu
        lwo("c", { estimate_min: 60, status: "on_hold", due_at: end("2026-10-08") }), // Thu
        lwo("d", { estimate_min: 600, status: "done" }),
        lwo("e", { estimate_min: 600, status: "closed" }),
        lwo("f", { estimate_min: 600, assignee_id: ANN }),
        lwo("g", { estimate_min: 600, assignee_id: null }),
        lwo("h", { estimate_min: 600, due_at: null }),
        lwo("i", { typical_min: 90 }), // Tue: typical
        lwo("j"), // Tue: without an estimate
        lwo("k", { estimate_min: 600, due_at: end("2026-10-12") }), // next week
      ]),
    );
    expect(load.minutes).toBe(180 + 120 + 60 + 90);
    expect(load.week_start).toBe(WEEK);
    expect(load.days.map((d) => d.minutes)).toEqual([0, 270, 0, 180, 0, 0, 0]);
    expect(load.typical).toBe(1);
    expect(load.no_estimate).toBe(1);
    expect(load.no_estimate_ids).toEqual(["j"]);
    expect(load.items.map((i) => i.id).sort()).toEqual(["a", "b", "c", "i", "j"]);
    // any day of the week names the same week
    expect(personLoad(tom, "2026-10-11", LA, rows([lwo("a", { estimate_min: 60 })])).minutes).toBe(
      60,
    );
  });
});

describe("zones, week edges and overdue work (contracts §81.2)", () => {
  it("a work order sits on the day its site's zone gives it", () => {
    // Sunday 23:59 in Los Angeles is Monday in UTC: it loads the Los Angeles week ending Sunday
    const sunday = end("2026-10-11");
    const late = lwo("s", { estimate_min: 60, due_at: sunday });
    expect(personLoad(tom, WEEK, LA, rows([late])).days[6]).toMatchObject({
      day: "2026-10-11",
      minutes: 60,
    });
    expect(personLoad(tom, "2026-10-12", LA, rows([late])).minutes).toBe(0);
    // the same instant at a Tokyo site is Monday 12th there
    const tokyo = lwo("t", { estimate_min: 60, due_at: sunday, site_id: SITE_TOKYO });
    expect(personLoad(tom, WEEK, LA, rows([tokyo])).minutes).toBe(0);
    expect(personLoad(tom, "2026-10-12", LA, rows([tokyo])).days[0]?.minutes).toBe(60);
  });

  it("open work due before the current week loads today, in the current week only", () => {
    const old = lwo("o", { estimate_min: 60, due_at: end("2026-09-30") });
    const thisWeek = personLoad(tom, WEEK, LA, rows([old]));
    expect(thisWeek.days.find((d) => d.day === "2026-10-07")?.minutes).toBe(60);
    expect(personLoad(tom, "2026-09-28", LA, rows([old])).minutes).toBe(0);
    expect(personLoad(tom, "2026-10-12", LA, rows([old])).minutes).toBe(0);
    // due earlier this week (Monday) stays on Monday
    const monday = lwo("m", { estimate_min: 30, due_at: end("2026-10-05") });
    expect(personLoad(tom, WEEK, LA, rows([monday])).days[0]?.minutes).toBe(30);
  });
});

describe("capacity (contracts §81.1)", () => {
  it("the person's hours or the organization's, shared by the working days", () => {
    const load = personLoad(tom, WEEK, LA, rows([]));
    expect(load.capacity_min).toBe(2400);
    expect(load.days.map((d) => d.capacity_min)).toEqual([480, 480, 480, 480, 480, 0, 0]);
    const ten = personLoad({ id: TOM, weekly_capacity_min: 600 }, WEEK, LA, rows([]));
    expect(ten.capacity_min).toBe(600);
    expect(ten.days[0]?.capacity_min).toBe(120);
    const six = personLoad(
      tom,
      WEEK,
      LA,
      rows([], { settings: { weekly_capacity_hours: 30, work_days: [1, 2, 3, 4, 5, 6] } }),
    );
    expect(six.capacity_min).toBe(1800);
    expect(six.days.map((d) => d.capacity_min)).toEqual([300, 300, 300, 300, 300, 300, 0]);
  });

  it("contracts §88.1: a roster line in force makes the day its shift's real length (a night across the clock change too), 0 on a day off", () => {
    const roster = makeRoster(
      [
        {
          id: "N",
          fields: { site_id: SITE, starts: "22:00", ends: "06:00", days: [1, 2, 3, 4, 6] },
        },
      ],
      [
        {
          id: "L",
          fields: { person_id: TOM, shift_id: "N", from_date: "2026-10-27", to_date: null },
        },
      ],
      zoneOf,
    );
    // the week of the clock change in Los Angeles (Sunday 1 November): Saturday's night is 9 h
    const load = personLoad(tom, "2026-10-26", LA, rows([], { roster }));
    expect(load.days.map((d) => d.capacity_min)).toEqual([480, 480, 480, 480, 0, 540, 0]);
    expect(load.days.map((d) => d.basis)).toEqual([
      "week",
      "shift",
      "shift",
      "shift",
      "day_off",
      "shift",
      "day_off",
    ]);
    expect(load.capacity_min).toBe(480 * 4 + 540);
    // a week the line is not in force: §81's hours exactly, every day `week`
    const before = personLoad(tom, "2026-10-19", LA, rows([], { roster }));
    expect(before.capacity_min).toBe(2400);
    expect(before.days.every((d) => d.basis === "week")).toBe(true);
    // Ann has no line: the roster changes nothing for her
    const ann = { id: ANN, weekly_capacity_min: 600 };
    expect(personLoad(ann, "2026-10-26", LA, rows([], { roster }))).toEqual(
      personLoad(ann, "2026-10-26", LA, rows([])),
    );
  });

  it("property: an empty roster leaves the load exactly as §81 computed it (no golden moves)", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 10_080 }), { nil: null }),
        fc.subarray([1, 2, 3, 4, 5, 6, 7], { minLength: 1 }),
        fc.integer({ min: -10, max: 10 }),
        (weekly, workDays, shift) => {
          const person = { id: TOM, weekly_capacity_min: weekly };
          const week = new Date(Date.UTC(2026, 9, 5 + 7 * shift)).toISOString().slice(0, 10);
          const settings = { work_days: workDays };
          const plain = personLoad(person, week, LA, rows([lwo("a")], { settings }));
          const withEmpty = personLoad(
            person,
            week,
            LA,
            rows([lwo("a")], { settings, roster: makeRoster([], [], zoneOf) }),
          );
          expect(withEmpty).toEqual(plain);
          expect(plain.capacity_min).toBe(weekly ?? 2400);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("levels: over 100 % over, 80–100 % high", () => {
    expect(loadLevel(720, 600)).toBe("over");
    expect(loadLevel(600, 600)).toBe("high");
    expect(loadLevel(480, 600)).toBe("high");
    expect(loadLevel(479, 600)).toBe("ok");
    expect(loadLevel(10, 0)).toBe("over");
    expect(loadLevel(0, 0)).toBe("ok");
    expect(hoursOf(750)).toBe(12.5);
    expect(hoursOf(180)).toBe(3);
  });
});

// ----- the rows from the replica: labour, Typical and the planned PM -----

function wo(id: string, fields: Record<string, unknown>): EditableState {
  return {
    cls: "editable",
    entity: "work_order",
    entity_id: id,
    fields: { site_id: SITE, title: id, status: "open", type: "corrective", ...fields },
    _clocks: {},
  };
}

function labor(id: string, workOrderId: string, minutes: number): AppendRow {
  return {
    cls: "row",
    entity: "labor_entry",
    entity_id: id,
    op_id: id,
    hlc: id,
    actor_id: TOM,
    fields: { work_order_id: workOrderId, minutes, at: 1 },
    retracted_by: null,
  };
}

const SOURCE = {
  assets: [] as EditableState[],
  schedules: [] as EditableState[],
  readingsOf: () => [],
  zoneOf,
  sites: null,
  from: "2026-10-05",
  to: "2026-11-01",
  now: NOW,
  settings: null,
};

describe("loadRows (contracts §81.2)", () => {
  it("labour logged, the Typical of similar done work and «without an estimate»", () => {
    const done = (id: string, closed: number) =>
      wo(id, { status: "done", closed_at: closed, asset_id: ASSET, assignee_id: ANN });
    const workOrders = [
      done("D1", 1),
      done("D2", 2),
      done("D3", 3),
      wo("W1", { assignee_id: TOM, due_at: end("2026-10-06"), estimate_min: 240 }),
      wo("W2", { assignee_id: TOM, due_at: end("2026-10-06"), asset_id: ASSET }),
      wo("W3", { assignee_id: TOM, due_at: end("2026-10-06") }),
    ];
    const laborRows = [
      labor("l1", "D1", 60),
      labor("l2", "D2", 90),
      labor("l3", "D3", 120),
      labor("l4", "W1", 60),
      labor("l5", "W2", 30),
    ];
    const r = loadRows({ ...SOURCE, workOrders, laborRows });
    expect(r.workOrders.map((w) => w.id)).toEqual(["W1", "W2", "W3"]);
    expect(r.workOrders.find((w) => w.id === "W1")).toMatchObject({
      logged_min: 60,
      typical_min: null,
    });
    // same asset and type: (60 + 90 + 120) / 3
    expect(r.workOrders.find((w) => w.id === "W2")?.typical_min).toBe(90);
    expect(r.workOrders.find((w) => w.id === "W3")?.typical_min).toBeNull();
    const load = personLoad(tom, WEEK, LA, r);
    expect(load.minutes).toBe(180 + 60);
    expect(load.typical).toBe(1);
    expect(load.no_estimate_ids).toEqual(["W3"]);
  });

  it("the planned PM of schedules assigned to the person: their estimate, else the schedule's Typical", () => {
    const schedule = (id: string, extra: Record<string, unknown>): EditableState => ({
      cls: "editable",
      entity: "pm_schedule",
      entity_id: id,
      fields: {
        site_id: SITE,
        title: id,
        asset_id: null,
        assignee_id: TOM,
        priority: "medium",
        interval_count: 1,
        interval_unit: "week",
        start_at: end("2026-10-06"),
        mode: "fixed",
        lead_days: 0,
        active: true,
        ...extra,
      },
      _clocks: {},
    });
    const past = (id: string, closed: number) =>
      wo(id, { status: "closed", closed_at: closed, source_pm_id: PM, type: "preventive" });
    const r = loadRows({
      ...SOURCE,
      workOrders: [past("P1", 1), past("P2", 2), past("P3", 3)],
      laborRows: [labor("a", "P1", 30), labor("b", "P2", 40), labor("c", "P3", 50)],
      schedules: [
        schedule("S1", { estimate_min: 45 }),
        schedule(PM, {}),
        schedule("S3", { assignee_id: ANN, estimate_min: 999 }),
        schedule("S4", { estimate_min: 60, active: false }),
      ],
    });
    // four weeks of a weekly schedule: Tue 6, 13, 20, 27 October
    expect(r.occurrences.filter((o) => o.schedule_id === "S1")).toHaveLength(4);
    const load = personLoad(tom, WEEK, LA, r);
    expect(load.minutes).toBe(45 + 40);
    expect(load.days[1]?.minutes).toBe(85);
    expect(load.items.filter((i) => i.kind === "pm")).toHaveLength(2);
    expect(load.typical).toBe(1);
    const ann = personLoad({ id: ANN, weekly_capacity_min: null }, WEEK, LA, r);
    expect(ann.minutes).toBe(999);
  });
});

describe("property (contracts §81 tests)", () => {
  const PEOPLE = [TOM, ANN, "01JHHHHHHHHHHHHHHHHHHHHHHH"];
  const DAYS = Array.from({ length: 21 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 8, 28 + i));
    return d.toISOString().slice(0, 10);
  });
  const arbWo = fc.record({
    assignee: fc.constantFrom(...PEOPLE),
    status: fc.constantFrom("open", "in_progress", "on_hold", "done"),
    day: fc.constantFrom(...DAYS),
    site: fc.constantFrom(SITE, SITE_TOKYO),
    estimate: fc.option(fc.integer({ min: 1, max: 600 }), { nil: null }),
    logged: fc.integer({ min: 0, max: 300 }),
    typical: fc.option(fc.integer({ min: 1, max: 600 }), { nil: null }),
  });
  interface WoGen {
    assignee: string;
    status: string;
    day: string;
    site: string;
    estimate: number | null;
    logged: number;
    typical: number | null;
  }
  const toLoadWo = (w: WoGen, i: number): LoadWo => ({
    id: `W${i}`,
    assignee_id: w.assignee,
    status: w.status,
    due_at: end(w.day, zoneOf(w.site)),
    site_id: w.site,
    estimate_min: w.estimate,
    logged_min: w.logged,
    typical_min: w.typical,
  });

  it("moving a work order to another person keeps the sum of the loads; the days sum to the week", () => {
    fc.assert(
      fc.property(
        fc.array(arbWo, { minLength: 1, maxLength: 25 }),
        fc.nat(),
        fc.constantFrom(...PEOPLE),
        fc.constantFrom("2026-09-28", WEEK, "2026-10-12"),
        (list, pick, to, week) => {
          const before = list.map(toLoadWo);
          const i = pick % before.length;
          const after = before.map((w, j) => (j === i ? { ...w, assignee_id: to } : w));
          const sum = (wos: LoadWo[]) =>
            PEOPLE.reduce(
              (acc, id) =>
                acc + personLoad({ id, weekly_capacity_min: null }, week, LA, rows(wos)).minutes,
              0,
            );
          for (const id of PEOPLE) {
            const l = personLoad({ id, weekly_capacity_min: null }, week, LA, rows(before));
            if (l.days.reduce((a, d) => a + d.minutes, 0) !== l.minutes) return false;
            if (l.items.reduce((a, it) => a + it.minutes, 0) !== l.minutes) return false;
          }
          return sum(before) === sum(after);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("over the weeks, an open work order loads exactly one week (or none, when it is not due by then)", () => {
    const weeks = ["2026-09-28", WEEK, "2026-10-12"];
    fc.assert(
      fc.property(arbWo, (w) => {
        const one = toLoadWo({ ...w, assignee: TOM, status: "open" }, 0);
        const counted = weeks.filter((wk) =>
          personLoad(tom, wk, LA, rows([one])).items.some((it) => it.id === "W0"),
        );
        return counted.length <= 1;
      }),
    );
  });
});

describe("the Typical's index (contracts §74.3 through §81.2)", () => {
  it("gives exactly similarEstimate's minutes for any target", () => {
    const pick = (n: number) =>
      fc.option(fc.constantFrom(...["x", "y", "z"].slice(0, n)), { nil: null });
    const arbCandidate = fc.record({
      id: fc.uuid(),
      closed_at: fc.integer({ min: 0, max: 1000 }),
      minutes: fc.integer({ min: -5, max: 300 }),
      source_pm_id: pick(2),
      procedure_id: pick(3),
      asset_id: pick(3),
      asset_category_id: pick(2),
      type: pick(2),
    });
    const arbTarget = fc.record({
      source_pm_id: pick(2),
      procedure_id: pick(3),
      asset_id: pick(3),
      asset_category_id: pick(2),
      type: pick(2),
    });
    fc.assert(
      fc.property(fc.array(arbCandidate, { maxLength: 40 }), arbTarget, (candidates, target) => {
        const direct = similarEstimate(target, candidates)?.minutes ?? null;
        return typicalIndex(candidates)(target) === direct;
      }),
    );
  });
});
