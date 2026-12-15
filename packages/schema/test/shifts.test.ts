// Contracts §88: shifts and `capacityOn(person, day)`. A shift's run is its start on the day's
// wall clock in the site's zone and its end the same day or (a night shift) the next; its length
// is real time, so a night across a clock change is 7 or 9 hours (30 minutes off on Lord Howe). A
// property pins `shiftLengthMin` to a slow oracle that walks the zone's clock minute by minute
// with its own `Intl` formatter; others pin the roster rules (lines in force, days off, §81's
// rule without a roster, two shifts a day) and «who is on now».

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type CapacityPerson,
  capacityOn,
  crossesMidnight,
  isIsoDate,
  isoWeekdayOf,
  isShiftDays,
  isShiftTime,
  makeRoster,
  NO_ROSTER,
  onShiftAt,
  type Roster,
  shiftLengthMin,
  shiftSpanOn,
  shiftsOn,
  weekCapacityMin,
} from "../src/shifts.ts";

const ZONES = [
  "America/Los_Angeles",
  "America/New_York",
  "America/Santiago",
  "America/St_Johns",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Berlin",
  "Australia/Lord_Howe",
  "Australia/Sydney",
  "Pacific/Chatham",
  "Asia/Kathmandu",
  "Asia/Tokyo",
  "UTC",
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ----- the slow oracle: its own formatter, minute by minute -----

const oracleFormatters = new Map<string, Intl.DateTimeFormat>();

/** The zone's wall clock at `ms`, written as if it were UTC (minute precision). */
function oracleWall(ms: number, zone: string): number {
  let fmt = oracleFormatters.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    oracleFormatters.set(zone, fmt);
  }
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(ms)) p[part.type] = Number(part.value);
  return Date.UTC(p.year ?? 0, (p.month ?? 1) - 1, p.day ?? 1, p.hour ?? 0, p.minute ?? 0);
}

/**
 * The instant the zone's clock reads `date time`, found by walking every minute where it could be
 * (offsets lie within −12 h … +14 h): the first minute that reads it; when no minute does (the
 * clocks skipped it), the reading moves forward by the gap — the minute before the jump plus what
 * was still missing.
 */
function oracleInstant(date: string, time: string, zone: string): number {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = time.split(":").map(Number) as [number, number];
  const target = Date.UTC(y, mo - 1, d, h, mi);
  const from = target - 14 * HOUR;
  const to = target + 12 * HOUR;
  for (let t = from; t <= to; t += MINUTE) {
    if (oracleWall(t, zone) === target) return t;
  }
  for (let t = from + MINUTE; t <= to; t += MINUTE) {
    if (oracleWall(t, zone) > target) {
      const before = t - MINUTE;
      return before + (target - oracleWall(before, zone));
    }
  }
  throw new Error(`oracle: no instant for ${date} ${time} in ${zone}`);
}

function addDay(date: string, n: number): string {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
}

/** The oracle's length of a run of `starts`–`ends` that starts on `date`, in minutes. */
function oracleLength(starts: string, ends: string, date: string, zone: string): number {
  const endDay = ends <= starts ? addDay(date, 1) : date;
  // A shift that lies wholly in the hour the clock skips (02:01–03:00 on a spring day) starts after
  // it ends once the start moves forward by the gap: it lasts nothing, never a negative time.
  return Math.max(
    0,
    (oracleInstant(endDay, ends, zone) - oracleInstant(date, starts, zone)) / MINUTE,
  );
}

/** The days of 2025–2027 whose noon offset differs from the day before's: the clock changes. */
function transitionDays(zone: string): string[] {
  const out: string[] = [];
  let prev: number | null = null;
  for (let t = Date.UTC(2025, 0, 1, 12); t < Date.UTC(2028, 0, 1); t += 24 * HOUR) {
    const offset = oracleWall(t, zone) - t;
    if (prev !== null && offset !== prev) out.push(new Date(t).toISOString().slice(0, 10));
    prev = offset;
  }
  return out;
}

const TRANSITIONS = new Map(ZONES.map((z) => [z, transitionDays(z)]));

const pad = (n: number) => String(n).padStart(2, "0");
const arbTime = fc
  .record({ h: fc.integer({ min: 0, max: 23 }), m: fc.integer({ min: 0, max: 59 }) })
  .map(({ h, m }) => `${pad(h)}:${pad(m)}`);
