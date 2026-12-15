// Contracts §171.3: the moments a machine's check is asked at and what is due now — the pure reader.
// Every moment, its window, the long-stop rule (a stop of 15 minutes or more holds everything back until
// it ends), `since`, the 7-day look-back, a night shift across midnight and the two clock-change
// weeks of Los Angeles; fast-check: the order of the rows changes nothing, a short stop changes nothing,
// a check at now leaves nothing due.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addCheckCounts,
  CHECK_LOOKBACK_DAYS,
  CHECK_MISSED_MIN_DEFAULT,
  CHECK_MOMENTS,
  CHECK_STOP_MIN_MS,
  type CheckMoment,
  type CheckMomentsInput,
  type CheckShift,
  type CheckStop,
  checkCounts,
  checkDue,
  checkDueAt,
  checkMoments,
  checkWhenOf,
  longStops,
} from "../src/check-due.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A UTC instant from `2026-10-21 07:10`. */
const utc = (s: string) => Date.parse(`${s.replace(" ", "T")}:00Z`);

const WEEK: number[] = [1, 2, 3, 4, 5, 6, 7];
const DAYSHIFT: CheckShift = { starts: "07:00", ends: "15:00", days: [1, 2, 3, 4, 5] };
const NIGHT: CheckShift = { starts: "22:00", ends: "06:00", days: WEEK };

function input(over: Partial<CheckMomentsInput> & { moments?: CheckMoment[] }): CheckMomentsInput {
  const { moments = [...CHECK_MOMENTS], ...rest } = over;
  return {
    when: over.when ?? { moments, since: 0 },
    now: utc("2026-10-21 12:00"),
    zone: "UTC",
    shifts: [],
    stops: [],
    washdowns: [],
    checks: [],
    ...rest,
  };
}

const ats = (i: CheckMomentsInput) => checkMoments(i).map((m) => m.at);
const kindsOf = (i: CheckMomentsInput) => checkMoments(i).map((m) => m.kinds);

describe("check_when is read defensively (contracts §171.2)", () => {
  it("a good value keeps its moments in the editor's order, since and N", () => {
    expect(
      checkWhenOf({ moments: ["after_stop", "shift_start"], since: 5, missed_min: 30 }),
    ).toEqual({
      moments: ["shift_start", "after_stop"],
      since: 5,
      missed_min: 30,
    });
  });
  it("malformed is null: not an object, no known moment, no since", () => {
    for (const bad of [
      null,
      undefined,
      "shift_start",
      [],
      {},
      { moments: [], since: 1 },
      { moments: ["lunch"], since: 1 },
      { moments: "shift_start", since: 1 },
      { moments: ["shift_start"] },
      { moments: ["shift_start"], since: "now" },
      { moments: ["shift_start"], since: Number.NaN },
    ]) {
      expect(checkWhenOf(bad)).toBeNull();
    }
  });
  it("an unknown moment is skipped, a bad N is the default", () => {
    expect(checkWhenOf({ moments: ["lunch", "washdown_done"], since: 1, missed_min: 3 })).toEqual({
      moments: ["washdown_done"],
      since: 1,
    });
    expect(checkWhenOf({ moments: ["washdown_done"], since: 1, missed_min: 481 })).toEqual({
      moments: ["washdown_done"],
      since: 1,
    });
    expect(checkWhenOf({ moments: ["washdown_done"], since: 1, missed_min: 7.5 })).toEqual({
      moments: ["washdown_done"],
      since: 1,
    });
  });
});

