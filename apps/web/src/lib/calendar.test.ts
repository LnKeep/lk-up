// The calendar's pure parts (contracts §63.6): placement by the work order's site zone, the
// month grid's edges, what a drop writes, the PM occurrences (no duplicate of a generated work
// order, forecasts for meter schedules) and the permission gates.

import { type Actor, occurrenceAfter } from "@lkup/schema";
import { ulid } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  addMonths,
  agendaDays,
  byDay,
  calendarOccurrences,
  dropPatch,
  dueDay,
  filterOccurrences,
  generatedFor,
  initials,
  inMonth,
  mayMoveOccurrence,
  mayMoveWorkOrder,
  mayReassign,
  meterOccurrences,
  monthGrid,
  parseCalParams,
  postponePatch,
  serializeCalParams,
  shiftDay,
  weekDays,
} from "./calendar.ts";
import { EMPTY_QUERY, parseListQuery } from "./list-query.ts";
import { WO_LIST_SPEC } from "./lists/work-orders.tsx";
import type { MeterReading } from "./meters.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const SITE = "01J000000000000000000SITE1";
const OTHER = "01J000000000000000000SITE2";
const ME = "01J0000000000000000PERSON1";
const ANN = "01J0000000000000000PERSON2";
const DAY = 86_400_000;

const tech: Actor = { person_id: ME, role: "technician", site_ids: [SITE] };
const manager: Actor = { person_id: ME, role: "manager", site_ids: [SITE] };
const operator: Actor = { person_id: ME, role: "operator", site_ids: [SITE] };

function end(day: string, zone: string): number {
  const ms = endOfDayMs(day, zone);
  if (ms === null) throw new Error(day);
  return ms;
}

describe("placement (contracts §63.1)", () => {
  it("puts a work order on the day of its due date in its site's zone, wherever the viewer is", () => {
    const due = end("2026-10-07", LA); // 23:59:59.999 in Los Angeles = 15:59 next day in Tokyo
    expect(dateInZone(due, TOKYO)).toBe("2026-10-08");
    expect(dueDay(due, LA)).toBe("2026-10-07");
    expect(dueDay(null, LA)).toBeNull();
    const items = [
      { id: "a", due, zone: LA },
      { id: "b", due: end("2026-10-08", TOKYO), zone: TOKYO },
      { id: "c", due: null, zone: LA },
    ];
    const days = weekDays("2026-10-07");
    const placed = byDay(items, (i) => dueDay(i.due, i.zone), days);
    expect(placed.get("2026-10-07")?.map((i) => i.id)).toEqual(["a"]);
    expect(placed.get("2026-10-08")?.map((i) => i.id)).toEqual(["b"]);
    expect([...placed.values()].flat()).toHaveLength(2);
  });

  it("weeks start on Monday; the agenda is seven days from the day", () => {
    expect(weekDays("2026-10-04")).toEqual([
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
      "2026-10-04",
    ]);
    expect(weekDays("2026-09-28")[0]).toBe("2026-09-28");
    expect(agendaDays("2026-12-29")).toEqual([
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
      "2027-01-04",
    ]);
    expect(shiftDay("week", "2026-10-01", 1)).toBe("2026-10-08");
    expect(shiftDay("agenda", "2026-10-01", -1)).toBe("2026-09-24");
    expect(shiftDay("team", "2026-10-01", -1)).toBe("2026-09-24");
  });

  it("the month grid: six Monday weeks around the month, its edges included", () => {
    const oct = monthGrid("2026-10-15");
    expect(oct).toHaveLength(42);
    expect(oct[0]).toBe("2026-09-28"); // 1 Oct 2026 is a Thursday
    expect(oct[41]).toBe("2026-11-08");
    expect(oct.filter((d) => inMonth(d, "2026-10-15"))).toHaveLength(31);
    // a month that starts on a Monday starts the grid
    expect(monthGrid("2027-02-10")[0]).toBe("2027-02-01");
    // a month that starts on a Sunday: the grid opens six days before
    expect(monthGrid("2026-11-30")[0]).toBe("2026-10-26");
    // a leap February
    expect(monthGrid("2028-02-01").filter((d) => inMonth(d, "2028-02-01"))).toHaveLength(29);
    expect(addMonths("2026-12-31", 1)).toBe("2027-01-01");
    expect(addMonths("2026-01-31", -1)).toBe("2025-12-01");
    expect(shiftDay("month", "2026-10-15", 1)).toBe("2026-11-01");
  });

  it("initials of a name", () => {
    expect(initials("Tom Hardy")).toBe("TH");
    expect(initials("  ana  maría  lópez ")).toBe("AL");
    expect(initials("Ömer")).toBe("Ö");
    expect(initials("")).toBe("");
  });

  it("the calendar's URL keys: defaults left out, junk dropped, the list's keys untouched", () => {
    expect(parseCalParams("")).toEqual({
      view: null,
      day: null,
      site: null,
      planned: true,
      by: null,
    });
    const p = parseCalParams("?view=month&day=2026-10-07&site=S1&planned=off&status=open");
    expect(p).toEqual({ view: "month", day: "2026-10-07", site: "S1", planned: false, by: null });
    // Contracts §88.2: Team week by shift
    const byShift = parseCalParams("view=team&by=shift");
    expect(byShift.by).toBe("shift");
    expect(serializeCalParams(byShift)).toBe("view=team&by=shift");
    expect(parseCalParams("by=team").by).toBeNull();
    expect(serializeCalParams(p)).toBe("view=month&day=2026-10-07&site=S1&planned=off");
    expect(serializeCalParams({ ...p, view: "week", planned: true, site: null, day: null })).toBe(
      "",
    );
    expect(parseCalParams("view=year&day=2026-02-30&site=a b").view).toBeNull();
    expect(parseCalParams("day=2026-02-30").day).toBeNull();
    expect(parseCalParams("site=a%20b").site).toBeNull();
    // the work order list reads the same URL and never sees the calendar's keys
    expect(parseListQuery("view=team&day=2026-10-07&status=open", WO_LIST_SPEC).filters).toEqual({
      status: ["open"],
    });
  });
});

