// Contracts §91.3: when a scheduled report goes out. Properties over zones with and without
// daylight saving (half-hour and 45-minute offsets, a 30-minute DST shift, the southern
// hemisphere), random rules and random moments: the previous run is at or before now and the next
// one after it, with no run between them; a run falls on the rule's local day at the rule's local
// time (or, inside a spring gap, at the first instant after it); runs are strictly increasing and
// a week (a month) apart up to the day's DST shift; `dueRun` only answers within the catch-up
// window and never before the schedule existed. Plus the clock changes of New York and Berlin by
// hand.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dateInZone, wallClock } from "../src/report-data/zone.ts";
import {
  dueRun,
  isoWeekday,
  isRecipientList,
  localInstant,
  nextRun,
  previousRun,
  REPORT_SCHEDULE_CATCH_UP_MS,
  type ReportScheduleRule,
  reportScheduleRuleProblem,
} from "../src/report-schedule.ts";

const ZONES = [
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/Berlin",
  "Europe/London",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Australia/Lord_Howe",
  "Asia/Kathmandu",
  "Asia/Kolkata",
  "Pacific/Chatham",
  "America/St_Johns",
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 2020-01-01 … 2031-01-01. */
const FROM = Date.UTC(2020, 0, 1);
const TO = Date.UTC(2031, 0, 1);

const rule = fc.record({
  frequency: fc.constantFrom("weekly" as const, "monthly" as const),
  weekday: fc.integer({ min: 1, max: 7 }),
  month_day: fc.integer({ min: 1, max: 28 }),
  minute: fc.oneof(
    fc.integer({ min: 0, max: 1439 }),
    // around the usual clock changes (01:00–03:59)
    fc.integer({ min: 60, max: 239 }),
  ),
  timezone: fc.constantFrom(...ZONES),
});

function ruleOf(r: {
  frequency: "weekly" | "monthly";
  weekday: number;
  month_day: number;
  minute: number;
  timezone: string;
}): ReportScheduleRule {
  return r.frequency === "weekly"
    ? {
        frequency: "weekly",
        weekday: r.weekday,
        month_day: null,
        minute: r.minute,
        timezone: r.timezone,
      }
    : {
        frequency: "monthly",
        weekday: null,
        month_day: r.month_day,
        minute: r.minute,
        timezone: r.timezone,
      };
}

const moment = fc.integer({ min: FROM, max: TO });

/** The local wall minute of an instant in a zone. */
function localMinute(ms: number, zone: string): number {
  const [, , , h = 0, mi = 0] = wallClock(ms, zone);
  return h * 60 + mi;
}

/** Whether the local wall time `minute` exists on the run's local day (no gap swallowed it). */
function exists(date: string, minute: number, zone: string): boolean {
  return localMinute(localInstant(date, minute, zone), zone) === minute;
}

describe("report schedule runs (contracts §91.3)", () => {
  it("previous ≤ now < next, and nothing runs in between", () => {
    fc.assert(
      fc.property(rule, moment, (r, now) => {
        const s = ruleOf(r);
        const prev = previousRun(s, now);
        const next = nextRun(s, now);
        expect(prev).not.toBeNull();
        expect(next).not.toBeNull();
        if (prev === null || next === null) return;
        expect(prev).toBeLessThanOrEqual(now);
        expect(next).toBeGreaterThan(now);
        expect(nextRun(s, prev)).toBe(next);
        expect(previousRun(s, next - 1)).toBe(prev);
        expect(previousRun(s, prev)).toBe(prev);
      }),
      { numRuns: 400 },
    );
  });

  it("a run is on the rule's local day at the rule's local time (after the gap when there is none)", () => {
    fc.assert(
      fc.property(rule, moment, (r, now) => {
        const s = ruleOf(r);
        const at = nextRun(s, now);
        if (at === null) throw new Error("no run");
        const zone = s.timezone;
        const date = dateInZone(at, zone);
        const minute = localMinute(at, zone);
        if (s.frequency === "weekly") expect(isoWeekday(date)).toBe(s.weekday);
        else expect(Number(date.slice(8, 10))).toBe(s.month_day);
        if (exists(date, s.minute, zone)) {
          expect(minute).toBe(s.minute);
          // its first pass: a minute earlier the wall clock read another time
          expect(localMinute(at - 60_000, zone)).not.toBe(s.minute);
        } else {
          // inside a gap: the first instant whose wall clock is past the rule's time
          expect(minute).toBeGreaterThan(s.minute);
          expect(localMinute(at - 1000, zone)).toBeLessThan(s.minute);
        }
      }),
      { numRuns: 400 },
    );
  });

  it("runs increase and are a week or a month apart, up to the day's clock change", () => {
    fc.assert(
      fc.property(rule, moment, fc.integer({ min: 2, max: 8 }), (r, start, n) => {
        const s = ruleOf(r);
        let at = nextRun(s, start) as number;
        for (let i = 0; i < n; i++) {
          const next = nextRun(s, at) as number;
          expect(next).toBeGreaterThan(at);
          const gap = next - at;
          if (s.frequency === "weekly") {
            expect(Math.abs(gap - 7 * DAY)).toBeLessThanOrEqual(HOUR);
          } else {
            expect(gap).toBeGreaterThanOrEqual(28 * DAY - HOUR);
            expect(gap).toBeLessThanOrEqual(31 * DAY + HOUR);
            const a = dateInZone(at, s.timezone);
            const b = dateInZone(next, s.timezone);
            const months = (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12;
            expect(months + Number(b.slice(5, 7)) - Number(a.slice(5, 7))).toBe(1);
          }
          at = next;
        }
      }),
      { numRuns: 200 },
    );
  });

  it("dueRun answers the latest run within the catch-up window, never before the schedule", () => {
    fc.assert(
      fc.property(rule, moment, fc.integer({ min: 0, max: 60 * DAY }), (r, now, age) => {
        const s = ruleOf(r);
        const since = now - age;
        const due = dueRun(s, since, now);
        const prev = previousRun(s, now) as number;
        const expected = prev >= since && now - prev <= REPORT_SCHEDULE_CATCH_UP_MS ? prev : null;
        expect(due).toBe(expected);
      }),
      { numRuns: 400 },
    );
  });

  it("New York's and Berlin's clock changes by hand", () => {
    // 2026-03-08 New York jumps from 02:00 to 03:00: a Sunday 02:30 run goes at 03:00 EDT.
    const ny: ReportScheduleRule = {
      frequency: "weekly",
      weekday: 7,
      month_day: null,
      minute: 150,
      timezone: "America/New_York",
    };
    expect(nextRun(ny, Date.UTC(2026, 2, 7, 12))).toBe(Date.UTC(2026, 2, 8, 7));
    // the week after, 02:30 EDT again
    expect(nextRun(ny, Date.UTC(2026, 2, 9))).toBe(Date.UTC(2026, 2, 15, 6, 30));
    // 2026-11-01 New York repeats 01:00–02:00: a 01:30 run goes at its first pass (EDT).
    const back: ReportScheduleRule = { ...ny, minute: 90 };
    expect(nextRun(back, Date.UTC(2026, 9, 31, 12))).toBe(Date.UTC(2026, 10, 1, 5, 30));
    // Berlin, monthly on the 1st at 07:00: 06:00 UTC in winter, 05:00 UTC in summer.
    const berlin: ReportScheduleRule = {
      frequency: "monthly",
      weekday: null,
      month_day: 1,
      minute: 420,
      timezone: "Europe/Berlin",
    };
    expect(nextRun(berlin, Date.UTC(2026, 0, 15))).toBe(Date.UTC(2026, 1, 1, 6));
    expect(nextRun(berlin, Date.UTC(2026, 5, 15))).toBe(Date.UTC(2026, 6, 1, 5));
    expect(previousRun(berlin, Date.UTC(2026, 6, 1, 5))).toBe(Date.UTC(2026, 6, 1, 5));
    expect(previousRun(berlin, Date.UTC(2026, 6, 1, 4, 59))).toBe(Date.UTC(2026, 5, 1, 5));
  });

  it("checks a rule field by field and a recipient list", () => {
    const ok: ReportScheduleRule = {
      frequency: "weekly",
      weekday: 1,
      month_day: null,
      minute: 420,
      timezone: "Europe/Berlin",
    };
    expect(reportScheduleRuleProblem(ok)).toBeNull();
    expect(reportScheduleRuleProblem({ ...ok, frequency: "daily" })).toBe("frequency");
    expect(reportScheduleRuleProblem({ ...ok, weekday: 0 })).toBe("weekday");
    expect(reportScheduleRuleProblem({ ...ok, month_day: 3 })).toBe("month_day");
    expect(
      reportScheduleRuleProblem({ ...ok, frequency: "monthly", weekday: null, month_day: 29 }),
    ).toBe("month_day");
    expect(
      reportScheduleRuleProblem({ ...ok, frequency: "monthly", weekday: 2, month_day: 3 }),
    ).toBe("weekday");
    expect(reportScheduleRuleProblem({ ...ok, minute: 1440 })).toBe("minute");
    expect(reportScheduleRuleProblem({ ...ok, minute: 1.5 })).toBe("minute");
    expect(reportScheduleRuleProblem({ ...ok, timezone: "Mars/Olympus" })).toBe("timezone");
    expect(isRecipientList(["A"])).toBe(true);
    expect(isRecipientList([])).toBe(false);
    expect(isRecipientList(["A", "A"])).toBe(false);
    expect(isRecipientList(Array.from({ length: 21 }, (_, i) => `P${i}`))).toBe(false);
    expect(isRecipientList([""])).toBe(false);
  });
});