describe("shift start and shift end (the shifts of the machine's site)", () => {
  it("shift start: the start of each run, answered from the start, due by start + N", () => {
    const i = input({
      moments: ["shift_start"],
      shifts: [DAYSHIFT],
      now: utc("2026-10-21 07:10"),
    });
    const today = checkMoments(i).at(-1);
    expect(today).toEqual({
      at: utc("2026-10-21 07:00"),
      kinds: ["shift_start"],
      from: utc("2026-10-21 07:00"),
      by: utc("2026-10-21 08:00"),
    });
    // the days before it in the look-back (Thu 15 … Tue 20, weekdays only) are moments too
    expect(ats(i)).toEqual(["15", "16", "19", "20", "21"].map((d) => utc(`2026-10-${d} 07:00`)));
  });

  it("nothing is due before the start; a start is due from its instant", () => {
    const early = input({
      moments: ["shift_start"],
      shifts: [DAYSHIFT],
      now: utc("2026-10-21 06:59"),
      checks: [utc("2026-10-20 12:00")],
    });
    expect(checkDue(early)).toBeNull();
    const at = { ...early, now: utc("2026-10-21 07:00") };
    expect(checkDue(at)?.kinds).toEqual(["shift_start"]);
  });

  it("shift end: asked in the run's last N minutes («when finishing»), due by the end", () => {
    const i = input({
      moments: ["shift_end"],
      shifts: [DAYSHIFT],
      now: utc("2026-10-21 14:00"),
      checks: [utc("2026-10-21 13:59")],
    });
    // a check before end − N does not answer it …
    const m = checkMoments(i).at(-1);
    expect(m).toEqual({
      at: utc("2026-10-21 14:00"),
      kinds: ["shift_end"],
      from: utc("2026-10-21 14:00"),
      by: utc("2026-10-21 15:00"),
    });
    expect(checkDue(i)?.kinds).toEqual(["shift_end"]);
    // … and not yet asked a minute before
    expect(checkDue({ ...i, now: utc("2026-10-21 13:59") })).toBeNull();
    // a check at the end − N answers it
    expect(checkDue({ ...i, checks: [utc("2026-10-21 14:05")] })).toBeNull();
  });

  it("a shift shorter than N asks at its start, due by its end", () => {
    const short: CheckShift = { starts: "07:00", ends: "07:30", days: WEEK };
    const m = checkMoments(
      input({ moments: ["shift_end"], shifts: [short], now: utc("2026-10-21 07:10") }),
    ).at(-1);
    expect(m).toMatchObject({
      at: utc("2026-10-21 07:00"),
      from: utc("2026-10-21 07:00"),
      by: utc("2026-10-21 07:30"),
    });
  });

  it("N follows missed_min", () => {
    const i = input({
      when: { moments: ["shift_start", "shift_end"], since: 0, missed_min: 15 },
      shifts: [DAYSHIFT],
      now: utc("2026-10-21 14:50"),
    });
    const today = checkMoments(i).filter((m) => m.at >= utc("2026-10-21 00:00"));
    expect(today).toEqual([
      expect.objectContaining({ at: utc("2026-10-21 07:00"), by: utc("2026-10-21 07:15") }),
      expect.objectContaining({
        at: utc("2026-10-21 14:45"),
        kinds: ["shift_end"],
        by: utc("2026-10-21 15:00"),
      }),
    ]);
  });

  it("no shifts: no shift moments, the others still ask", () => {
    const i = input({
      moments: ["shift_start", "shift_end", "washdown_done"],
      washdowns: [utc("2026-10-21 05:50")],
      now: utc("2026-10-21 06:00"),
    });
    expect(kindsOf(i)).toEqual([["washdown_done"]]);
  });

  it("two shifts that start together are one moment; a shift's end and the next start are two", () => {
    const a: CheckShift = { starts: "07:00", ends: "15:00", days: WEEK };
    const b: CheckShift = { starts: "07:00", ends: "13:00", days: WEEK };
    const same = input({
      moments: ["shift_start"],
      shifts: [a, b],
      now: utc("2026-10-21 07:10"),
    });
    expect(checkMoments(same).at(-1)?.kinds).toEqual(["shift_start"]);
    expect(checkMoments(same).filter((m) => m.at === utc("2026-10-21 07:00"))).toHaveLength(1);
    const day: CheckShift = { starts: "07:00", ends: "15:00", days: WEEK };
    const eve: CheckShift = { starts: "15:00", ends: "23:00", days: WEEK };
    const both = input({
      moments: ["shift_start", "shift_end"],
      shifts: [day, eve],
      now: utc("2026-10-21 15:30"),
      checks: [utc("2026-10-21 06:00")],
    });
    const lateAfternoon = checkMoments(both).filter(
      (m) => m.at >= utc("2026-10-21 13:00") && m.at <= utc("2026-10-21 15:30"),
    );
    expect(lateAfternoon.map((m) => [m.at, m.kinds])).toEqual([
      [utc("2026-10-21 14:00"), ["shift_end"]],
      [utc("2026-10-21 15:00"), ["shift_start"]],
    ]);
  });

  it("a night shift across midnight: start at 22:00, end − N at 05:00 the next day", () => {
    const i = input({
      moments: ["shift_start", "shift_end"],
      shifts: [NIGHT],
      now: utc("2026-10-21 05:30"),
    });
    const last = checkMoments(i).slice(-2);
    expect(last.map((m) => [m.at, m.kinds, m.by])).toEqual([
      [utc("2026-10-20 22:00"), ["shift_start"], utc("2026-10-20 23:00")],
      [utc("2026-10-21 05:00"), ["shift_end"], utc("2026-10-21 06:00")],
    ]);
  });
});

