// PM that caught nothing (contracts §157): the rule that lists the schedules whose runs found
// nothing and the machines that broke down although their PM ran on time. Examples for each edge
// (3 runs, 2 breakdowns, the period, a late or an overdue run), then properties.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  PM_BREAKDOWNS_MIN,
  PM_QUIET_MIN_RUNS,
  type PmRun,
  pmCaughtNothing,
  runFound,
} from "../src/pm-caught-nothing.ts";
import type { ReliabilityStop } from "../src/reliability.ts";

const DAY = 86_400_000;
const FROM = Date.UTC(2026, 9, 1);
const TO = Date.UTC(2026, 10, 1);
const NOW = Date.UTC(2026, 9, 21, 12);
const PERIOD = { from: FROM, to: TO };
const day = (n: number) => FROM + n * DAY;

let seq = 0;
function run(over: Partial<PmRun> = {}): PmRun {
  seq += 1;
  return {
    id: `r${String(seq).padStart(4, "0")}`,
    schedule_id: "S1",
    machine_id: "M1",
    due_at: day(5),
    done_at: day(4),
    failed_items: 0,
    made_orders: 0,
    parts: 0,
    ...over,
  };
}

/** `count` quiet runs of a schedule, finished on consecutive days from day 1. */
function quiet(schedule: string, count: number, machine: string | null = "M1"): PmRun[] {
  return Array.from({ length: count }, (_, i) =>
    run({
      schedule_id: schedule,
      machine_id: machine,
      due_at: day(i + 2),
      done_at: day(i + 1),
    }),
  );
}

function stop(machine: string, startedDay: number, over: Partial<ReliabilityStop> = {}) {
  seq += 1;
  const stopRow: ReliabilityStop = {
    id: `d${seq}`,
    asset_id: machine,
    started_at: day(startedDay),
    ended_at: day(startedDay) + 3_600_000,
    reason: "breakdown",
    deleted: false,
    ...over,
  };
  return stopRow;
}

const ask = (runs: PmRun[], stops: ReliabilityStop[] = [], now = NOW) =>
  pmCaughtNothing({ runs, stops, period: PERIOD, now });

describe("the constants (contracts §157.2, §157.3)", () => {
  it("a schedule needs 3 runs, a machine 2 breakdowns", () => {
    expect(PM_QUIET_MIN_RUNS).toBe(3);
    expect(PM_BREAKDOWNS_MIN).toBe(2);
  });
});

describe("runFound (contracts §157.1)", () => {
  it("a failed item, a work order made from it or a part is a finding; nothing else is", () => {
    expect(runFound(run())).toBe(false);
    expect(runFound(run({ failed_items: 1 }))).toBe(true);
    expect(runFound(run({ made_orders: 2 }))).toBe(true);
    expect(runFound(run({ parts: 1 }))).toBe(true);
  });
});

describe("quiet schedules (contracts §157.2)", () => {
  it("three finished runs that found nothing list the schedule; two do not, and are counted as not judged", () => {
    const three = ask(quiet("S1", 3));
    expect(three.schedules).toEqual([
      { schedule_id: "S1", machine_id: "M1", runs: 3, breakdowns: 0 },
    ]);
    expect(three.finished).toBe(3);
    expect(three.unjudged).toBe(0);
    const two = ask(quiet("S1", 2));
    expect(two.schedules).toEqual([]);
    expect(two.unjudged).toBe(1);
    expect(two.finished).toBe(2);
  });

  it("one run that found something frees the schedule, whichever kind of finding", () => {
    for (const finding of [{ failed_items: 1 }, { made_orders: 1 }, { parts: 2 }]) {
      const runs = [...quiet("S1", 4), run({ schedule_id: "S1", ...finding })];
      const result = ask(runs);
      expect(result.schedules).toEqual([]);
      // a schedule that found something is not «not judged» either
      expect(result.unjudged).toBe(0);
    }
  });

  it("only runs finished in the period count: the edges are [from, min(to, now))", () => {
    const edge = [
      run({ done_at: FROM }),
      run({ done_at: FROM - 1 }),
      run({ done_at: NOW - 1 }),
      run({ done_at: NOW }),
      run({ done_at: TO }),
      run({ done_at: null }),
    ];
    const result = ask(edge);
    // FROM and NOW - 1 are in; before FROM, NOW (cut), TO and an unfinished run are out
    expect(result.finished).toBe(2);
    // after the period ends nothing is cut: NOW and TO - 1 are in, TO is not
    const later = pmCaughtNothing({
      runs: [run({ done_at: NOW }), run({ done_at: TO - 1 }), run({ done_at: TO })],
      stops: [],
      period: PERIOD,
      now: TO + DAY,
    });
    expect(later.finished).toBe(2);
  });

  it("runs of another schedule do not help: each schedule is judged alone", () => {
    const result = ask([...quiet("S1", 3), ...quiet("S2", 3, "M2"), run({ schedule_id: "S3" })]);
    expect(result.schedules.map((s) => [s.schedule_id, s.machine_id, s.runs])).toEqual([
      ["S1", "M1", 3],
      ["S2", "M2", 3],
    ]);
    expect(result.unjudged).toBe(1);
  });

  it("lists by machine, then schedule id, and takes the machine of the latest run", () => {
    const moved = [
      run({ schedule_id: "B", machine_id: "M9", done_at: day(1) }),
      run({ schedule_id: "B", machine_id: "M1", done_at: day(3) }),
      run({ schedule_id: "B", machine_id: "M9", done_at: day(2) }),
    ];
    const result = ask([...quiet("C", 3, "M1"), ...moved, ...quiet("A", 3, "M2")]);
    expect(result.schedules.map((s) => `${s.machine_id}/${s.schedule_id}`)).toEqual([
      "M1/B",
      "M1/C",
      "M2/A",
    ]);
  });

  it("a run with no asset is judged with its schedule; its machine is null and it has no breakdowns", () => {
    const result = ask(quiet("S1", 3, null), [stop("M1", 2), stop("M1", 3)]);
    expect(result.schedules).toEqual([
      { schedule_id: "S1", machine_id: null, runs: 3, breakdowns: 0 },
    ]);
  });

  it("carries the machine's breakdowns of the period", () => {
    const result = ask(quiet("S1", 3), [stop("M1", 2), stop("M1", 9), stop("M2", 4)]);
    expect(result.schedules[0]?.breakdowns).toBe(2);
  });
});