describe("a drop (contracts §63.3)", () => {
  const wo = { due: end("2026-10-06", LA) - 3_600_000, assigneeId: ME, helperIds: [ANN] };

  it("sets due_at to the end of the target day in the work order's site zone", () => {
    expect(dropPatch(wo, { day: "2026-10-08" }, LA)).toEqual({ due_at: end("2026-10-08", LA) });
    // the same day but not its end (a due date set elsewhere): the drop writes the end of the day
    expect(dropPatch(wo, { day: "2026-10-06" }, LA)).toEqual({ due_at: end("2026-10-06", LA) });
    // already the end of that day: nothing to write
    expect(dropPatch({ ...wo, due: end("2026-10-06", LA) }, { day: "2026-10-06" }, LA)).toBeNull();
    // a work order without a due date (the tray)
    expect(dropPatch({ ...wo, due: null }, { day: "2026-10-09" }, TOKYO)).toEqual({
      due_at: end("2026-10-09", TOKYO),
    });
  });

  it("on a Team week row also sets the person; a helper who becomes the assignee leaves the helpers", () => {
    const at = { ...wo, due: end("2026-10-06", LA) };
    expect(dropPatch(at, { day: "2026-10-06", person: ME }, LA)).toBeNull();
    expect(dropPatch(at, { day: "2026-10-06", person: null }, LA)).toEqual({ assignee_id: null });
    expect(dropPatch(at, { day: "2026-10-07", person: ANN }, LA)).toEqual({
      due_at: end("2026-10-07", LA),
      assignee_id: ANN,
      helper_ids: [],
    });
    const other = "01J0000000000000000PERSON3";
    expect(dropPatch(at, { day: "2026-10-06", person: other }, LA)).toEqual({ assignee_id: other });
  });

  it("who may move a work order: technicians and up on their sites, open work only, operators never", () => {
    const fields = { site_id: SITE, status: "open", assignee_id: ME, due_at: 1 };
    expect(mayMoveWorkOrder(tech, fields, "open")).toBe(true);
    expect(mayMoveWorkOrder(tech, fields, "on_hold")).toBe(true);
    expect(mayMoveWorkOrder(manager, fields, "in_progress")).toBe(true);
    expect(mayMoveWorkOrder(tech, fields, "done")).toBe(false);
    expect(mayMoveWorkOrder(manager, fields, "closed")).toBe(false);
    expect(mayMoveWorkOrder(operator, fields, "open")).toBe(false);
    expect(mayMoveWorkOrder(null, fields, "open")).toBe(false);
    expect(mayMoveWorkOrder(tech, { ...fields, site_id: OTHER }, "open")).toBe(false);
    expect(mayReassign(tech, fields, ANN)).toBe(true);
    expect(mayReassign(operator, fields, ANN)).toBe(false);
  });
});