describe("a shift across the clock changes of Los Angeles", () => {
  const LA = "America/Los_Angeles";
  it("fall back (1 Nov 2026): the night that starts on Saturday is 9 hours long", () => {
    // 31 Oct 22:00 PDT = 1 Nov 05:00 UTC; 1 Nov 06:00 PST = 14:00 UTC; end − 60 min = 13:00 UTC
    const i = input({
      moments: ["shift_start", "shift_end"],
      zone: LA,
      shifts: [NIGHT],
      now: utc("2026-11-01 14:30"),
    });
    const moments = checkMoments(i).filter((m) => m.at >= utc("2026-11-01 00:00"));
    expect(moments.map((m) => [m.at, m.kinds])).toEqual([
      [utc("2026-11-01 05:00"), ["shift_start"]],
      [utc("2026-11-01 13:00"), ["shift_end"]],
    ]);
    expect(moments[1]?.by).toBe(utc("2026-11-01 14:00"));
  });

  it("spring forward (8 Mar 2026): the night that starts on Saturday is 7 hours long", () => {
    // 7 Mar 22:00 PST = 8 Mar 06:00 UTC; 8 Mar 06:00 PDT = 13:00 UTC; end − 60 min = 12:00 UTC
    const i = input({
      moments: ["shift_start", "shift_end"],
      zone: LA,
      shifts: [NIGHT],
      now: utc("2026-03-08 13:30"),
    });
    const moments = checkMoments(i).filter((m) => m.at >= utc("2026-03-08 00:00"));
    expect(moments.map((m) => [m.at, m.kinds])).toEqual([
      [utc("2026-03-08 06:00"), ["shift_start"]],
      [utc("2026-03-08 12:00"), ["shift_end"]],
    ]);
  });

  it("the morning shift is 07:00 local on both sides of the change", () => {
    const i = input({
      moments: ["shift_start"],
      zone: LA,
      shifts: [{ starts: "07:00", ends: "15:00", days: WEEK }],
      now: utc("2026-11-02 16:00"),
    });
    const starts = ats(i).filter((t) => t >= utc("2026-10-30 00:00"));
    expect(starts).toEqual([
      utc("2026-10-30 14:00"), // Fri, PDT
      utc("2026-10-31 14:00"), // Sat, PDT
      utc("2026-11-01 15:00"), // Sun, PST
      utc("2026-11-02 15:00"), // Mon, PST
    ]);
  });
});

describe("a washdown", () => {
  it("is a moment at its time, answered from it, due by + N; two kinds at one instant are one", () => {
    const i = input({
      moments: ["washdown_done", "shift_start"],
      shifts: [{ starts: "05:50", ends: "13:00", days: WEEK }],
      washdowns: [utc("2026-10-21 05:50")],
      now: utc("2026-10-21 06:00"),
      checks: [utc("2026-10-20 23:00")],
    });
    const m = checkMoments(i).at(-1);
    expect(m).toEqual({
      at: utc("2026-10-21 05:50"),
      kinds: ["shift_start", "washdown_done"],
      from: utc("2026-10-21 05:50"),
      by: utc("2026-10-21 06:50"),
    });
  });

  it("lists the kinds oldest first, each once, and since the oldest", () => {
    const i = input({
      moments: ["washdown_done", "shift_start"],
      shifts: [{ starts: "06:00", ends: "14:00", days: WEEK }],
      washdowns: [utc("2026-10-21 05:30"), utc("2026-10-21 06:30")],
      now: utc("2026-10-21 07:00"),
      checks: [utc("2026-10-20 23:00")],
    });
    const due = checkDue(i);
    expect(due?.kinds).toEqual(["washdown_done", "shift_start"]);
    expect(due?.since).toBe(utc("2026-10-21 05:30"));
  });

  it("a Friday washdown still asks on Monday (the 7-day look-back); an 8-day-old one does not", () => {
    const monday = utc("2026-10-19 06:00");
    const friday = utc("2026-10-16 15:00");
    expect(
      checkDue(input({ moments: ["washdown_done"], washdowns: [friday], now: monday }))?.kinds,
    ).toEqual(["washdown_done"]);
    const old = utc("2026-10-11 15:00");
    expect(
      checkDue(input({ moments: ["washdown_done"], washdowns: [old], now: monday })),
    ).toBeNull();
    expect(CHECK_LOOKBACK_DAYS).toBe(7);
  });

  it("is not asked when the check does not ask after a washdown", () => {
    const i = input({ moments: ["after_stop"], washdowns: [utc("2026-10-21 05:50")] });
    expect(checkMoments(i)).toEqual([]);
  });
});

