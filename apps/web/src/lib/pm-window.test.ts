// PM in the stop window (contracts §163): which planned checks a stopped machine lists — the scope
// of a machine and of what is under it, the 14-day edge in site days, an overdue date, the dates
// that already have an order (any status, a removed one too), the schedules that have an open order,
// paused, deleted and meter schedules, a date an absorber covers, a round and an absorber (listed,
// no create), the order, the cap — and the order «Do it now» would make: the generator's id (its
// time is the planned date) and the payload dated at the end of today in the site's zone.

import { endOfDayMs } from "@lkup/schema/report-data";
import type { EditableState } from "@lkup/sync";
import { ulidTime } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  PM_WINDOW_DAYS,
  PM_WINDOW_SHOWN,
  type PmWindowSources,
  pmWindowItems,
  pmWindowOf,
  pmWindowOrderId,
  siteDaysBetween,
  windowScope,
} from "./pm-window.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 21, 12);
const ZONE = "UTC";
const SITE = "01J00000000000000000000S1T";

/** A 26-character Crockford id ending in `tag`. */
const id = (tag: string): string => `01J${tag.toUpperCase().padStart(23, "0")}`;

function editable(
  entity: string,
  entityId: string,
  fields: Record<string, unknown>,
): EditableState {
  return { cls: "editable", entity, entity_id: entityId, fields, _clocks: {} };
}

/** The end of the site day `n` days from today (UTC site): what a form's first due date stores. */
const endOfDay = (n: number): number => {
  const d = new Date(NOW + n * DAY).toISOString().slice(0, 10);
  return endOfDayMs(d, ZONE) as number;
};

const MACHINE = id("M1");
const GEARBOX = id("G1");
const POSITION = id("P1");
const OTHER = id("M2");

const ASSETS = [
  editable("asset", MACHINE, { site_id: SITE, kind: "machine", name: "Filler" }),
  editable("asset", GEARBOX, { site_id: SITE, kind: "sub_assembly", parent_id: MACHINE }),
  editable("asset", POSITION, { site_id: SITE, kind: "position", parent_id: GEARBOX }),
  editable("asset", OTHER, { site_id: SITE, kind: "machine", name: "Capper" }),
];

function schedule(
  tag: string,
  dueInDays: number,
  over: Record<string, unknown> = {},
): EditableState {
  return editable("pm_schedule", id(tag), {
    site_id: SITE,
    title: `Check ${tag}`,
    asset_id: MACHINE,
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    start_at: endOfDay(dueInDays),
    lead_days: 3,
    active: true,
    ...over,
  });
}

function order(
  scheduleTag: string,
  due: number,
  over: Record<string, unknown> = {},
  orderId = `01J${String(due).padStart(23, "0").slice(-23)}`,
): EditableState {
  return editable("work_order", orderId, {
    site_id: SITE,
    type: "preventive",
    status: "open",
    title: "x",
    source_pm_id: id(scheduleTag),
    due_at: due,
    ...over,
  });
}

function sources(
  schedules: EditableState[],
  workOrders: EditableState[] = [],
  assetId = MACHINE,
  now = NOW,
): PmWindowSources {
  return {
    assetId,
    assets: ASSETS,
    schedules,
    workOrders,
    zoneOf: () => ZONE,
    rows: { get: () => undefined },
    now,
  };
}

const tags = (src: PmWindowSources) => pmWindowItems(src).map((i) => i.scheduleId);