describe("breakdowns despite PM (contracts §157.3)", () => {
  const twoStops = [stop("M1", 6), stop("M1", 8)];

  it("two breakdowns and a PM run on time list the machine; one breakdown does not", () => {
    const runs = [run({ done_at: day(4), due_at: day(5) })];
    expect(ask(runs, twoStops).machines).toEqual([{ machine_id: "M1", runs: 1, breakdowns: 2 }]);
    expect(ask(runs, [stop("M1", 6)]).machines).toEqual([]);
  });

  it("counts breakdown stops only, as Reliability does: other reasons, removed stops and other machines do not", () => {
    const runs = [run()];
    const others = [
      stop("M1", 6),
      stop("M1", 7, { reason: "planned" }),
      stop("M1", 8, { reason: "unspecified" }),
      stop("M1", 9, { deleted: true }),
      stop("M2", 10),
    ];
    expect(ask(runs, others).machines).toEqual([]);
    // a breakdown that started before the period is not one of the period
    expect(ask(runs, [stop("M1", 6), stop("M1", -3)]).machines).toEqual([]);
  });

  it("needs a PM run finished in the period", () => {
    expect(ask([], twoStops).machines).toEqual([]);
    expect(ask([run({ done_at: FROM - DAY, due_at: FROM - DAY })], twoStops).machines).toEqual([]);
    expect(ask([run({ done_at: null, due_at: day(30) })], twoStops).machines).toEqual([]);
  });

  it("a run finished after its due time keeps the machine out; one without a due date is neither late nor on time", () => {
    expect(ask([run({ due_at: day(3), done_at: day(4) })], twoStops).machines).toEqual([]);
    expect(ask([run({ due_at: day(4), done_at: day(4) })], twoStops).machines).toHaveLength(1);
    expect(ask([run({ due_at: null, done_at: day(4) })], twoStops).machines).toHaveLength(1);
  });

  it("an unfinished run due before the end of the period keeps the machine out, whatever its age", () => {
    const base = run();
    expect(ask([base, run({ done_at: null, due_at: day(2) })], twoStops).machines).toEqual([]);
    expect(
      ask([base, run({ done_at: null, due_at: FROM - 400 * DAY })], twoStops).machines,
    ).toEqual([]);
    // not yet due, or no due date: not overdue
    expect(ask([base, run({ done_at: null, due_at: TO })], twoStops).machines).toHaveLength(1);
    expect(ask([base, run({ done_at: null, due_at: null })], twoStops).machines).toHaveLength(1);
    // finished before the period: it was not open in it
    expect(
      ask([base, run({ done_at: FROM - 5 * DAY, due_at: FROM - 6 * DAY })], twoStops).machines,
    ).toHaveLength(1);
    // finished after the period ended: it was no problem of the period unless it was due before the end
    const afterEnd = pmCaughtNothing({
      runs: [base, run({ due_at: TO + 2 * DAY, done_at: TO + DAY })],
      stops: twoStops,
      period: PERIOD,
      now: TO + 5 * DAY,
    });
    expect(afterEnd.machines).toHaveLength(1);
    const overdueAtEnd = pmCaughtNothing({
      runs: [base, run({ due_at: TO - DAY, done_at: TO + DAY })],
      stops: twoStops,
      period: PERIOD,
      now: TO + 5 * DAY,
    });
    expect(overdueAtEnd.machines).toEqual([]);
  });

  it("the PM may have found something: the section is about the machine, not about quiet runs", () => {
    const result = ask([run({ failed_items: 1 })], twoStops);
    expect(result.machines).toEqual([{ machine_id: "M1", runs: 1, breakdowns: 2 }]);
    expect(result.schedules).toEqual([]);
  });

  it("lists machines by id and counts the machine's runs of every schedule", () => {
    const runs = [
      run({ machine_id: "M2", schedule_id: "B" }),
      run({ machine_id: "M1", schedule_id: "A" }),
      run({ machine_id: "M1", schedule_id: "C" }),
    ];
    const stops = [stop("M1", 6), stop("M1", 7), stop("M2", 6), stop("M2", 8), stop("M2", 9)];
    expect(ask(runs, stops).machines).toEqual([
      { machine_id: "M1", runs: 2, breakdowns: 2 },
      { machine_id: "M2", runs: 1, breakdowns: 3 },
    ]);
  });
});