describe("after a stop", () => {
  const stop = (a: string, b: string | null): CheckStop => ({
    started_at: utc(`2026-10-21 ${a}`),
    ended_at: b === null ? null : utc(`2026-10-21 ${b}`),
  });

  it("is asked at the stop's end, answered from max(start, end − N), due by end + N", () => {
    const i = input({
      moments: ["after_stop"],
      stops: [stop("10:00", "10:40")],
      now: utc("2026-10-21 10:45"),
    });
    expect(checkMoments(i)).toEqual([
      {
        at: utc("2026-10-21 10:40"),
        kinds: ["after_stop"],
        from: utc("2026-10-21 10:00"),
        by: utc("2026-10-21 11:40"),
      },
    ]);
    expect(checkDue(i)?.kinds).toEqual(["after_stop"]);
    // N = 15: the window is the stop's last 15 minutes
    const n15 = input({
      when: { moments: ["after_stop"], since: 0, missed_min: 15 },
      stops: [stop("10:00", "11:00")],
      now: utc("2026-10-21 11:05"),
    });
    expect(checkMoments(n15)[0]?.from).toBe(utc("2026-10-21 10:45"));
  });

  it("a stop that ended by a person or by the device asks alike (the source is not read)", () => {
    // the same two rows; the type carries no source
    const a = input({
      moments: ["after_stop"],
      stops: [stop("10:00", "10:20")],
      now: utc("2026-10-21 10:30"),
    });
    expect(checkDue(a)?.kinds).toEqual(["after_stop"]);
  });

  it("a stop shorter than 15 minutes asks nothing (a device's jam)", () => {
    for (const end of ["10:01", "10:10", "10:14"]) {
      const i = input({
        moments: ["after_stop"],
        stops: [stop("10:00", end)],
        now: utc("2026-10-21 10:30"),
      });
      expect(checkMoments(i)).toEqual([]);
    }
    const exactly = input({
      moments: ["after_stop"],
      stops: [stop("10:00", "10:15")],
      now: utc("2026-10-21 10:30"),
    });
    expect(checkMoments(exactly)).toHaveLength(1);
    expect(CHECK_STOP_MIN_MS).toBe(15 * MIN);
  });

  it("overlapping stops are one: two of 10 minutes that overlap are a long one", () => {
    const i = input({
      moments: ["after_stop"],
      stops: [stop("10:00", "10:10"), stop("10:05", "10:18")],
      now: utc("2026-10-21 10:30"),
    });
    expect(ats(i)).toEqual([utc("2026-10-21 10:18")]);
    // a long stop and one inside it are one moment
    const nested = input({
      moments: ["after_stop"],
      stops: [stop("10:00", "11:00"), stop("10:20", "10:30")],
      now: utc("2026-10-21 11:30"),
    });
    expect(ats(nested)).toEqual([utc("2026-10-21 11:00")]);
    // two separate long stops are two
    const two = input({
      moments: ["after_stop"],
      stops: [stop("08:00", "08:30"), stop("10:00", "10:30")],
      now: utc("2026-10-21 11:30"),
    });
    expect(ats(two)).toEqual([utc("2026-10-21 08:30"), utc("2026-10-21 10:30")]);
    // …but a moment still unanswered with its window open when the next stop starts moves on to
    // that stop's end (09:30 + 60 min is after 10:00)
    const chained = input({
      moments: ["after_stop"],
      stops: [stop("09:00", "09:30"), stop("10:00", "10:30")],
      now: utc("2026-10-21 11:30"),
    });
    expect(ats(chained)).toEqual([utc("2026-10-21 10:30")]);
  });

  it("longStops: merged, sorted, the short ones dropped, an ongoing one open-ended", () => {
    expect(
      longStops([stop("10:00", null), stop("08:00", "08:05"), stop("07:00", "07:40")]),
    ).toEqual([
      { start: utc("2026-10-21 07:00"), end: utc("2026-10-21 07:40") },
      { start: utc("2026-10-21 10:00"), end: Number.POSITIVE_INFINITY },
    ]);
  });

  it("while a stop lasts nothing is due: the moments inside it are held back", () => {
    const i = input({
      moments: ["shift_start", "after_stop", "washdown_done"],
      shifts: [DAYSHIFT],
      washdowns: [utc("2026-10-21 07:30")],
      stops: [stop("06:30", null)],
      now: utc("2026-10-21 09:00"),
      checks: [utc("2026-10-20 12:00")],
    });
    expect(checkDue(i)).toBeNull();
    // …even a stop that began a minute ago
    const fresh = input({
      moments: ["shift_start"],
      shifts: [DAYSHIFT],
      stops: [stop("07:29", null)],
      now: utc("2026-10-21 07:30"),
      checks: [utc("2026-10-20 12:00")],
    });
    expect(checkDue(fresh)).toBeNull();
  });

  it("a moment inside a stop moves to its end and is answered as after_stop is", () => {
    const i = input({
      moments: ["shift_start"],
      shifts: [DAYSHIFT],
      stops: [stop("06:30", "07:45")],
      now: utc("2026-10-21 07:50"),
      checks: [utc("2026-10-20 12:00")],
    });
    expect(checkMoments(i).at(-1)).toEqual({
      at: utc("2026-10-21 07:45"),
      kinds: ["shift_start"],
      from: utc("2026-10-21 06:45"),
      by: utc("2026-10-21 08:45"),
    });
    expect(checkDue(i)?.since).toBe(utc("2026-10-21 07:45"));
    // asking after a stop too: one moment at the stop's end carrying both kinds
    const both = {
      ...i,
      when: { moments: ["shift_start", "after_stop"] as CheckMoment[], since: 0 },
    };
    expect(checkMoments(both).at(-1)?.kinds).toEqual(["shift_start", "after_stop"]);
  });

  it("an unanswered moment whose window is still open when a stop starts moves to the stop's end", () => {
    const stopFrom0730 = [stop("07:30", "08:30")];
    const moved = input({
      moments: ["shift_start"],
      shifts: [DAYSHIFT],
      stops: stopFrom0730,
      now: utc("2026-10-21 09:00"),
      checks: [utc("2026-10-20 12:00")],
    });
    expect(checkMoments(moved).at(-1)?.at).toBe(utc("2026-10-21 08:30"));
    // answered before the stop: it stays where it was, on time
    const answered = { ...moved, checks: [utc("2026-10-21 07:10")] };
    expect(checkMoments(answered).at(-1)?.at).toBe(utc("2026-10-21 07:00"));
    expect(checkDue(answered)).toBeNull();
    // the window had closed (missed) when the stop started: it stays, and is still due
    const late = { ...moved, stops: [stop("08:10", "08:40")] };
    expect(checkMoments(late).at(-1)?.at).toBe(utc("2026-10-21 07:00"));
    expect(checkDue(late)?.since).toBe(utc("2026-10-21 07:00"));
  });

  it("a check in the stop's last N minutes answers its end: the operator checks before the restart", () => {
    const base = input({
      when: { moments: ["after_stop"], since: 0, missed_min: 15 },
      stops: [stop("10:00", "11:00")],
      now: utc("2026-10-21 11:05"),
    });
    expect(checkDue({ ...base, checks: [utc("2026-10-21 10:50")] })).toBeNull();
    expect(checkDue({ ...base, checks: [utc("2026-10-21 10:30")] })?.kinds).toEqual(["after_stop"]);
    // a check after the restart answers it too (late or not)
    expect(checkDue({ ...base, checks: [utc("2026-10-21 11:02")] })).toBeNull();
  });

  it("a moment moved by a stop is answered by a check made before the restart", () => {
    const i = input({
      when: { moments: ["shift_start"], since: 0, missed_min: 15 },
      shifts: [DAYSHIFT],
      stops: [stop("06:30", "07:45")],
      now: utc("2026-10-21 07:50"),
      checks: [utc("2026-10-20 12:00"), utc("2026-10-21 07:40")],
    });
    expect(checkDue(i)).toBeNull();
  });
});

