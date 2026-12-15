// The PM calendar (plan 3.3 item 7, contracts §24): fixed dates from the start on the site's wall
// clock, month ends clamped without drift, floating dates from the day of completion.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addInterval,
  addToDate,
  floatingNext,
  instantOf,
  leadStart,
  occurrenceAfter,
  occurrenceAt,
  occurrenceFrom,
  type PmPlan,
  pmCurrentDue,
  pmFixedNext,
  pmPlanOf,
  pmUpcoming,
  pmZone,
  wallOf,
} from "../src/pm.ts";
import type { PmIntervalUnit } from "../src/zod/enums.ts";

const ZONES = [
  "UTC",
  "America/Los_Angeles",
  "America/Mexico_City",
  "America/St_Johns",
  "America/Santiago",
  "Europe/Berlin",
  "Asia/Kolkata",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
] as const;
const UNITS: readonly PmIntervalUnit[] = ["day", "week", "month", "year"];

/** Local wall time in `zone`, as the form would pick it. */
function at(zone: string, y: number, mo: number, d: number, h = 23, mi = 59, s = 59, ms = 999) {
  return instantOf({ y, mo, d, h, mi, s, ms }, zone);
}

function ymd(ms: number, zone: string): string {
  const w = wallOf(ms, zone);
  return `${w.y}-${String(w.mo).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
}

function hms(ms: number, zone: string): string {
  const w = wallOf(ms, zone);
  return `${w.h}:${w.mi}:${w.s}.${w.ms}`;
}

function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** Whole days between two calendar dates. */
function dayDiff(a: { y: number; mo: number; d: number }, b: { y: number; mo: number; d: number }) {
  return Math.round((Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)) / 86_400_000);
}

const arbZone = fc.constantFrom(...ZONES);
const arbUnit = fc.constantFrom(...UNITS);
/** A start between 2001 and 2059, at a time of day no zone above skips or repeats. */
const arbStart = fc
  .record({
    y: fc.integer({ min: 2001, max: 2059 }),
    mo: fc.integer({ min: 1, max: 12 }),
    d: fc.integer({ min: 1, max: 31 }),
    h: fc.integer({ min: 6, max: 23 }),
    mi: fc.integer({ min: 0, max: 59 }),
  })
  .map((r) => ({ ...r, d: Math.min(r.d, daysInMonth(r.y, r.mo)) }));

describe("wall clock and instants", () => {
  it("round-trips any instant through its wall clock (the earlier one of a repeated hour)", () => {
    fc.assert(
      fc.property(
        arbZone,
        fc.integer({ min: 978_307_200_000, max: 2_871_000_000_000 }),
        (zone, t) => {
          const back = instantOf(wallOf(t, zone), zone);
          return back <= t && ymd(back, zone) === ymd(t, zone) && hms(back, zone) === hms(t, zone);
        },
      ),
    );
  });

  it("a skipped wall time moves forward by the gap; a repeated one is the first", () => {
    const zone = "America/Los_Angeles";
    // 8 March 2026: 02:00 → 03:00
    const skipped = at(zone, 2026, 3, 8, 2, 30, 0, 0);
    expect(hms(skipped, zone)).toBe("3:30:0.0");
    // 1 November 2026: 02:00 → 01:00, 01:30 happens twice (PDT first)
    const repeated = at(zone, 2026, 11, 1, 1, 30, 0, 0);
    expect(new Date(repeated).toISOString()).toBe("2026-11-01T08:30:00.000Z");
  });

  it("an unknown zone reads as UTC", () => {
    expect(pmZone("Mars/Olympus")).toBe("UTC");
    expect(pmZone(null)).toBe("UTC");
    expect(pmZone("Europe/Berlin")).toBe("Europe/Berlin");
  });

  it("asks Intl once per name and answers the same every time (contracts §75.2)", () => {
    const names = ["America/Chicago", "Mars/Olympus", "", "Asia/Kolkata", "Not a zone"];
    const first = names.map((n) => pmZone(n));
    expect(first).toEqual(["America/Chicago", "UTC", "UTC", "Asia/Kolkata", "UTC"]);
    // a flood of unknown names restarts the cache without changing an answer
    for (let i = 0; i < 1_200; i++) expect(pmZone(`Bad/Zone${i}`)).toBe("UTC");
    expect(names.map((n) => pmZone(n))).toEqual(first);
    expect(pmZone("America/Chicago")).toBe("America/Chicago");
  });
});

describe("month arithmetic clamps to the month's end", () => {
  it("31 Jan + 1 month is 28 Feb, or 29 Feb in a leap year", () => {
    expect(addToDate({ y: 2027, mo: 1, d: 31 }, 1, "month")).toEqual({ y: 2027, mo: 2, d: 28 });
    expect(addToDate({ y: 2028, mo: 1, d: 31 }, 1, "month")).toEqual({ y: 2028, mo: 2, d: 29 });
    expect(addToDate({ y: 2028, mo: 2, d: 29 }, 1, "year")).toEqual({ y: 2029, mo: 2, d: 28 });
    expect(addToDate({ y: 2027, mo: 12, d: 15 }, 3, "month")).toEqual({ y: 2028, mo: 3, d: 15 });
    expect(addToDate({ y: 2027, mo: 3, d: 1 }, -1, "day")).toEqual({ y: 2027, mo: 2, d: 28 });
  });

  it("a monthly schedule on the 31st does not drift after a short month", () => {
    const zone = "America/Los_Angeles";
    const start = at(zone, 2027, 1, 31);
    const dates = [0, 1, 2, 3, 4, 13].map((n) =>
      ymd(occurrenceAt(start, n, 1, "month", zone), zone),
    );
    expect(dates).toEqual([
      "2027-01-31",
      "2027-02-28",
      "2027-03-31",
      "2027-04-30",
      "2027-05-31",
      "2028-02-29",
    ]);
  });

  it("a weekly schedule keeps 23:59 site time across a DST change", () => {
    const zone = "America/Los_Angeles";
    const start = at(zone, 2026, 3, 1);
    const second = occurrenceAt(start, 1, 1, "week", zone);
    expect(ymd(second, zone)).toBe("2026-03-08");
    expect(hms(second, zone)).toBe("23:59:59.999");
    expect(second - start).toBe(7 * 86_400_000 - 3_600_000);
  });

  it("every n-th date is start + n × interval on the calendar, local time of day kept", () => {
    fc.assert(
      fc.property(
        arbZone,
        arbStart,
        fc.integer({ min: 1, max: 40 }),
        arbUnit,
        fc.integer({ min: 0, max: 60 }),
        (zone, s, count, unit, n) => {
          const start = at(zone, s.y, s.mo, s.d, s.h, s.mi, 0, 0);
          const date = occurrenceAt(start, n, count, unit, zone);
          const w = wallOf(date, zone);
          if (w.h !== s.h || w.mi !== s.mi || w.s !== 0) return false;
          if (unit === "day" || unit === "week") {
            return dayDiff(s, w) === n * count * (unit === "week" ? 7 : 1);
          }
          const months = n * count * (unit === "year" ? 12 : 1);
          const index = s.y * 12 + s.mo - 1 + months;
          const y = Math.floor(index / 12);
          const mo = (index % 12) + 1;
          return w.y === y && w.mo === mo && w.d === Math.min(s.d, daysInMonth(y, mo));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("the dates strictly increase and the first date after t is the next one on the calendar", () => {
    fc.assert(
      fc.property(
        arbZone,
        arbStart,
        fc.integer({ min: 1, max: 30 }),
        arbUnit,
        fc.integer({ min: -400, max: 20_000 }),
        (zone, s, count, unit, offsetDays) => {
          const start = at(zone, s.y, s.mo, s.d, s.h, s.mi, 0, 0);
          const t = start + offsetDays * 86_400_000 + 12_345;
          const next = occurrenceAfter(start, t, count, unit, zone);
          if (next <= t) return false;
          // `t` is never a date (12.345 s past one), so "at or after" agrees; a date is its own
          // "at or after" and strictly before its "after"
          if (occurrenceFrom(start, t, count, unit, zone) !== next) return false;
          if (occurrenceFrom(start, next, count, unit, zone) !== next) return false;
          if (occurrenceAfter(start, next, count, unit, zone) <= next) return false;
          if (start > t) return next === start;
          // which date of the calendar `next` is, from its wall date alone
          const w = wallOf(next, zone);
          const months = (w.y - s.y) * 12 + (w.mo - s.mo);
          const n =
            unit === "day"
              ? dayDiff(s, w) / count
              : unit === "week"
                ? dayDiff(s, w) / (7 * count)
                : unit === "month"
                  ? months / count
                  : months / (12 * count);
          if (!Number.isInteger(n) || n < 1) return false;
          const before = occurrenceAt(start, n - 1, count, unit, zone);
          return occurrenceAt(start, n, count, unit, zone) === next && before <= t && before < next;
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("lead days and floating dates", () => {
  it("the lead window opens at the start of the day that many calendar days before", () => {
    fc.assert(
      fc.property(arbZone, arbStart, fc.integer({ min: 0, max: 60 }), (zone, s, lead) => {
        const due = at(zone, s.y, s.mo, s.d, s.h, s.mi, 0, 0);
        const from = leadStart(due, lead, zone);
        const w = wallOf(from, zone);
        // midnight, or the first minute after a midnight the zone skips (Santiago in September)
        const midnight = w.mi === 0 && w.s === 0 && w.ms === 0 && (w.h === 0 || w.h === 1);
        return (
          dayDiff(w, s) === lead &&
          midnight &&
          from <= due &&
          due - from < (lead + 1) * 86_400_000 + 3_600_000
        );
      }),
    );
    const zone = "America/Los_Angeles";
    // a Friday due date with three days of lead appears on Tuesday morning
    expect(new Date(leadStart(at(zone, 2027, 5, 14), 3, zone)).toISOString()).toBe(
      "2027-05-11T07:00:00.000Z",
    );
    expect(ymd(leadStart(at(zone, 2027, 5, 14), 0, zone), zone)).toBe("2027-05-14");
  });

  it("the floating date is the day of completion plus the interval, after the done one", () => {
    fc.assert(
      fc.property(
        arbZone,
        arbStart,
        fc.integer({ min: 1, max: 30 }),
        arbUnit,
        fc.integer({ min: -60, max: 400 }),
        fc.integer({ min: 0, max: 86_399_999 }),
        (zone, s, count, unit, doneAfterDays, doneTime) => {
          const due = at(zone, s.y, s.mo, s.d, s.h, s.mi, 0, 0);
          const doneAt = due + doneAfterDays * 86_400_000 + doneTime;
          const next = floatingNext(doneAt, due, due, count, unit, zone);
          if (next <= due) return false;
          const done = wallOf(doneAt, zone);
          const w = wallOf(next, zone);
          if (w.h !== s.h || w.mi !== s.mi) return false;
          // next = done day + k × interval for the smallest k ≥ 1 that lands after `due`
          for (let k = 1; k < 1000; k += 1) {
            const date = addToDate(done, k * count, unit, done.d);
            const candidate = instantOf({ ...wallOf(due, zone), ...date }, zone);
            if (candidate > due) return candidate === next;
          }
          return false;
        },
      ),
      { numRuns: 200 },
    );
  });

  it("done early with a lead longer than the interval still moves past the done date", () => {
    const zone = "UTC";
    const due = at(zone, 2027, 5, 10);
    const done = at(zone, 2027, 5, 7, 9, 0, 0, 0);
    // daily, done 3 days early: 8, 9, 10 are not after the 10th → the 11th
    expect(ymd(floatingNext(done, due, due, 1, "day", zone), zone)).toBe("2027-05-11");
    // weekly, done 3 days early: 14 May
    expect(ymd(floatingNext(done, due, due, 1, "week", zone), zone)).toBe("2027-05-14");
  });
});

describe("a schedule's plan", () => {
  const zone = "Europe/Berlin";
  const plan = (extra: Partial<PmPlan> = {}): PmPlan => ({
    mode: "fixed",
    interval_count: 1,
    interval_unit: "week",
    start_at: at(zone, 2027, 3, 1),
    lead_days: 3,
    active: true,
    next_due_at: null,
    last_work_order_id: null,
    ...extra,
  });

  it("reads the fields with the table defaults, refuses what cannot drive a calendar", () => {
    const fields = { interval_count: 2, interval_unit: "month", start_at: 5 };
    expect(pmPlanOf(fields)).toEqual({
      mode: "fixed",
      interval_count: 2,
      interval_unit: "month",
      start_at: 5,
      lead_days: 3,
      active: true,
      next_due_at: null,
      last_work_order_id: null,
    });
    expect(pmPlanOf({ ...fields, active: false, mode: "floating" })).toMatchObject({
      active: false,
      mode: "floating",
    });
    expect(pmPlanOf({ ...fields, interval_count: 0 })).toBeNull();
    expect(pmPlanOf({ ...fields, interval_unit: "hour" })).toBeNull();
    expect(pmPlanOf({ ...fields, start_at: "soon" })).toBeNull();
    expect(pmPlanOf({ ...fields, lead_days: 90 })).toBeNull();
  });

  it("waits for next_due_at, else the first date after the last generated one, else the start", () => {
    const p = plan();
    expect(pmCurrentDue(p, null, zone)).toBe(p.start_at);
    const third = occurrenceAt(p.start_at, 2, 1, "week", zone);
    expect(pmCurrentDue(p, third, zone)).toBe(occurrenceAt(p.start_at, 3, 1, "week", zone));
    expect(pmCurrentDue({ ...p, next_due_at: 42 }, third, zone)).toBe(42);
    expect(pmCurrentDue({ ...p, mode: "floating" }, third, zone)).toBe(p.start_at);
  });

  it("after a long stop the next fixed date is the first one in the future", () => {
    const p = plan();
    const now = addInterval(p.start_at, 10, "week", zone) + 3_600_000;
    expect(pmFixedNext(p, p.start_at, now, zone)).toBe(
      occurrenceAt(p.start_at, 11, 1, "week", zone),
    );
    expect(pmFixedNext(p, p.start_at, p.start_at - 86_400_000, zone)).toBe(
      occurrenceAt(p.start_at, 1, 1, "week", zone),
    );
  });

  it("a date due at this very instant is not missed; a millisecond later it is", () => {
    // The RP gate's counterexample (2026-09-27): the server came back exactly at the next date's
    // due instant — that date is today's work, not one skipped by the stop.
    const p = plan();
    const tenth = occurrenceAt(p.start_at, 10, 1, "week", zone);
    const eleventh = occurrenceAt(p.start_at, 11, 1, "week", zone);
    expect(pmFixedNext(p, p.start_at, tenth - 1, zone)).toBe(tenth);
    expect(pmFixedNext(p, p.start_at, tenth, zone)).toBe(tenth);
    expect(pmFixedNext(p, p.start_at, tenth + 1, zone)).toBe(eleventh);
    // once the tenth is generated, its own instant is no longer "the next date"
    expect(pmFixedNext(p, tenth, tenth, zone)).toBe(eleventh);
  });

  it("previews five dates: the calendar when fixed, one interval apart when floating", () => {
    const p = plan({ interval_unit: "month", start_at: at(zone, 2027, 1, 31) });
    expect(pmUpcoming(p, null, zone).map((d) => ymd(d, zone))).toEqual([
      "2027-01-31",
      "2027-02-28",
      "2027-03-31",
      "2027-04-30",
      "2027-05-31",
    ]);
    expect(pmUpcoming({ ...p, mode: "floating" }, null, zone).map((d) => ymd(d, zone))).toEqual([
      "2027-01-31",
      "2027-02-28",
      "2027-03-28",
      "2027-04-28",
      "2027-05-28",
    ]);
  });
});