/** Some times sit on the clock change itself (01:00–03:59), where the gap and the repeat are. */
const arbNearChange = fc
  .record({ h: fc.integer({ min: 0, max: 3 }), m: fc.constantFrom(0, 15, 29, 30, 31, 45, 59) })
  .map(({ h, m }) => `${pad(h)}:${pad(m)}`);
const arbAnyDay = fc.integer({ min: 0, max: 3 * 365 - 1 }).map((n) => addDay("2025-01-01", n));

/** A zone and a day: half the time a clock change of that zone or a day either side of one. */
const arbZoneDay = fc.constantFrom(...ZONES).chain((zone) => {
  const changes = TRANSITIONS.get(zone) ?? [];
  const near =
    changes.length === 0
      ? arbAnyDay
      : fc
          .record({ day: fc.constantFrom(...changes), by: fc.integer({ min: -1, max: 1 }) })
          .map(({ day, by }) => addDay(day, by));
  return fc.record({ zone: fc.constant(zone), day: fc.oneof(near, arbAnyDay) });
});

function rosterOf(
  shifts: Array<{ id: string; site: string; starts: string; ends: string; days: number[] }>,
  lines: Array<{ person: string; shift: string; from: string; to: string | null }>,
  zones: Record<string, string>,
): Roster {
  return makeRoster(
    shifts.map((s) => ({
      id: s.id,
      fields: { site_id: s.site, name: s.id, starts: s.starts, ends: s.ends, days: s.days },
    })),
    lines.map((l, i) => ({
      id: `L${i}`,
      fields: { person_id: l.person, shift_id: l.shift, from_date: l.from, to_date: l.to },
    })),
    (site) => zones[site] ?? "UTC",
  );
}

const TOM: CapacityPerson = { id: "tom", weekly_capacity_min: null };

describe("shift values (contracts §88.1)", () => {
  it("times, days and dates", () => {
    expect(isShiftTime("00:00")).toBe(true);
    expect(isShiftTime("23:59")).toBe(true);
    for (const bad of ["24:00", "7:00", "07:60", "07:00:00", "", null, 700]) {
      expect(isShiftTime(bad), String(bad)).toBe(false);
    }
    expect(isShiftDays([1, 7])).toBe(true);
    expect(isShiftDays([])).toBe(false);
    expect(isShiftDays([2, 2])).toBe(false);
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(isIsoDate("2027-02-29")).toBe(false);
    expect(isoWeekdayOf("2026-10-05")).toBe(1);
    expect(isoWeekdayOf("2026-10-04")).toBe(7);
    expect(crossesMidnight("22:00", "06:00")).toBe(true);
    expect(crossesMidnight("07:00", "07:00")).toBe(true);
    expect(crossesMidnight("07:00", "15:30")).toBe(false);
  });
});