describe("a check clears, a late check clears, retired and down are never asked", () => {
  const i = input({
    moments: ["washdown_done"],
    washdowns: [utc("2026-10-21 05:50")],
    now: utc("2026-10-21 09:00"),
  });
  it("a check from the moment's start clears it, even hours late", () => {
    expect(checkDue(i)?.kinds).toEqual(["washdown_done"]);
    expect(checkDue({ ...i, checks: [utc("2026-10-21 05:50")] })).toBeNull();
    expect(checkDue({ ...i, checks: [utc("2026-10-21 08:59")] })).toBeNull();
    // one before the washdown does not
    expect(checkDue({ ...i, checks: [utc("2026-10-21 05:49")] })?.kinds).toEqual(["washdown_done"]);
  });
  it("a check clears the older moments too, and only the ones it follows", () => {
    const two = input({
      moments: ["washdown_done"],
      washdowns: [utc("2026-10-21 05:50"), utc("2026-10-21 08:00")],
      now: utc("2026-10-21 09:00"),
      checks: [utc("2026-10-21 06:10")],
    });
    expect(checkDue(two)?.since).toBe(utc("2026-10-21 08:00"));
  });
  it("retired and down machines are never asked", () => {
    for (const status of ["retired", "down"]) expect(checkDue({ ...i, status })).toBeNull();
    for (const status of ["operational", "degraded", null, undefined]) {
      expect(checkDue({ ...i, status })?.kinds).toEqual(["washdown_done"]);
    }
  });
});

