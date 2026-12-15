// The timer and the estimate in the app (contracts §64): the running timers read off the replica,
// who runs or stops which, what a status change writes (Start starts, Hold and Done stop and log,
// a long run is left for the check, one running elsewhere is left alone), the check form of a
// long run, the estimate's parse and the suggestion's samples, and labour by person and day.

import type { Actor } from "@lkup/schema";
import type { AppendRow, EditableState, TimerRow } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { type LaborRow, laborByPersonBlock, laborByPersonTable } from "./reports.ts";
import {
  checkLongRun,
  elapsedText,
  estimateSamples,
  estimateSuggestion,
  laborMinutesByWo,
  longRunDays,
  mayRunTimer,
  mayStopTimer,
  parseEstimate,
  runningTimerOf,
  runningTimers,
  statusTimerWrites,
  timerOn,
} from "./timer.ts";

const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const WO = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const WO2 = "01JBBBBBBBBBBBBBBBBBBBBBB2";
const TOM = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const ANN = "01JDDDDDDDDDDDDDDDDDDDDDDD";
const MIA = "01JEEEEEEEEEEEEEEEEEEEEEEE";
const PM = "01JFFFFFFFFFFFFFFFFFFFFFFF";
const LA = "America/Los_Angeles";
const MIN = 60_000;
const T = Date.UTC(2026, 8, 30, 16, 0); // 09:00 in Los Angeles

function wo(extra: Record<string, unknown> = {}, id = WO): EditableState {
  return {
    cls: "editable",
    entity: "work_order",
    entity_id: id,
    fields: { site_id: SITE, title: "Belt", status: "open", assignee_id: TOM, ...extra },
    _clocks: {},
  };
}

function timerState(id: string, workOrderId: string, personId: string, startedAt: number | null) {
  return {
    cls: "editable" as const,
    entity: "work_timer",
    entity_id: id,
    fields: {
      site_id: SITE,
      work_order_id: workOrderId,
      person_id: personId,
      started_at: startedAt,
    },
    _clocks: {},
  };
}

const actor = (role: Actor["role"], person_id = TOM): Actor => ({
  person_id,
  role,
  site_ids: [SITE],
});

const timer = (startedAt: number | null, extra: Partial<TimerRow> = {}): TimerRow => ({
  id: "T1",
  site_id: SITE,
  work_order_id: WO,
  person_id: TOM,
  started_at: startedAt,
  ...extra,
});

describe("timers in the replica", () => {
  it("running ones, a person's running one wherever it runs, the pair's row", () => {
    const rows = [
      timerState("T1", WO, TOM, null),
      timerState("T2", WO2, TOM, T),
      timerState("T3", WO, ANN, T - MIN),
      {
        ...timerState("T4", WO, MIA, T),
        fields: { ...timerState("T4", WO, MIA, T).fields, deleted_at: 1 },
      },
    ];
    expect(runningTimers(rows).map((t) => t.id)).toEqual(["T3", "T2"]);
    expect(runningTimerOf(rows, TOM)?.work_order_id).toBe(WO2);
    expect(runningTimerOf(rows, MIA)).toBeNull();
    expect(timerOn(rows, WO, TOM)?.started_at).toBeNull();
    expect(timerOn(rows, WO, null)).toBeNull();
    expect(elapsedText(T, T + 42 * MIN + 59_000)).toBe("0:42");
    expect(elapsedText(T, T - 5)).toBe("0:00");
  });

  it("who runs and stops: technicians on their work orders, never operators here; managers stop anyone's", () => {
    expect(mayRunTimer(actor("technician"), wo())).toBe(true);
    expect(mayRunTimer(actor("operator"), wo())).toBe(false); // the section is not theirs
    expect(mayRunTimer(actor("technician"), wo({ site_id: "01JZZZZZZZZZZZZZZZZZZZZZZZ" }))).toBe(
      false,
    );
    const anns = timer(T, { person_id: ANN });
    expect(mayStopTimer(actor("technician"), wo(), anns)).toBe(false);
    expect(mayStopTimer(actor("manager", MIA), wo(), anns)).toBe(true);
    expect(mayStopTimer(actor("technician", ANN), wo(), anns)).toBe(true);
  });
});