describe("the scope of a stop (contracts §163.1, §154)", () => {
  it("a machine counts what is under it; a part counts itself only; other machines never", () => {
    expect([...windowScope(MACHINE, ASSETS)].sort()).toEqual([MACHINE, GEARBOX, POSITION].sort());
    expect([...windowScope(GEARBOX, ASSETS)]).toEqual([GEARBOX]);
    expect([...windowScope(POSITION, ASSETS)]).toEqual([POSITION]);
    expect([...windowScope(OTHER, ASSETS)]).toEqual([OTHER]);
    const gone = editable("asset", POSITION, {
      site_id: SITE,
      kind: "position",
      parent_id: GEARBOX,
      deleted_at: 1,
    });
    expect(
      [...windowScope(MACHINE, [...ASSETS.slice(0, 2), gone, ASSETS[3] as EditableState])].sort(),
    ).toEqual([MACHINE, GEARBOX].sort());
  });

  it("lists the schedules of the machine, its sub-assembly and its position, in date order", () => {
    const own = schedule("A", 6);
    const sub = schedule("B", 2, { asset_id: GEARBOX });
    const pos = schedule("C", 4, { asset_id: POSITION });
    const elsewhere = schedule("D", 3, { asset_id: OTHER });
    const nowhere = schedule("E", 3, { asset_id: null });
    const all = [own, sub, pos, elsewhere, nowhere];
    expect(tags(sources(all))).toEqual([id("B"), id("C"), id("A")]);
    // a stop on the sub-assembly counts its own schedule only (not the machine's, not the position's)
    expect(tags(sources(all, [], GEARBOX))).toEqual([id("B")]);
    expect(tags(sources(all, [], POSITION))).toEqual([id("C")]);
  });

  it("a round that lists the machine only among its extra assets does not count", () => {
    const round = schedule("A", 3, { asset_id: OTHER, asset_ids: [MACHINE] });
    expect(tags(sources([round]))).toEqual([]);
  });
});

describe("what is due soon (contracts §163.2)", () => {
  it("14 site days ahead is in, 15 is out; an overdue date is in and says how late", () => {
    const edge = schedule("A", PM_WINDOW_DAYS);
    const past = schedule("B", PM_WINDOW_DAYS + 1);
    const late = schedule("C", -3);
    const today = schedule("D", 0);
    const items = pmWindowItems(sources([edge, past, late, today]));
    expect(items.map((i) => [i.scheduleId, i.daysAway])).toEqual([
      [id("C"), -3],
      [id("D"), 0],
      [id("A"), PM_WINDOW_DAYS],
    ]);
    expect(PM_WINDOW_DAYS).toBe(14);
  });

  it("counts days on the site's calendar, not in hours", () => {
    // 23:00 UTC is already the next day in a zone east of UTC
    const at = Date.UTC(2026, 9, 21, 23, 30);
    expect(siteDaysBetween(at, at + 2 * DAY, "UTC")).toBe(2);
    expect(
      siteDaysBetween(Date.UTC(2026, 9, 21, 23, 30), Date.UTC(2026, 9, 22, 0, 30), "UTC"),
    ).toBe(1);
    expect(
      siteDaysBetween(Date.UTC(2026, 9, 21, 23, 30), Date.UTC(2026, 9, 22, 0, 30), "Asia/Tokyo"),
    ).toBe(0);
  });

  it("only the date the schedule waits for, not the ones after it", () => {
    const daily = schedule("A", 1, { interval_count: 1, interval_unit: "day" });
    expect(pmWindowItems(sources([daily]))).toHaveLength(1);
  });

  it("paused, removed and meter schedules are not listed", () => {
    expect(tags(sources([schedule("A", 3, { active: false })]))).toEqual([]);
    expect(tags(sources([schedule("A", 3, { deleted_at: 5 })]))).toEqual([]);
    expect(
      tags(sources([schedule("A", 3, { mode: "meter", meter_id: id("ME"), meter_due: 100 })])),
    ).toEqual([]);
  });

  it("a date that has an order is not offered again: done, closed or removed — its derived id is taken", async () => {
    const s = schedule("A", 5);
    const due = endOfDay(5);
    const orderId = await pmWindowOrderId(id("A"), due);
    expect(ulidTime(orderId)).toBe(due);
    for (const over of [{ status: "done" }, { status: "closed" }, { deleted_at: 9 }]) {
      expect(tags(sources([s], [order("A", due, over, orderId)])), JSON.stringify(over)).toEqual(
        [],
      );
    }
    // an order of another date, finished, changes nothing
    const old = await pmWindowOrderId(id("A"), endOfDay(-2));
    expect(tags(sources([s], [order("A", endOfDay(-2), { status: "done" }, old)]))).toEqual([
      id("A"),
    ]);
  });

  it("a schedule with an open order of its own is left out, whatever the open status; done is not open", () => {
    const s = schedule("A", 5);
    for (const status of ["open", "in_progress", "on_hold"]) {
      expect(tags(sources([s], [order("A", endOfDay(-20), { status })])), status).toEqual([]);
    }
    expect(tags(sources([s], [order("A", endOfDay(-20), { status: "done" })]))).toEqual([id("A")]);
    // an open order of another schedule is not its business
    expect(tags(sources([s], [order("B", endOfDay(-20), { status: "open" })]))).toEqual([id("A")]);
  });

  it("a floating schedule whose last order is open waits for it; once Done its next date shows", () => {
    const last = endOfDay(-6);
    const lastId = id("W1");
    const waiting = schedule("A", -6, {
      mode: "floating",
      last_work_order_id: lastId,
      next_due_at: last,
    });
    const open = order("A", last, { status: "in_progress" }, lastId);
    expect(tags(sources([waiting], [open]))).toEqual([]);
    // Done: the generator moves next_due_at to the day done + a week (here: 4 days away)
    const moved = schedule("A", 4, {
      mode: "floating",
      last_work_order_id: lastId,
      next_due_at: endOfDay(4),
    });
    const done = order("A", last, { status: "done" }, lastId);
    expect(pmWindowItems(sources([moved], [done])).map((i) => i.daysAway)).toEqual([4]);
  });
});