describe("since hides the moments before it; the default N is an hour", () => {
  it("a moment before since asks nothing", () => {
    const washdowns = [utc("2026-10-21 05:50"), utc("2026-10-21 07:50")];
    const i = input({
      when: { moments: ["washdown_done"], since: utc("2026-10-21 06:00") },
      washdowns,
      now: utc("2026-10-21 09:00"),
    });
    expect(ats(i)).toEqual([utc("2026-10-21 07:50")]);
    // the moment at since itself is asked
    const at = {
      ...i,
      when: { moments: ["washdown_done" as const], since: utc("2026-10-21 05:50") },
    };
    expect(ats(at)).toEqual(washdowns);
  });
  it("N is 60 minutes unless set", () => {
    expect(CHECK_MISSED_MIN_DEFAULT).toBe(60);
    const m = checkMoments(
      input({
        moments: ["washdown_done"],
        washdowns: [utc("2026-10-21 05:50")],
        now: utc("2026-10-21 06:00"),
      }),
    )[0];
    expect(m?.by).toBe(utc("2026-10-21 06:50"));
  });
});

describe("checkDueAt", () => {
  it("only moments whose instant has come, none when nothing is due", () => {
    const moments = [
      { at: 100, kinds: ["washdown_done" as const], from: 100, by: 200 },
      { at: 300, kinds: ["shift_start" as const], from: 300, by: 400 },
    ];
    expect(checkDueAt(moments, [], 99)).toBeNull();
    expect(checkDueAt(moments, [], 100)?.kinds).toEqual(["washdown_done"]);
    expect(checkDueAt(moments, [], 350)).toMatchObject({
      kinds: ["washdown_done", "shift_start"],
      since: 100,
    });
    expect(checkDueAt(moments, [350], 350)).toBeNull();
  });
});

// ----- properties -----

const arbShift: fc.Arbitrary<CheckShift> = fc
  .record({
    s: fc.integer({ min: 0, max: 23 }),
    len: fc.integer({ min: 1, max: 12 }),
    days: fc.subarray(WEEK, { minLength: 1 }),
  })
  .map(({ s, len, days }) => ({
    starts: `${String(s).padStart(2, "0")}:00`,
    ends: `${String((s + len) % 24).padStart(2, "0")}:00`,
    days,
  }));

const NOW = utc("2026-10-21 12:00");
const arbTime = fc.integer({ min: NOW - 9 * DAY, max: NOW });
const arbStop: fc.Arbitrary<CheckStop> = fc
  .record({
    start: arbTime,
    len: fc.integer({ min: 0, max: 5 * HOUR }),
    open: fc.boolean(),
  })
  .map(({ start, len, open }) => ({
    started_at: start,
    ended_at: open && start > NOW - 2 * HOUR ? null : Math.min(NOW, start + len),
  }));

const arbInput: fc.Arbitrary<CheckMomentsInput> = fc
  .record({
    moments: fc.subarray([...CHECK_MOMENTS], { minLength: 1 }),
    missed: fc.constantFrom(5, 15, 60, 240),
    since: fc.integer({ min: 0, max: NOW }),
    zone: fc.constantFrom("UTC", "America/Los_Angeles", "Europe/Madrid"),
    shifts: fc.array(arbShift, { maxLength: 3 }),
    stops: fc.array(arbStop, { maxLength: 4 }),
    washdowns: fc.array(arbTime, { maxLength: 4 }),
    checks: fc.array(arbTime, { maxLength: 4 }),
  })
  .map((r) => ({
    when: { moments: r.moments, since: r.since, missed_min: r.missed },
    now: NOW,
    zone: r.zone,
    shifts: r.shifts,
    stops: r.stops,
    washdowns: r.washdowns,
    checks: r.checks,
  }));

/** A rotation by `seed`: a different order of the same rows. */
const shuffled = <T>(xs: readonly T[], seed: number): T[] => {
  const k = xs.length === 0 ? 0 : seed % xs.length;
  return [...xs.slice(k), ...xs.slice(0, k)];
};