describe("PM occurrences (contracts §63.2)", () => {
  const start = end("2026-10-05", LA); // a Monday
  const weekly = {
    site_id: SITE,
    title: "Grease the filler",
    asset_id: null,
    assignee_id: ME,
    priority: "high",
    interval_count: 1,
    interval_unit: "week",
    start_at: start,
    mode: "fixed",
    lead_days: 3,
    active: true,
  };
  const from = end("2026-09-27", LA) + 1;
  const to = end("2026-11-08", LA);

  it("a calendar schedule's dates in the period, from its current due along its calendar", () => {
    const occ = calendarOccurrences("S", weekly, null, LA, from, to);
    expect(occ.map((o) => dateInZone(o.at, LA))).toEqual([
      "2026-10-05",
      "2026-10-12",
      "2026-10-19",
      "2026-10-26",
      "2026-11-02",
    ]);
    expect(occ.map((o) => o.next)).toEqual([true, false, false, false, false]);
    expect(occ[0]).toMatchObject({ scheduleId: "S", title: "Grease the filler", priority: "high" });
    expect(occ.every((o) => !o.forecast)).toBe(true);
    // a period that starts later
    const later = calendarOccurrences("S", weekly, null, LA, end("2026-10-20", LA), to);
    expect(later.map((o) => dateInZone(o.at, LA))).toEqual(["2026-10-26", "2026-11-02"]);
    // paused or deleted: none
    expect(calendarOccurrences("S", { ...weekly, active: false }, null, LA, from, to)).toEqual([]);
    expect(calendarOccurrences("S", { ...weekly, deleted_at: 1 }, null, LA, from, to)).toEqual([]);
    // a meter schedule is not a calendar
    expect(calendarOccurrences("S", { ...weekly, mode: "meter" }, null, LA, from, to)).toEqual([]);
  });

  it("an occurrence generated as a work order shows once, as the work order", () => {
    // fixed: the generator moved next_due_at past the generated date — nothing to hide
    const next = occurrenceAfter(start, start, 1, "week", LA);
    const generatedFixed = {
      ...weekly,
      next_due_at: next,
      last_work_order_id: ulid(start),
    };
    const fixed = calendarOccurrences("S", generatedFixed, start, LA, from, to);
    expect(fixed.map((o) => dateInZone(o.at, LA))[0]).toBe("2026-10-12");
    expect(fixed[0]?.next).toBe(true);
    // floating: the schedule still waits for the generated date while its work order is open
    const floating = { ...weekly, mode: "floating", last_work_order_id: ulid(start) };
    expect(generatedFor(floating, start)).toBe(true);
    const occ = calendarOccurrences("S", floating, start + 2 * DAY, LA, from, to);
    expect(occ.map((o) => dateInZone(o.at, LA))).toEqual([
      "2026-10-12",
      "2026-10-19",
      "2026-10-26",
      "2026-11-02",
    ]);
    // none of them is "the next" one: the generated date is, and it moves as the work order
    expect(occ.some((o) => o.next)).toBe(false);
    expect(generatedFor({ last_work_order_id: "not-a-ulid" }, start)).toBe(false);
  });

  it("a meter schedule's forecasts, marked; none without a rate", () => {
    const readings: MeterReading[] = [0, 10, 20].map((v, i) => ({
      id: `r${i}`,
      meter_id: "M",
      value: v * 10,
      read_at: start - (2 - i) * 10 * DAY,
      work_order_id: null,
      note: null,
      reset: false,
      by: null,
      at: start,
      retracted: false,
    }));
    // 200 h over 20 days: 10 h a day; due at 300, every 100 h → 10, 20, 30… days after the last
    const fields = {
      ...weekly,
      mode: "meter",
      meter_id: "M",
      meter_interval: 100,
      meter_due: 300,
      meter_lead: 0,
    };
    const occ = meterOccurrences("S", fields, readings, from, to);
    expect(occ.length).toBeGreaterThanOrEqual(3);
    expect(occ.every((o) => o.forecast && !o.next)).toBe(true);
    expect(occ.map((o) => o.value).slice(0, 3)).toEqual([300, 400, 500]);
    expect(occ[0]?.at).toBe(start + 10 * DAY);
    expect(meterOccurrences("S", fields, readings.slice(0, 1), from, to)).toEqual([]);
    expect(meterOccurrences("S", { ...fields, active: false }, readings, from, to)).toEqual([]);
    expect(meterOccurrences("S", weekly, readings, from, to)).toEqual([]);
  });

  it("only a calendar schedule's next date moves, by a manager, to the end of the new day", () => {
    const [first, second] = calendarOccurrences("S", weekly, null, LA, from, to);
    if (!first || !second) throw new Error("occurrences");
    expect(mayMoveOccurrence(manager, first, weekly)).toBe(true);
    expect(mayMoveOccurrence(manager, second, weekly)).toBe(false);
    expect(mayMoveOccurrence(tech, first, weekly)).toBe(false);
    expect(mayMoveOccurrence(operator, first, weekly)).toBe(false);
    expect(mayMoveOccurrence(manager, { ...first, forecast: true }, weekly)).toBe(false);
    expect(mayMoveOccurrence(manager, first, { ...weekly, site_id: OTHER })).toBe(false);
    expect(postponePatch(first, "2026-10-07", LA)).toEqual({ next_due_at: end("2026-10-07", LA) });
    expect(postponePatch(first, "2026-10-05", LA)).toBeNull();
  });

  it("the work order filters read on planned PM", () => {
    const occ = calendarOccurrences("S", weekly, null, LA, from, to);
    const ctx = {
      personId: ME,
      now: start,
      zoneOf: () => LA,
      places: {
        assetSet: (ids: readonly string[]) => new Set(ids),
        locationSet: (ids: readonly string[]) => new Set(ids),
        locationOfAsset: () => null,
        assetLabel: () => "",
      },
    };
    const q = (search: string) => parseListQuery(search, WO_LIST_SPEC);
    expect(filterOccurrences(occ, EMPTY_QUERY, ctx)).toHaveLength(5);
    expect(filterOccurrences(occ, q("status=open,in_progress,on_hold"), ctx)).toHaveLength(5);
    expect(filterOccurrences(occ, q("status=done"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("type=corrective"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("type=preventive&assignee=me"), ctx)).toHaveLength(5);
    expect(filterOccurrences(occ, q("assignee=unassigned"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("priority=low"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("pm=none"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("pm=S"), ctx)).toHaveLength(5);
    expect(filterOccurrences(occ, q("pm=T"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("q=grease"), ctx)).toHaveLength(5);
    expect(filterOccurrences(occ, q("q=pump"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("due=none"), ctx)).toEqual([]);
    expect(filterOccurrences(occ, q("asset=A1"), ctx)).toEqual([]);
  });
});