describe("a date an absorber covers, a round, an absorber (contracts §98, §62.2)", () => {
  it("the shorter schedule's date waits for the longer one's: only the longer is listed, with no create", () => {
    const monthly = schedule("A", 4, { interval_unit: "month", absorbs_ids: [id("B")] });
    const weekly = schedule("B", 3, { interval_unit: "week" });
    const items = pmWindowItems(sources([monthly, weekly]));
    expect(items.map((i) => i.scheduleId)).toEqual([id("A")]);
    expect(items[0]?.create).toBeNull();
  });

  it("a round is listed but only the generator assembles it", () => {
    const round = schedule("A", 3, { asset_ids: [OTHER] });
    const items = pmWindowItems(sources([round]));
    expect(items).toHaveLength(1);
    expect(items[0]?.create).toBeNull();
  });
});

describe("what «Do it now» makes (contracts §163.3)", () => {
  it("the generator's payload, due at the end of today, the planned date kept in the id", async () => {
    const s = schedule("A", 5, {
      priority: "high",
      assignee_id: id("PE"),
      estimate_min: 90,
      description: "Top up the oil",
      checklist: { version: 1, items: [{ id: "a", label: "Oil level", kind: "pass_fail" }] },
    });
    const [item] = pmWindowItems(sources([s]));
    expect(item?.daysAway).toBe(5);
    expect(item?.estimateMin).toBe(90);
    expect(item?.create).toEqual({
      type: "preventive",
      status: "open",
      site_id: SITE,
      title: "Check A",
      priority: "high",
      due_at: endOfDay(0),
      source_pm_id: id("A"),
      created_at: NOW,
      updated_at: NOW,
      asset_id: MACHINE,
      assignee_id: id("PE"),
      description: "Top up the oil",
      estimate_min: 90,
      checklist_snapshot: {
        version: 1,
        items: [{ id: "a", label: "Oil level", kind: "pass_fail" }],
      },
    });
    // the id is the generator's: its time is the planned date, stable between calls
    const orderId = await pmWindowOrderId(id("A"), item?.due as number);
    expect(ulidTime(orderId)).toBe(endOfDay(5));
    expect(await pmWindowOrderId(id("A"), item?.due as number)).toBe(orderId);
    expect(await pmWindowOrderId(id("B"), item?.due as number)).not.toBe(orderId);
  });

  it("the label scan a schedule asks for rides along (the matrix decides who may write it)", () => {
    const [item] = pmWindowItems(sources([schedule("A", 2, { require_scan: "both" })]));
    expect(item?.create?.require_scan).toBe("both");
  });
});

describe("the card's list (contracts §163.2)", () => {
  it("shows the first five by date, then title, and counts the rest", () => {
    const many = ["A", "B", "C", "D", "E", "F", "G"].map((tag, i) =>
      schedule(tag, i < 2 ? 4 : 5 + i),
    );
    const win = pmWindowOf(sources(many));
    expect(PM_WINDOW_SHOWN).toBe(5);
    expect(win.shown.map((i) => i.title)).toEqual([
      "Check A",
      "Check B",
      "Check C",
      "Check D",
      "Check E",
    ]);
    expect(win.more).toBe(2);
  });

  it("nothing due: nothing at all", () => {
    expect(pmWindowOf(sources([schedule("A", 60)]))).toEqual({ shown: [], more: 0 });
    expect(pmWindowOf(sources([]))).toEqual({ shown: [], more: 0 });
  });
});