describe("checkCounts: asked, on time, missed (contracts §171.3, part 8b)", () => {
  const counts = (i: CheckMomentsInput, within?: (at: number) => boolean) =>
    checkCounts(checkMoments(i), i.checks, i.now, within);

  it("a check inside the window is on time; with none and the minutes run out, missed; before that, pending", () => {
    // washdowns at 05:00, 07:00, 08:30, 09:50 with N = 60 and now = 10:00
    const base = input({
      moments: ["washdown_done"],
      washdowns: ["05:00", "07:00", "08:30", "09:50"].map((t) => utc(`2026-10-21 ${t}`)),
      now: utc("2026-10-21 10:00"),
    });
    // a check at 05:20 answers 05:00 only (06:00 is its by); 07:00 and 08:30 pass with none
    const done = { ...base, checks: [utc("2026-10-21 05:20")] };
    expect(counts(done)).toEqual({ asked: 4, onTime: 1, missed: 2 });
    // the 09:50 washdown is pending: its hour is not over; asked − onTime − missed
    expect(counts(done).asked - counts(done).onTime - counts(done).missed).toBe(1);
    // no checks at all: three missed, one pending
    expect(counts(base)).toEqual({ asked: 4, onTime: 0, missed: 3 });
    // 08:30's hour ends at 09:30: exactly at its by it is still pending, a minute later missed
    expect(counts({ ...base, now: utc("2026-10-21 09:30") })).toEqual({
      asked: 3,
      onTime: 0,
      missed: 2,
    });
    expect(counts({ ...base, now: utc("2026-10-21 09:31") }).missed).toBe(3);
  });

  it("a late check clears the scan but the moment stays missed; a check before the moment answers nothing", () => {
    const i = input({
      moments: ["washdown_done"],
      washdowns: [utc("2026-10-21 08:00")],
      now: utc("2026-10-21 12:00"),
      checks: [utc("2026-10-21 10:30")],
    });
    expect(checkDue(i)).toBeNull(); // nothing to do any more …
    expect(counts(i)).toEqual({ asked: 1, onTime: 0, missed: 1 }); // … and still missed
    // a check made before the washdown is no answer
    const before = { ...i, checks: [utc("2026-10-21 07:59")] };
    expect(counts(before)).toEqual({ asked: 1, onTime: 0, missed: 1 });
    expect(checkDue(before)?.kinds).toEqual(["washdown_done"]);
    // exactly at the moment and exactly at its by: both on time
    for (const at of ["08:00", "09:00"]) {
      expect(counts({ ...i, checks: [utc(`2026-10-21 ${at}`)] })).toEqual({
        asked: 1,
        onTime: 1,
        missed: 0,
      });
    }
  });

  it("one check answers every moment it falls in: a washdown at 05:50 and a shift start at 06:00 are two asked, two on time", () => {
    const i = input({
      moments: ["washdown_done", "shift_start"],
      shifts: [{ starts: "06:00", ends: "14:00", days: WEEK }],
      washdowns: [utc("2026-10-21 05:50")],
      now: utc("2026-10-21 12:00"),
      checks: [utc("2026-10-21 06:10")],
    });
    // today's two moments (the look-back's earlier shift starts are asked too: no check, all missed)
    const today = (at: number) => at >= utc("2026-10-21 00:00");
    expect(counts(i, today)).toEqual({ asked: 2, onTime: 2, missed: 0 });
  });

  it("moments before since are not asked, a site without shifts asks only the others, a retired machine nothing", () => {
    const base = input({
      moments: ["shift_start", "washdown_done"],
      washdowns: [utc("2026-10-20 08:00"), utc("2026-10-21 08:00")],
      now: utc("2026-10-21 12:00"),
    });
    // no shifts: the two washdowns, both past their hour
    expect(counts(base)).toEqual({ asked: 2, onTime: 0, missed: 2 });
    // since the 21st: the washdown of the 20th asks nothing
    const late = { ...base, when: { moments: base.when.moments, since: utc("2026-10-21 00:00") } };
    expect(counts(late)).toEqual({ asked: 1, onTime: 0, missed: 1 });
    expect(counts({ ...base, status: "retired" })).toEqual({ asked: 0, onTime: 0, missed: 0 });
    expect(counts({ ...base, status: "down" })).toEqual({ asked: 0, onTime: 0, missed: 0 });
  });

  it("a long stop's moment is answered by a check before the restart; the period filter picks moments by their instant; counts add", () => {
    const i = input({
      moments: ["after_stop"],
      stops: [{ started_at: utc("2026-10-21 02:00"), ended_at: utc("2026-10-21 03:00") }],
      now: utc("2026-10-21 12:00"),
      checks: [utc("2026-10-21 02:30")], // in the stop's last hour (before the restart)
    });
    expect(counts(i)).toEqual({ asked: 1, onTime: 1, missed: 0 });
    const yesterday = (at: number) => at < utc("2026-10-21 00:00");
    expect(counts(i, yesterday)).toEqual({ asked: 0, onTime: 0, missed: 0 });
    expect(
      addCheckCounts({ asked: 2, onTime: 1, missed: 1 }, { asked: 3, onTime: 3, missed: 0 }),
    ).toEqual({ asked: 5, onTime: 4, missed: 1 });
  });

  it("moments later than now are not asked", () => {
    const moments = checkMoments(
      input({
        moments: ["washdown_done"],
        washdowns: [utc("2026-10-21 13:00")],
        now: utc("2026-10-21 12:00"),
      }),
    );
    expect(moments).toEqual([]);
    // the function itself also leaves out a moment of the future it is handed
    expect(
      checkCounts(
        [{ at: utc("2026-10-21 13:00"), kinds: ["washdown_done"], from: 0, by: 1 }],
        [],
        utc("2026-10-21 12:00"),
      ),
    ).toEqual({ asked: 0, onTime: 0, missed: 0 });
  });
});

