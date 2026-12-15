// The timer's arithmetic (contracts §64): a run's minutes rounded up and split by the site's days
// (DST days included), the 12-hour rule, the pair's key and the estimate suggestion.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LABOR_MINUTES_MAX } from "../src/tables/labor.ts";
import {
  dayStartOf,
  estimateSuggestion,
  isLongRun,
  runMinutes,
  splitRun,
  TIMER_LONG_RUN_MS,
  timerKey,
} from "../src/timer.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const ZONES = [
  "UTC",
  "America/Los_Angeles",
  "Europe/Madrid",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
];

describe("runMinutes and the 12-hour rule", () => {
  it("rounds up to whole minutes, at least one", () => {
    expect(runMinutes(0, 0)).toBe(1);
    expect(runMinutes(0, 10_000)).toBe(1);
    expect(runMinutes(0, MIN)).toBe(1);
    expect(runMinutes(0, MIN + 1)).toBe(2);
    expect(runMinutes(5, 0)).toBe(1); // a clock that went back
    expect(isLongRun(0, TIMER_LONG_RUN_MS)).toBe(false);
    expect(isLongRun(0, TIMER_LONG_RUN_MS + 1)).toBe(true);
    expect(timerKey("W", "P")).toBe("timer|W|P");
  });
});

describe("splitRun", () => {
  it("a run inside one day is one entry; over midnight two, by the site's zone", () => {
    const zone = "America/Los_Angeles";
    const start = Date.UTC(2026, 8, 30, 15, 0); // 08:00 PDT
    expect(splitRun(start, start + 42 * MIN + 5, zone)).toEqual([
      { worked_on: dayStartOf(start, zone), minutes: 43 },
    ]);
    const late = Date.UTC(2026, 9, 1, 6, 30); // 23:30 PDT on 30 Sep
    const run = splitRun(late, late + 45 * MIN, zone);
    expect(run.map((d) => d.minutes)).toEqual([30, 15]);
    expect(run[0]?.worked_on).toBe(Date.UTC(2026, 8, 30, 7, 0));
    expect(run[1]?.worked_on).toBe(Date.UTC(2026, 9, 1, 7, 0));
  });

  it("a 25-hour day (clocks go back) running all day is two entries of that day, none over a day", () => {
    const zone = "America/Los_Angeles";
    const dayStart = Date.UTC(2026, 10, 1, 7, 0); // 1 Nov 2026 00:00 PDT
    const next = Date.UTC(2026, 10, 2, 8, 0); // 2 Nov 00:00 PST
    expect(next - dayStart).toBe(25 * HOUR);
    const run = splitRun(dayStart, next, zone);
    expect(run).toEqual([
      { worked_on: dayStart, minutes: LABOR_MINUTES_MAX },
      { worked_on: dayStart, minutes: 60 },
    ]);
  });

  it("property: the entries sum to the run rounded up, each 1–1440 minutes on a day start the run touched, in order", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ZONES),
        // around the DST changes of 2026 in both hemispheres
        fc.integer({ min: Date.UTC(2026, 2, 1), max: Date.UTC(2026, 11, 31) }),
        fc.integer({ min: 0, max: 3 * 24 * HOUR }),
        (zone, start, length) => {
          const stop = start + length;
          const days = splitRun(start, stop, zone);
          const sum = days.reduce((n, d) => n + d.minutes, 0);
          if (sum !== runMinutes(start, stop)) return false;
          let previous = Number.NEGATIVE_INFINITY;
          for (const d of days) {
            if (d.minutes < 1 || d.minutes > LABOR_MINUTES_MAX) return false;
            if (d.worked_on < previous) return false;
            previous = d.worked_on;
            // the day is the start of a day in the zone, and the run was on it
            if (dayStartOf(d.worked_on, zone) !== d.worked_on) return false;
            if (d.worked_on > stop || dayStartOf(start, zone) > d.worked_on) return false;
          }
          return days.length >= 1;
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("estimateSuggestion", () => {
  it("averages the last five done work orders with labour, newest first; none without", () => {
    expect(estimateSuggestion([])).toBeNull();
    expect(estimateSuggestion([{ closed_at: 1, minutes: 0 }])).toBeNull();
    const samples = [
      { closed_at: 1, minutes: 600 }, // the oldest: left out (six with time)
      { closed_at: 2, minutes: 60 },
      { closed_at: 3, minutes: 90 },
      { closed_at: 4, minutes: 0 }, // no labour: not a sample
      { closed_at: 5, minutes: 70 },
      { closed_at: 6, minutes: 80 },
      { closed_at: 7, minutes: 101 },
    ];
    expect(estimateSuggestion(samples)).toEqual({ minutes: 80, runs: 5 });
    expect(estimateSuggestion([{ closed_at: 1, minutes: 1 }])).toEqual({ minutes: 1, runs: 1 });
  });
});