describe("statusTimerWrites", () => {
  const base = {
    actor: actor("technician"),
    wo: wo(),
    id: "T1",
    now: T,
    timeZone: LA,
    rateAt: 30,
  };

  it("Start starts no timer (a person starts one with Start timer; contracts §64.2 as landed)", () => {
    for (const mine of [null, timer(null)]) {
      expect(statusTimerWrites({ ...base, to: "in_progress", mine, running: null })).toEqual([]);
    }
  });

  it("Hold and Done stop the actor's running timer with its labour; a run over 12 h is left for the check; Reopen does nothing", () => {
    const running = timer(T - 42 * MIN - 1);
    for (const to of ["on_hold", "done"] as const) {
      const writes = statusTimerWrites({ ...base, to, mine: running, running });
      expect(writes.map((w) => [w.entity, w.kind, w.payload.minutes ?? null])).toEqual([
        ["labor_entry", "append", 43],
        ["work_timer", "update", null],
      ]);
      expect(writes[0]?.payload.rate_at).toBe(30);
    }
    const long = timer(T - 12 * 60 * MIN - 1);
    expect(statusTimerWrites({ ...base, to: "done", mine: long, running: long })).toEqual([]);
    expect(statusTimerWrites({ ...base, to: "done", mine: timer(null), running: null })).toEqual(
      [],
    );
    expect(statusTimerWrites({ ...base, to: "open", mine: running, running })).toEqual([]);
    expect(statusTimerWrites({ ...base, actor: null, to: "done", mine: running, running })).toEqual(
      [],
    );
  });
});

describe("the check of a long run", () => {
  it("pre-fills each site day; a correction is whole hours and minutes, 0–24 h a day, at least a minute in all", () => {
    const start = Date.UTC(2026, 8, 30, 3, 0); // 20:00 on 29 Sep in Los Angeles
    const days = longRunDays(start, start + 14 * 60 * MIN, LA);
    expect(days.map((d) => [d.hours, d.mins])).toEqual([
      ["4", "0"],
      ["10", "0"],
    ]);
    expect(checkLongRun(days)).toEqual({
      days: [
        { worked_on: days[0]?.worked_on, minutes: 240 },
        { worked_on: days[1]?.worked_on, minutes: 600 },
      ],
    });
    const corrected = days.map((d, i) => (i === 1 ? { ...d, hours: "1", mins: "30" } : d));
    expect(checkLongRun(corrected)).toMatchObject({ days: [{ minutes: 240 }, { minutes: 90 }] });
    const skipped = days.map((d, i) => (i === 0 ? { ...d, hours: "", mins: "" } : d));
    expect(checkLongRun(skipped)).toMatchObject({ days: [{ minutes: 600 }] });
    expect(checkLongRun(days.map((d) => ({ ...d, hours: "0", mins: "0" })))).toEqual({
      problem: "nothing",
    });
    expect(checkLongRun([{ ...days[0], hours: "24", mins: "1" } as never])).toEqual({
      problem: "day_invalid",
      index: 0,
    });
    expect(checkLongRun([{ ...days[0], hours: "1", mins: "60" } as never])).toMatchObject({
      problem: "day_invalid",
    });
  });
});