describe("a shift's length in the site's zone (contracts §88.1)", () => {
  it("day and night shifts, the clock changes of Los Angeles, Berlin and Lord Howe", () => {
    const la = "America/Los_Angeles";
    expect(shiftLengthMin({ starts: "07:00", ends: "15:30" }, "2026-10-05", la)).toBe(510);
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-10-05", la)).toBe(480);
    // the spring night is short, the autumn night long
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-03-07", la)).toBe(420);
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-10-31", la)).toBe(540);
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-10-24", "Europe/Berlin")).toBe(
      540,
    );
    // Lord Howe moves its clock by half an hour
    const lh = "Australia/Lord_Howe";
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-10-03", lh)).toBe(450);
    expect(shiftLengthMin({ starts: "22:00", ends: "06:00" }, "2026-04-04", lh)).toBe(510);
    // a start the clock skips moves forward by the gap (02:30 → 03:30 PDT)
    expect(shiftLengthMin({ starts: "02:30", ends: "10:00" }, "2026-03-08", la)).toBe(390);
    // wholly inside the skipped hour: nothing (the gate's counterexample, seed -726325208)
    expect(shiftLengthMin({ starts: "02:01", ends: "03:00" }, "2025-03-09", la)).toBe(0);
    // equal times: 24 hours of the clock (25 on the autumn day)
    expect(shiftLengthMin({ starts: "07:00", ends: "07:00" }, "2026-10-05", la)).toBe(1440);
    expect(shiftLengthMin({ starts: "07:00", ends: "07:00" }, "2026-10-31", la)).toBe(1500);
    expect(shiftSpanOn({ starts: "7:00", ends: "15:30" }, "2026-10-05", la)).toBeNull();
    expect(shiftLengthMin({ starts: "07:00", ends: "15:30" }, "2026-02-30", la)).toBe(0);
  });

  it("equals the slow oracle that walks the zone's clock minute by minute (DST, night shifts)", () => {
    fc.assert(
      fc.property(
        arbZoneDay,
        fc.oneof(arbTime, arbNearChange),
        fc.oneof(arbTime, arbNearChange),
        ({ zone, day }, starts, ends) => {
          expect(shiftLengthMin({ starts, ends }, day, zone)).toBe(
            oracleLength(starts, ends, day, zone),
          );
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("capacityOn(person, day) (contracts §88.1 with §81.1)", () => {
  const zones = { A: "America/Los_Angeles", B: "Asia/Tokyo" };

  it("without a roster line in force: §81's share of the week by the working days", () => {
    const roster = rosterOf(
      [{ id: "day", site: "A", starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] }],
      [{ person: "tom", shift: "day", from: "2026-10-12", to: null }],
      zones,
    );
    const ctx = { settings: { weekly_capacity_hours: 40 }, roster };
    expect(capacityOn(TOM, "2026-10-05", ctx)).toEqual({
      minutes: 480,
      basis: "week",
      shift_ids: [],
    });
    expect(capacityOn(TOM, "2026-10-10", ctx).minutes).toBe(0);
    expect(capacityOn({ id: "ann", weekly_capacity_min: 600 }, "2026-10-12", ctx).minutes).toBe(
      120,
    );
    expect(capacityOn(TOM, "2026-10-12", { settings: {}, roster: null }).minutes).toBe(480);
    expect(capacityOn(TOM, "2026-10-12", { settings: {}, roster: NO_ROSTER }).minutes).toBe(480);
  });

  it("with a line in force: the shift's length on its days, 0 on the days off, two shifts add up", () => {
    const roster = rosterOf(
      [
        { id: "day", site: "A", starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] },
        { id: "night", site: "A", starts: "22:00", ends: "06:00", days: [5, 6] },
        { id: "tokyo", site: "B", starts: "09:00", ends: "13:00", days: [3] },
      ],
      [
        { person: "tom", shift: "day", from: "2026-10-12", to: "2026-10-18" },
        { person: "tom", shift: "night", from: "2026-10-16", to: null },
        { person: "ann", shift: "tokyo", from: "2026-10-01", to: null },
      ],
      zones,
    );
    const ctx = { settings: {}, roster };
    expect(capacityOn(TOM, "2026-10-12", ctx)).toEqual({
      minutes: 510,
      basis: "shift",
      shift_ids: ["day"],
    });
    expect(capacityOn(TOM, "2026-10-16", ctx)).toEqual({
      minutes: 510 + 480,
      basis: "shift",
      shift_ids: ["day", "night"],
    });
    expect(capacityOn(TOM, "2026-10-18", ctx)).toEqual({
      minutes: 0,
      basis: "day_off",
      shift_ids: [],
    });
    expect(capacityOn(TOM, "2026-10-19", ctx).basis).toBe("day_off");
    expect(capacityOn(TOM, "2026-10-24", ctx).minutes).toBe(480);
    const ann = { id: "ann", weekly_capacity_min: 600 };
    expect(capacityOn(ann, "2026-10-14", ctx).minutes).toBe(240);
    expect(capacityOn(ann, "2026-10-13", ctx).basis).toBe("day_off");
    expect(shiftsOn(roster, "tom", "2026-10-16").map((s) => s.id)).toEqual(["day", "night"]);
    // a week of the roster is its days; a week of none is §81's hours exactly
    const week = ["12", "13", "14", "15", "16", "17", "18"].map((d) =>
      capacityOn(TOM, `2026-10-${d}`, ctx),
    );
    expect(weekCapacityMin(TOM, week, ctx)).toBe(5 * 510 + 2 * 480);
    const plain = ["05", "06", "07", "08", "09", "10", "11"].map((d) =>
      capacityOn(TOM, `2026-10-${d}`, ctx),
    );
    expect(weekCapacityMin(TOM, plain, ctx)).toBe(2400);
  });

  it("deleted shifts and lines, and lines of a deleted shift, do not count", () => {
    const roster = makeRoster(
      [
        {
          id: "gone",
          fields: { site_id: "A", starts: "07:00", ends: "15:00", days: [1], deleted_at: 1 },
        },
        { id: "day", fields: { site_id: "A", starts: "07:00", ends: "15:00", days: [1] } },
      ],
      [
        { id: "L1", fields: { person_id: "tom", shift_id: "gone", from_date: "2026-10-01" } },
        {
          id: "L2",
          fields: { person_id: "tom", shift_id: "day", from_date: "2026-10-01", deleted_at: 1 },
        },
      ],
      () => "UTC",
    );
    expect(capacityOn(TOM, "2026-10-05", { settings: {}, roster }).basis).toBe("week");
  });

  it("property: a line in force makes the day its shifts' oracle length; none leaves §81's rule", () => {
    fc.assert(
      fc.property(
        arbZoneDay,
        arbTime,
        arbTime,
        fc.subarray([1, 2, 3, 4, 5, 6, 7], { minLength: 1 }),
        fc.integer({ min: -3, max: 3 }),
        fc.option(fc.integer({ min: 0, max: 10_080 }), { nil: null }),
        ({ zone, day }, starts, ends, days, offset, weekly) => {
          const from = addDay(day, offset);
          const roster = rosterOf(
            [{ id: "s", site: "A", starts, ends, days }],
            [{ person: "tom", shift: "s", from, to: null }],
            { A: zone },
          );
          const person = { id: "tom", weekly_capacity_min: weekly };
          const got = capacityOn(person, day, { settings: {}, roster });
          if (from > day) {
            const plain = capacityOn(person, day, { settings: {} });
            expect(got).toEqual(plain);
            expect(got.basis).toBe("week");
          } else if (days.includes(isoWeekdayOf(day))) {
            expect(got.basis).toBe("shift");
            expect(got.minutes).toBe(oracleLength(starts, ends, day, zone));
          } else {
            expect(got).toEqual({ minutes: 0, basis: "day_off", shift_ids: [] });
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("property: without a roster the seven days add up to §81's hours per week", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 10_080 }), { nil: null }),
        fc.subarray([1, 2, 3, 4, 5, 6, 7], { minLength: 1 }),
        arbAnyDay,
        (weekly, workDays, day) => {
          const person = { id: "p", weekly_capacity_min: weekly };
          const ctx = { settings: { work_days: workDays }, roster: null };
          const days = Array.from({ length: 7 }, (_, i) => capacityOn(person, addDay(day, i), ctx));
          const sum = days.reduce((s, d) => s + d.minutes, 0);
          const week = weekly ?? 2400;
          expect(sum).toBeCloseTo(week, 6);
          expect(weekCapacityMin(person, days, ctx)).toBe(week);
        },
      ),
    );
  });
});

describe("who is on now (contracts §88.2)", () => {
  it("a run covers the instant: a night shift from yesterday after midnight, not after its end", () => {
    const roster = rosterOf(
      [
        { id: "day", site: "A", starts: "07:00", ends: "15:30", days: [1, 2, 3, 4, 5] },
        { id: "night", site: "A", starts: "22:00", ends: "06:00", days: [1, 2, 3, 4, 5] },
        { id: "far", site: "B", starts: "09:00", ends: "17:00", days: [1, 2, 3, 4, 5, 6, 7] },
      ],
      [
        { person: "tom", shift: "day", from: "2026-10-01", to: null },
        { person: "nia", shift: "night", from: "2026-10-01", to: null },
        { person: "kai", shift: "far", from: "2026-10-01", to: null },
      ],
      { A: "America/Los_Angeles", B: "Asia/Tokyo" },
    );
    const dateIn = (ms: number, zone: string) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(ms);
    // Tuesday 6 October 2026, 02:00 in Los Angeles (09:00 UTC) = 18:00 in Tokyo
    const at = Date.UTC(2026, 9, 6, 9, 0);
    expect(onShiftAt(roster, at, dateIn).map((o) => [o.person_id, o.date])).toEqual([
      ["nia", "2026-10-05"],
    ]);
    // 10:00 in Los Angeles (17:00 UTC) = Wednesday 02:00 in Tokyo
    const later = Date.UTC(2026, 9, 6, 17, 0);
    expect(onShiftAt(roster, later, dateIn).map((o) => o.person_id)).toEqual(["tom"]);
    // 01:00 UTC Wednesday = 10:00 Tokyo, 18:00 Tuesday in LA
    const tokyo = Date.UTC(2026, 9, 7, 1, 0);
    expect(onShiftAt(roster, tokyo, dateIn).map((o) => o.person_id)).toEqual(["kai"]);
    expect(onShiftAt(roster, tokyo, dateIn, ["A"])).toEqual([]);
    // the end is not covered: 06:00 sharp in LA
    expect(onShiftAt(roster, Date.UTC(2026, 9, 6, 13, 0), dateIn)).toEqual([]);
  });
});