describe("properties", () => {
  type RunSpec = {
    schedule: string;
    machine: string | null;
    done: number | null;
    due: number | null;
    failed: number;
    made: number;
    parts: number;
  };
  const runArb: fc.Arbitrary<RunSpec> = fc.record({
    schedule: fc.constantFrom("S1", "S2", "S3"),
    machine: fc.constantFrom("M1", "M2", null),
    done: fc.option(fc.integer({ min: -5, max: 35 }), { nil: null }),
    due: fc.option(fc.integer({ min: -5, max: 35 }), { nil: null }),
    failed: fc.integer({ min: 0, max: 1 }),
    made: fc.integer({ min: 0, max: 1 }),
    parts: fc.integer({ min: 0, max: 1 }),
  });
  const toRun = (r: RunSpec, i: number): PmRun => ({
    id: `p${String(i).padStart(3, "0")}`,
    schedule_id: r.schedule,
    machine_id: r.machine,
    due_at: r.due === null ? null : day(r.due),
    done_at: r.done === null ? null : day(r.done),
    failed_items: r.failed,
    made_orders: r.made,
    parts: r.parts,
  });
  const stopsArb = fc.array(
    fc.record({ machine: fc.constantFrom("M1", "M2"), at: fc.integer({ min: -3, max: 30 }) }),
    { maxLength: 8 },
  );
  const stopsOf = (list: Array<{ machine: string; at: number }>) =>
    list.map((s, i) => stop(s.machine, s.at, { id: `x${i}` }));

  it("the order of the runs changes nothing", () => {
    fc.assert(
      fc.property(fc.array(runArb, { maxLength: 14 }), stopsArb, (list, st) => {
        const runs = list.map(toRun);
        const stops = stopsOf(st);
        const forward = ask(runs, stops);
        const backward = ask([...runs].reverse(), stops);
        expect(backward).toEqual(forward);
      }),
    );
  });

  it("a run that found something never adds a quiet schedule or a not-judged one", () => {
    fc.assert(
      fc.property(fc.array(runArb, { maxLength: 14 }), stopsArb, (list, st) => {
        const runs = list.map(toRun);
        const stops = stopsOf(st);
        const before = ask(runs, stops);
        const extra = run({
          schedule_id: "S1",
          machine_id: "M1",
          done_at: day(10),
          failed_items: 1,
        });
        const after = ask([...runs, extra], stops);
        expect(after.schedules.length).toBeLessThanOrEqual(before.schedules.length);
        expect(after.unjudged).toBeLessThanOrEqual(before.unjudged);
        expect(after.finished).toBe(before.finished + 1);
      }),
    );
  });

  it("every listed schedule has at least 3 runs, all quiet; every listed machine at least 2 breakdowns", () => {
    fc.assert(
      fc.property(fc.array(runArb, { maxLength: 14 }), stopsArb, (list, st) => {
        const runs = list.map(toRun);
        const result = ask(runs, stopsOf(st));
        for (const s of result.schedules) {
          expect(s.runs).toBeGreaterThanOrEqual(PM_QUIET_MIN_RUNS);
          const mine = runs.filter(
            (r) =>
              r.schedule_id === s.schedule_id &&
              r.done_at !== null &&
              r.done_at >= FROM &&
              r.done_at < NOW,
          );
          expect(mine).toHaveLength(s.runs);
          expect(mine.some(runFound)).toBe(false);
        }
        for (const m of result.machines) {
          expect(m.breakdowns).toBeGreaterThanOrEqual(PM_BREAKDOWNS_MIN);
          expect(m.runs).toBeGreaterThanOrEqual(1);
        }
      }),
    );
  });
});