describe("the estimate", () => {
  it("parses minutes or h:mm up to a week; empty is none", () => {
    expect(parseEstimate("")).toBeNull();
    expect(parseEstimate("  ")).toBeNull();
    expect(parseEstimate("45")).toBe(45);
    expect(parseEstimate("1:30")).toBe(90);
    expect(parseEstimate(" 168:00 ")).toBe(10_080);
    expect(parseEstimate("168:01")).toBeUndefined();
    expect(parseEstimate("0")).toBeUndefined();
    expect(parseEstimate("1.5")).toBeUndefined();
    expect(parseEstimate("1h")).toBeUndefined();
  });

  it("the suggestion averages the schedule's last done work orders with labour", () => {
    const row = (
      id: string,
      workOrderId: string,
      minutes: number,
      retracted = false,
    ): AppendRow => ({
      cls: "row",
      entity: "labor_entry",
      entity_id: id,
      op_id: id,
      hlc: id,
      actor_id: TOM,
      fields: { work_order_id: workOrderId, minutes, at: 1 },
      retracted_by: retracted ? "x" : null,
    });
    const minutes = laborMinutesByWo([
      row("a", "W1", 60),
      row("b", "W1", 20),
      row("c", "W2", 100),
      row("d", "W2", 999, true),
      row("e", "W3", 10),
    ]);
    expect([...minutes]).toEqual([
      ["W1", 80],
      ["W2", 100],
      ["W3", 10],
    ]);
    const done = (id: string, closed_at: number, extra: Record<string, unknown> = {}) =>
      wo({ status: "done", source_pm_id: PM, closed_at, ...extra }, id);
    const samples = estimateSamples(
      [
        done("W1", 3),
        done("W2", 2),
        done("W3", 1, { source_pm_id: "other" }),
        done("W4", 4, { status: "in_progress" }),
        done("W5", 5), // done without labour: a sample of 0, left out by the suggestion
      ],
      PM,
      minutes,
    );
    expect(samples).toEqual([
      { closed_at: 3, minutes: 80 },
      { closed_at: 2, minutes: 100 },
      { closed_at: 5, minutes: 0 },
    ]);
    expect(estimateSuggestion(samples)).toEqual({ minutes: 90, runs: 2 });
  });
});

describe("labour by person and day (contracts §64.5)", () => {
  it("sums each person's live entries per day in the zone; the table by name, then day", () => {
    const day1 = Date.UTC(2026, 8, 29, 7, 0); // 29 Sep 00:00 PDT
    const day2 = Date.UTC(2026, 8, 30, 7, 0);
    const entry = (
      id: string,
      person_id: string,
      worked_on: number,
      minutes: number,
      rate_at: number | null,
      live = true,
    ): LaborRow => ({
      id,
      work_order_id: WO,
      person_id,
      minutes,
      rate_at,
      worked_on,
      live,
    });
    const block = laborByPersonBlock(
      [
        entry("a", TOM, day1, 90, 30),
        entry("b", TOM, day1 + 3_600_000, 30, 30),
        entry("c", TOM, day2, 60, null),
        entry("d", ANN, day1, 45, 40),
        entry("e", ANN, day1, 600, 40, false), // retracted
        entry("f", ANN, Date.UTC(2026, 5, 1), 60, 40), // outside the period
      ],
      { from: Date.UTC(2026, 8, 1, 7), to: Date.UTC(2026, 9, 1, 7) },
      LA,
    );
    expect(block.rows).toEqual(
      [
        { person_id: TOM, day: day1, hours: 2, cost: 60, entries: 2 },
        { person_id: ANN, day: day1, hours: 0.75, cost: 30, entries: 1 },
        { person_id: TOM, day: day2, hours: 1, cost: 0, entries: 1 },
      ].sort((a, b) => a.day - b.day || a.person_id.localeCompare(b.person_id)),
    );
    expect(block.total_hours).toBe(3.75);
    expect(block.completeness).toEqual({ based_on: 4, gaps: [{ kind: "no_rate", count: 1 }] });
    const names = new Map([
      [TOM, "Tom"],
      [ANN, "Ann"],
    ]);
    const table = laborByPersonTable(block, (id) => names.get(id) ?? id, LA, {
      person: "Person",
      day: "Day",
      hours: "Labour (h)",
      cost: "Labour cost",
      entries: "Entries",
    });
    expect(table.rows).toEqual([
      ["Ann", "2026-09-29", "0.75", "30.00", "1"],
      ["Tom", "2026-09-29", "2", "60.00", "2"],
      ["Tom", "2026-09-30", "1", "0.00", "1"],
    ]);
  });
});
