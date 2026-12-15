// Planned due times as phone reminders (contracts §176): the moments of a date on the site's
// wall clock, whose records are the person's, the 14-day window, the cap, and what is left out.

import { localNotificationId } from "@lkup/mobile";
import type { AppendRow, EditableState, ReadableStore } from "@lkup/sync";
import { ulid } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  DUE_CAP,
  DUE_WINDOW_DAYS,
  type DueFacts,
  type DueSource,
  dueMoments,
  dueSourceOf,
  plannedNotices,
} from "./due-notices.ts";
import { endOfDayMs } from "./wo-form.ts";

const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const S1 = "S1"; // Los Angeles
const S2 = "S2"; // Tokyo
const ME = "P-ME";
const ANN = "P-ANN";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 05:00 in Los Angeles (PDT) and 21:00 in Tokyo on 22 October 2026.
const NOW = Date.parse("2026-10-22T12:00:00Z");
const utc = (s: string) => Date.parse(s);

function end(day: string, zone: string): number {
  const ms = endOfDayMs(day, zone);
  if (ms === null) throw new Error(day);
  return ms;
}

function rec(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

/** The headline the glue would word: kind, moment and number, readable in an assertion. */
const words = ({ what, when, number }: DueFacts) => `${what}|${when}|${number ?? "-"}`;

const sites = [rec("site", S1, { timezone: LA }), rec("site", S2, { timezone: TOKYO })];
const assets = [
  rec("asset", "A1", { name: "Press 4", site_id: S1 }),
  rec("asset", "A2", { name: "Filler 2", site_id: S1 }),
];

function wo(id: string, extra: Record<string, unknown> = {}): EditableState {
  return rec("work_order", id, {
    site_id: S1,
    number: `WO-${id}`,
    title: "Replace belt",
    status: "open",
    assignee_id: ME,
    asset_id: "A1",
    due_at: end("2026-10-23", LA),
    ...extra,
  });
}

function pm(id: string, extra: Record<string, unknown> = {}): EditableState {
  return rec("pm_schedule", id, {
    site_id: S1,
    title: "Grease the filler",
    asset_id: "A2",
    assignee_id: ME,
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    start_at: end("2026-10-26", LA), // a Monday
    lead_days: 3,
    active: true,
    ...extra,
  });
}

function source(over: Partial<DueSource> = {}): DueSource {
  return { workOrders: [], schedules: [], teams: [], assets, sites, ...over };
}

const plan = (over: Partial<DueSource>, person = ME, now = NOW) =>
  plannedNotices(source(over), person, now, words);

describe("the moments of a date (contracts §176.1 (a))", () => {
  it("a date-only due gets 08:00 of its day on the site's wall clock, not the phone's", () => {
    expect(dueMoments(end("2026-10-23", LA), LA)).toEqual([
      { when: "day", at: utc("2026-10-23T15:00:00Z") }, // 08:00 PDT
    ]);
    expect(dueMoments(end("2026-10-24", TOKYO), TOKYO)).toEqual([
      { when: "day", at: utc("2026-10-23T23:00:00Z") }, // 08:00 JST
    ]);
    // The clocks went back on 1 November: 08:00 is PST there.
    expect(dueMoments(end("2026-11-01", LA), LA)).toEqual([
      { when: "day", at: utc("2026-11-01T16:00:00Z") },
    ]);
  });

  it("a timed due gets 08:00 and one hour before; one hour before alone when 08:00 is too close", () => {
    expect(dueMoments(utc("2026-10-23T20:00:00Z"), LA)).toEqual([
      { when: "day", at: utc("2026-10-23T15:00:00Z") },
      { when: "hour", at: utc("2026-10-23T19:00:00Z") },
    ]);
    // 10:00 in Los Angeles: 08:00 is exactly two hours before — both.
    expect(dueMoments(utc("2026-10-23T17:00:00Z"), LA).map((m) => m.when)).toEqual(["day", "hour"]);
    // 09:59: 08:00 is under two hours before — the hour moment alone.
    expect(dueMoments(utc("2026-10-23T16:59:00Z"), LA)).toEqual([
      { when: "hour", at: utc("2026-10-23T15:59:00Z") },
    ]);
    // 07:00: before 08:00 — the hour moment alone.
    expect(dueMoments(utc("2026-10-23T14:00:00Z"), LA)).toEqual([
      { when: "hour", at: utc("2026-10-23T13:00:00Z") },
    ]);
  });

  it("a due on the last millisecond of another site's day is date-only there, timed here", () => {
    const tokyoEnd = end("2026-10-24", TOKYO);
    expect(dueMoments(tokyoEnd, TOKYO)).toHaveLength(1);
    // The same instant read in Los Angeles is 07:59 on the 24th: a time of day.
    expect(dueMoments(tokyoEnd, LA).map((m) => m.when)).toEqual(["hour"]);
  });
});

describe("work orders (contracts §176.1)", () => {
  it("a date-only due: one note at 08:00 of the due day in the site's zone, with its words and link", () => {
    const out = plan({ workOrders: [wo("1")] });
    expect(out).toEqual([
      {
        key: "wo:1:day",
        at: utc("2026-10-23T15:00:00Z"),
        title: "wo|day|WO-1",
        body: "Replace belt — Press 4",
        href: "/work-orders/1",
        what: "wo",
        when: "day",
      },
    ]);
  });

  it("each site's own zone: Tokyo at 08:00 Tokyo, Los Angeles at 08:00 Los Angeles", () => {
    const tokyo = wo("T", { site_id: S2, due_at: end("2026-10-24", TOKYO) });
    const la = wo("L", { due_at: end("2026-10-24", LA) });
    expect(
      plan({ workOrders: [la, tokyo] }).map((n) => [n.key, new Date(n.at).toISOString()]),
    ).toEqual([
      ["wo:T:day", "2026-10-23T23:00:00.000Z"],
      ["wo:L:day", "2026-10-24T15:00:00.000Z"],
    ]);
  });

  it("a timed due: two notes, 08:00 and the hour before", () => {
    const out = plan({ workOrders: [wo("1", { due_at: utc("2026-10-24T20:00:00Z") })] });
    expect(out.map((n) => [n.key, n.when, new Date(n.at).toISOString()])).toEqual([
      ["wo:1:day", "day", "2026-10-24T15:00:00.000Z"],
      ["wo:1:hour", "hour", "2026-10-24T19:00:00.000Z"],
    ]);
    expect(out.map((n) => n.title)).toEqual(["wo|day|WO-1", "wo|hour|WO-1"]);
  });

  it("nothing in the past: 08:00 gone today, an hour mark gone, and overdue work", () => {
    // Tokyo is 21:00 on the 22nd: 08:00 JST of the 22nd has gone.
    expect(
      plan({ workOrders: [wo("1", { site_id: S2, due_at: end("2026-10-22", TOKYO) })] }),
    ).toEqual([]);
    // Los Angeles is 05:00: 08:00 today is still ahead.
    expect(
      plan({ workOrders: [wo("2", { due_at: end("2026-10-22", LA) })] }).map((n) => n.key),
    ).toEqual(["wo:2:day"]);
    // Due in 30 minutes: both marks (08:00 and the hour before) have gone.
    expect(plan({ workOrders: [wo("3", { due_at: NOW + 30 * 60_000 })] })).toEqual([]);
    // Due in 90 minutes: the hour mark is ahead, 08:00 (the 22nd) is too early to matter.
    expect(
      plan({ workOrders: [wo("4", { due_at: NOW + 90 * 60_000 })] }).map((n) => n.key),
    ).toEqual(["wo:4:hour"]);
    // Overdue.
    expect(plan({ workOrders: [wo("5", { due_at: NOW - DAY })] })).toEqual([]);
  });

  it("the window is 14 days: a moment at the edge is in, one past it is out", () => {
    expect(DUE_WINDOW_DAYS).toBe(14);
    // 08:00 PST on 4 November = 16:00Z, before NOW + 14 days (5 November 12:00Z).
    const inside = wo("in", { due_at: end("2026-11-04", LA) });
    // 08:00 PST on 5 November = 16:00Z, after it.
    const outside = wo("out", { due_at: end("2026-11-05", LA) });
    expect(plan({ workOrders: [inside, outside] }).map((n) => n.key)).toEqual(["wo:in:day"]);
    // A moment exactly at the limit is in; one millisecond more is out.
    const limit = NOW + 14 * DAY;
    expect(plan({ workOrders: [wo("e", { due_at: limit + HOUR })] }).map((n) => n.key)).toEqual([
      "wo:e:hour",
    ]);
    expect(plan({ workOrders: [wo("f", { due_at: limit + HOUR + 1 })] })).toEqual([]);
  });

  it("only open work that is theirs and has a due date", () => {
    const list = [
      wo("open"),
      wo("progress", { status: "in_progress" }),
      wo("hold", { status: "on_hold" }),
      wo("done", { status: "done" }),
      wo("closed", { status: "closed" }),
      wo("deleted", { deleted_at: 1 }),
      wo("ann", { assignee_id: ANN }),
      wo("helper", { assignee_id: ANN, helper_ids: [ME] }),
      wo("nobody", { assignee_id: null }),
      wo("nodue", { due_at: null }),
      wo("badstatus", { status: "from-the-future" }),
    ];
    expect(plan({ workOrders: list }).map((n) => n.key)).toEqual([
      "wo:badstatus:day",
      "wo:hold:day",
      "wo:open:day",
      "wo:progress:day",
    ]);
  });

  it("an order given to a team: the members' with no assignee, nobody else's", () => {
    const teams = [
      rec("team", "T1", { name: "Mechanics", member_ids: [ME, ANN] }),
      rec("team", "T2", { name: "Electrical", member_ids: [ANN] }),
      rec("team", "T3", { name: "Gone", member_ids: [ME], deleted_at: 5 }),
    ];
    const list = [
      wo("mine", { assignee_id: null, team_id: "T1" }),
      wo("notmember", { assignee_id: null, team_id: "T2" }),
      wo("deletedteam", { assignee_id: null, team_id: "T3" }),
      wo("annsown", { assignee_id: ANN, team_id: "T1" }),
      wo("mineown", { assignee_id: ME, team_id: "T2" }),
    ];
    expect(plan({ workOrders: list, teams }).map((n) => n.key)).toEqual([
      "wo:mine:day",
      "wo:mineown:day",
    ]);
    // Ann, a member of T1 and T2, gets the teams' orders and her own — not Tom's, not a deleted team's.
    expect(plan({ workOrders: list, teams }, ANN).map((n) => n.key)).toEqual([
      "wo:annsown:day",
      "wo:mine:day",
      "wo:notmember:day",
    ]);
  });

  it("a missing machine or number is left out of the words; an unknown site reads as UTC", () => {
    const [bare] = plan({
      workOrders: [
        wo("1", {
          asset_id: null,
          number: null,
          site_id: "NOSITE",
          due_at: end("2026-10-23", "UTC"),
        }),
      ],
    });
    expect(bare?.body).toBe("Replace belt");
    expect(bare?.title).toBe("wo|day|-");
    expect(bare?.at).toBe(utc("2026-10-23T08:00:00Z"));
  });
});

describe("PM schedules (contracts §176.1 (c))", () => {
  it("every date in the window, not only the next, as notes at 08:00 with the schedule's link", () => {
    const out = plan({ schedules: [pm("S")] });
    expect(out.map((n) => [n.when, new Date(n.at).toISOString()])).toEqual([
      ["day", "2026-10-26T15:00:00.000Z"], // 08:00 PDT
      ["day", "2026-11-02T16:00:00.000Z"], // 08:00 PST
    ]);
    expect(out[0]).toMatchObject({
      key: `pm:S:${end("2026-10-26", LA)}:day`,
      title: "pm|day|-",
      body: "Grease the filler — Filler 2",
      href: "/pm/S",
      what: "pm",
    });
  });

  it("the date that already has its work order is left out: the order stands for it", () => {
    const due = end("2026-10-26", LA);
    const floating = pm("S", { mode: "floating", last_work_order_id: ulid(due) });
    const made = wo("WOS", { due_at: due, source_pm_id: "S" });
    // Without the order's row the schedule has no last due and waits for start_at, which it has.
    const out = plan({ schedules: [floating], workOrders: [made] });
    expect(out.filter((n) => n.what === "pm").map((n) => n.key)).not.toContain(`pm:S:${due}:day`);
    // The work order itself is planned in its place, with its number.
    expect(out.find((n) => n.key === "wo:WOS:day")?.title).toBe("wo|day|WO-WOS");
  });

  it("paused, deleted, meter-driven, someone else's: none; a team's with no assignee: yes", () => {
    const teams = [rec("team", "T1", { name: "Mechanics", member_ids: [ME] })];
    const list = [
      pm("paused", { active: false }),
      pm("deleted", { deleted_at: 1 }),
      pm("meter", { mode: "meter", meter_id: "M", meter_interval: 100 }),
      pm("ann", { assignee_id: ANN }),
      pm("team", { assignee_id: null, team_id: "T1" }),
      pm("unassigned", { assignee_id: null }),
    ];
    const keys = new Set(plan({ schedules: list, teams }).map((n) => n.key.split(":")[1]));
    expect([...keys]).toEqual(["team"]);
  });

  it("a date an absorber takes is not planned on its own", () => {
    // The rule reads real ULIDs in `absorbs_ids` (§98.1).
    const weeklyId = ulid(1_000_000);
    const monthlyId = ulid(2_000_000);
    const monthly = pm(monthlyId, { interval_unit: "month", absorbs_ids: [weeklyId] });
    const weekly = pm(weeklyId, { title: "Weekly" });
    const own = (list: EditableState[]) =>
      plan({ schedules: list }).filter((n) => n.key.startsWith(`pm:${weeklyId}`));
    expect(own([weekly])).toHaveLength(2);
    // The monthly's 26 October date is within three days of the weekly's: the monthly's work
    // order will take it, so only the weekly's 2 November date is its own.
    expect(own([monthly, weekly]).map((n) => new Date(n.at).toISOString())).toEqual([
      "2026-11-02T16:00:00.000Z",
    ]);
  });

  it("a timed schedule date gets its two moments", () => {
    const timed = pm("S", { start_at: utc("2026-10-27T20:00:00Z") });
    const out = plan({ schedules: [timed] });
    expect(out.slice(0, 2).map((n) => [n.when, new Date(n.at).toISOString()])).toEqual([
      ["day", "2026-10-27T15:00:00.000Z"],
      ["hour", "2026-10-27T19:00:00.000Z"],
    ]);
  });
});

describe("order, cap and identity", () => {
  it("sorted by time, then key", () => {
    const out = plan({
      workOrders: [
        wo("b", { due_at: end("2026-10-24", LA) }),
        wo("a", { due_at: end("2026-10-24", LA) }),
        wo("c", { due_at: end("2026-10-23", LA) }),
      ],
      schedules: [pm("S")],
    });
    expect(out.map((n) => n.key.slice(0, 4))).toEqual(["wo:c", "wo:a", "wo:b", "pm:S", "pm:S"]);
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i]?.at ?? 0).toBeGreaterThanOrEqual(out[i - 1]?.at ?? 0);
    }
  });

  it("keeps the nearest 60 of seventy", () => {
    expect(DUE_CAP).toBe(60);
    const days = [
      "2026-10-23",
      "2026-10-24",
      "2026-10-25",
      "2026-10-26",
      "2026-10-27",
      "2026-10-28",
    ];
    const many = Array.from({ length: 70 }, (_, i) =>
      wo(`W${String(i).padStart(2, "0")}`, { due_at: end(days[i % 6] ?? "", LA) }),
    );
    const out = plan({ workOrders: many });
    expect(out).toHaveLength(60);
    const kept = new Set(out.map((n) => n.key));
    const dropped = many.map((w) => `wo:${w.entity_id}:day`).filter((k) => !kept.has(k));
    expect(dropped).toHaveLength(10);
    const lastKept = Math.max(...out.map((n) => n.at));
    const firstDropped = Math.min(
      ...many
        .filter((w) => dropped.includes(`wo:${w.entity_id}:day`))
        .map((w) => Date.parse(`${days[Number(w.entity_id.slice(1)) % 6]}T15:00:00Z`)),
    );
    expect(firstDropped).toBeGreaterThanOrEqual(lastKept);
  });

  it("a note's key and id are stable and different for each moment", () => {
    const orders = [wo("1", { due_at: utc("2026-10-24T20:00:00Z") }), wo("2")];
    const first = plan({ workOrders: orders, schedules: [pm("S")] });
    const second = plan({ workOrders: orders, schedules: [pm("S")] });
    expect(first.map((n) => n.key)).toEqual(second.map((n) => n.key));
    const ids = first.map((n) => localNotificationId(n.key));
    expect(new Set(ids).size).toBe(ids.length);
    expect(first.every((n) => n.at > NOW)).toBe(true);
  });

  it("a moved due keeps the order's key and changes its time", () => {
    const before = plan({ workOrders: [wo("1", { due_at: end("2026-10-23", LA) })] })[0];
    const after = plan({ workOrders: [wo("1", { due_at: end("2026-10-25", LA) })] })[0];
    expect(after?.key).toBe(before?.key);
    expect(after?.at).toBeGreaterThan(before?.at ?? 0);
  });
});

describe("reading the replica", () => {
  it("collects the editable states of the five entities and nothing else", () => {
    const rows: Record<string, Array<EditableState | AppendRow>> = {
      work_order: [wo("1"), { cls: "row" } as unknown as AppendRow],
      pm_schedule: [pm("S")],
      team: [],
      asset: assets,
      site: sites,
    };
    const store = { scan: (entity: string) => rows[entity] ?? [] } as unknown as ReadableStore;
    const got = dueSourceOf(store);
    expect(got.workOrders.map((s) => s.entity_id)).toEqual(["1"]);
    expect(got.schedules).toHaveLength(1);
    expect(got.teams).toEqual([]);
    expect(got.assets).toHaveLength(2);
    expect(got.sites).toHaveLength(2);
    expect(plannedNotices(got, ME, NOW, words).length).toBeGreaterThan(0);
  });
});