describe("properties", () => {
  it("the order of the input rows changes nothing", () => {
    fc.assert(
      fc.property(arbInput, fc.nat(1000), (i, seed) => {
        const reversed: CheckMomentsInput = {
          ...i,
          shifts: [...i.shifts].reverse(),
          stops: [...i.stops].reverse(),
          washdowns: [...i.washdowns].reverse(),
          checks: [...i.checks].reverse(),
        };
        const mixed: CheckMomentsInput = {
          ...i,
          shifts: shuffled(i.shifts, seed),
          stops: shuffled(i.stops, seed),
          washdowns: shuffled(i.washdowns, seed),
          checks: shuffled(i.checks, seed),
        };
        expect(checkMoments(reversed)).toEqual(checkMoments(i));
        expect(checkMoments(mixed)).toEqual(checkMoments(i));
        expect(checkDue(reversed)).toEqual(checkDue(i));
      }),
      { numRuns: 200 },
    );
  });

  it("a stop shorter than 15 minutes that touches no other stop changes nothing", () => {
    fc.assert(
      fc.property(
        arbInput,
        arbTime,
        fc.integer({ min: 0, max: CHECK_STOP_MIN_MS - 1 }),
        (i, start, len) => {
          const end = start + len;
          const short: CheckStop = { started_at: start, ended_at: end };
          const touches = i.stops.some(
            (s) => s.started_at <= end && (s.ended_at === null || s.ended_at >= start),
          );
          fc.pre(!touches);
          expect(checkMoments({ ...i, stops: [...i.stops, short] })).toEqual(checkMoments(i));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a check at now leaves nothing due, and moments are oldest first, none after now, none before since", () => {
    fc.assert(
      fc.property(arbInput, (i) => {
        expect(checkDue({ ...i, checks: [...i.checks, i.now] })).toBeNull();
        const moments = checkMoments(i);
        for (const [n, m] of moments.entries()) {
          expect(m.at).toBeLessThanOrEqual(i.now);
          expect(m.from).toBeLessThanOrEqual(m.at);
          expect(m.at).toBeLessThanOrEqual(m.by);
          if (n > 0) expect(m.at).toBeGreaterThan(moments[n - 1]?.at ?? 0);
        }
        const hidden = checkMoments({ ...i, status: "retired" });
        expect(hidden).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it("an ongoing long stop holds everything back", () => {
    fc.assert(
      fc.property(arbInput, (i) => {
        const ongoing: CheckStop = { started_at: i.now - 20 * MIN, ended_at: null };
        const due = checkDue({ ...i, stops: [...i.stops, ongoing] });
        for (const m of due?.moments ?? []) {
          // whatever is due lies before the stop began, with its window shut by then (missed)
          expect(m.at).toBeLessThan(ongoing.started_at);
          expect(m.by).toBeLessThanOrEqual(ongoing.started_at);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("counts: on time + missed never exceed asked, a check at now moves nothing to missed, the order of the checks changes nothing", () => {
    fc.assert(
      fc.property(arbInput, fc.nat(1000), (i, seed) => {
        const moments = checkMoments(i);
        const c = checkCounts(moments, i.checks, i.now);
        expect(c.asked).toBe(moments.length);
        expect(c.onTime + c.missed).toBeLessThanOrEqual(c.asked);
        const more = checkCounts(moments, [...i.checks, i.now], i.now);
        expect(more.asked).toBe(c.asked);
        expect(more.missed).toBe(c.missed);
        expect(more.onTime).toBeGreaterThanOrEqual(c.onTime);
        expect(checkCounts(moments, shuffled(i.checks, seed), i.now)).toEqual(c);
      }),
      { numRuns: 200 },
    );
  });
});
