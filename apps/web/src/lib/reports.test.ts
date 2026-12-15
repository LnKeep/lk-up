// Contracts §42: the reports' arithmetic — the period on the site's calendar, work orders by type
// and status, requests, PM on time vs late, downtime by asset (§29 overlap), parts consumed by
// cost, labour and cost by asset — and the completeness note each block carries.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DowntimeEvent } from "./downtime.ts";
import {
  type CostRow,
  costBlock,
  costTable,
  customPeriod,
  doneWithoutScan,
  downtimeBlock,
  type LaborRow,
  laborBlock,
  labourTable,
  type MovementInput,
  type Period,
  partsBlock,
  partsTable,
  periodOf,
  pmBlock,
  quickFixLine,
  type RequestRow,
  reachedAt,
  reliabilityBlock,
  reportCsv,
  reportFileName,
  requestBlock,
  type TransitionRow,
  transitionsByWo,
  type WoRow,
  woFromState,
  workOrderBlock,
} from "./reports.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LA = "America/Los_Angeles";
// Sunday 2026-09-27 17:00 in Los Angeles (00:00 UTC on the 28th).
const NOW = Date.UTC(2026, 8, 28, 0, 0);
const laMidnight = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 7, 0); // PDT

function wo(id: string, extra: Partial<WoRow> = {}): WoRow {
  return {
    id,
    site_id: "S",
    number: `WO-${id}`,
    title: `Work ${id}`,
    type: "corrective",
    status: "open",
    priority: "medium",
    asset_id: "A1",
    created_at: NOW - 2 * DAY,
    due_at: null,
    closed_at: null,
    source_pm_id: null,
    ...extra,
  };
}

const period: Period = { from: NOW - 7 * DAY, to: NOW };

describe("the period", () => {
  it("this week runs Monday to Monday, this month and quarter from their first day, on the zone's clock", () => {
    // Sunday evening in LA: the week began on Monday the 21st.
    expect(periodOf("week", NOW, LA)).toEqual({
      from: laMidnight(2026, 9, 21),
      to: laMidnight(2026, 9, 28),
    });
    // In UTC it is already Monday the 28th.
    expect(periodOf("week", NOW, "UTC")).toEqual({
      from: Date.UTC(2026, 8, 28),
      to: Date.UTC(2026, 9, 5),
    });
    expect(periodOf("month", NOW, LA)).toEqual({
      from: laMidnight(2026, 9, 1),
      to: laMidnight(2026, 10, 1),
    });
    expect(periodOf("quarter", NOW, LA)).toEqual({
      from: laMidnight(2026, 7, 1),
      to: laMidnight(2026, 10, 1),
    });
    // December wraps into the next year; a bad zone reads as UTC.
    const dec = Date.UTC(2026, 11, 15, 12);
    expect(periodOf("quarter", dec, "Nowhere/Land")).toEqual({
      from: Date.UTC(2026, 9, 1),
      to: Date.UTC(2027, 0, 1),
    });
    expect(periodOf("month", dec, "UTC").to).toBe(Date.UTC(2027, 0, 1));
  });

  it("a custom range covers whole days and refuses a reversed or incomplete one", () => {
    expect(customPeriod("2026-09-01", "2026-09-30", "UTC")).toEqual({
      from: Date.UTC(2026, 8, 1),
      to: Date.UTC(2026, 9, 1),
    });
    expect(customPeriod("2026-09-05", "2026-09-05", LA)).toEqual({
      from: laMidnight(2026, 9, 5),
      to: laMidnight(2026, 9, 6),
    });
    expect(customPeriod("2026-09-30", "2026-09-01", "UTC")).toBeNull();
    expect(customPeriod("", "2026-09-01", "UTC")).toBeNull();
    expect(customPeriod("2026-13-01", "2026-09-01", "UTC")).toBeNull();
    expect(
      reportFileName(
        "work-orders",
        { from: Date.UTC(2026, 8, 1), to: Date.UTC(2026, 9, 1) },
        "UTC",
      ),
    ).toBe("lkup-report-work-orders-2026-09-01-2026-09-30.csv");
  });
});

describe("work orders", () => {
  const transitions: TransitionRow[] = [
    { work_order_id: "d1", to_status: "in_progress", at: NOW - 3 * DAY },
    { work_order_id: "d1", to_status: "done", at: NOW - DAY },
    { work_order_id: "c1", to_status: "done", at: NOW - 20 * DAY },
    { work_order_id: "c1", to_status: "closed", at: NOW - 2 * DAY },
  ];
  const rows: WoRow[] = [
    wo("o1"), // open, created in the period
    wo("o2", { status: "on_hold", type: "preventive", created_at: NOW - 30 * DAY }), // open, old
    wo("d1", { status: "done", type: "preventive", created_at: NOW - 10 * DAY }), // done this week
    wo("c1", { status: "closed", created_at: NOW - 40 * DAY }), // closed this week, done long ago
    wo("p1", { status: "done", closed_at: NOW - DAY, created_at: NOW - 3 * DAY, asset_id: null }), // pruned history
    wo("x1", { status: "closed", closed_at: NOW - 60 * DAY, created_at: NOW - 70 * DAY }), // outside
  ];

  it("counts created, done and closed in the period and open now, by type, and says what it left out", () => {
    const block = workOrderBlock(rows, transitions, period);
    const line = (type: string) => block.lines.find((l) => l.type === type);
    expect(line("corrective")).toEqual({
      type: "corrective",
      created: 2,
      done: 1,
      closed: 1,
      open_now: 1,
    });
    expect(line("preventive")).toEqual({
      type: "preventive",
      created: 0,
      done: 1,
      closed: 0,
      open_now: 1,
    });
    expect(line("total")).toEqual({ type: "total", created: 2, done: 2, closed: 1, open_now: 2 });
    expect(block.open_by_status).toEqual({ open: 1, in_progress: 0, on_hold: 1 });
    // o1, o2, d1, c1, p1: x1 is outside the period and closed
    expect(block.completeness).toEqual({
      based_on: 5,
      gaps: [
        { kind: "no_asset", count: 1 },
        { kind: "history_pruned", count: 1 },
      ],
    });
  });

  it("the Quick fix line counts the quick fixes alone, and the Total row is not changed (contracts §169.5)", () => {
    const quick = (id: string, extra: Partial<WoRow> = {}) =>
      wo(id, { status: "done", quick_fix: true, closed_at: NOW - DAY, ...extra });
    const list: WoRow[] = [
      ...rows,
      quick("q1", { created_at: NOW - DAY }),
      quick("q2", { created_at: NOW - DAY }),
      quick("q3", { created_at: NOW - 60 * DAY, closed_at: NOW - 59 * DAY }), // outside the period
    ];
    const marks: TransitionRow[] = [
      ...transitions,
      { work_order_id: "q1", to_status: "done", at: NOW - DAY },
      { work_order_id: "q2", to_status: "done", at: NOW - DAY },
      { work_order_id: "q3", to_status: "done", at: NOW - 59 * DAY },
    ];
    expect(quickFixLine(list, marks, period)).toEqual({
      created: 2,
      done: 2,
      closed: 0,
      open_now: 0,
    });
    // a quick fix is a corrective work order: it is in the Corrective row and the Total, once
    const block = workOrderBlock(list, marks, period);
    expect(block.lines.find((l) => l.type === "corrective")).toMatchObject({ created: 4, done: 3 });
    expect(block.lines.find((l) => l.type === "total")).toMatchObject({ created: 4, done: 4 });
    // no quick fix at all: a line of zeros, which the page leaves out
    expect(quickFixLine(rows, transitions, period)).toEqual({
      created: 0,
      done: 0,
      closed: 0,
      open_now: 0,
    });
  });

  it("the row the reports read carries the quick-fix mark only on a quick fix (kept off the goldens)", () => {
    const state = (fields: Record<string, unknown>) =>
      woFromState({ cls: "editable", entity: "work_order", entity_id: "W", fields, _clocks: {} });
    expect(state({ quick_fix: true }).quick_fix).toBe(true);
    expect(state({ quick_fix: 1 }).quick_fix).toBe(true);
    expect("quick_fix" in state({ quick_fix: false })).toBe(false);
    expect("quick_fix" in state({})).toBe(false);
  });

  it("an imported finished work order has no history by nature: its own gap, not «history pruned» (contracts §82)", () => {
    const block = workOrderBlock(
      [
        // imported (an id in the old CMMS), closed this week, no transitions
        wo("i1", { status: "closed", closed_at: NOW - DAY, external_ref: "WO-1042" }),
        // made here, closed this week, its history gone
        wo("p1", { status: "closed", closed_at: NOW - DAY }),
      ],
      [],
      period,
    );
    expect(block.completeness.gaps).toEqual([
      { kind: "imported_history", count: 1 },
      { kind: "history_pruned", count: 1 },
    ]);
    // the row the reports read keeps the reference, and leaves the key off a work order without one
    const state = (fields: Record<string, unknown>) =>
      woFromState({ cls: "editable", entity_id: "w", fields } as never);
    expect(state({ external_ref: "WO-1042" }).external_ref).toBe("WO-1042");
    expect("external_ref" in state({})).toBe(false);
  });

  it("dates done and closed by the newest transition, else by Done's time when the history is gone", () => {
    const byWo = transitionsByWo(transitions);
    expect(reachedAt(rows[3] as WoRow, "done", byWo)).toEqual({
      at: NOW - 20 * DAY,
      fromTransition: true,
    });
    expect(reachedAt(rows[3] as WoRow, "closed", byWo)).toEqual({
      at: NOW - 2 * DAY,
      fromTransition: true,
    });
    expect(reachedAt(rows[4] as WoRow, "done", byWo)).toEqual({
      at: NOW - DAY,
      fromTransition: false,
    });
    // done but not closed: no closed date from the field
    expect(reachedAt(rows[4] as WoRow, "closed", byWo)).toEqual({
      at: null,
      fromTransition: false,
    });
    // a transition list without the status wins over the field
    const reopened = wo("r1", { status: "open", closed_at: NOW - DAY });
    expect(
      reachedAt(
        reopened,
        "done",
        transitionsByWo([{ work_order_id: "r1", to_status: "in_progress", at: NOW }]),
      ),
    ).toEqual({
      at: null,
      fromTransition: false,
    });
  });

  it("property: the total line sums the type lines and the created count is the plain filter", () => {
    const arbWo = fc.record({
      id: fc.uuid(),
      type: fc.constantFrom("corrective", "preventive", "inspection", "other"),
      status: fc.constantFrom("open", "in_progress", "on_hold", "done", "closed"),
      created_at: fc.integer({ min: NOW - 30 * DAY, max: NOW + DAY }),
      asset: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(arbWo, { maxLength: 40 }), (list) => {
        const rows = list.map((w) =>
          wo(w.id, {
            type: w.type as WoRow["type"],
            status: w.status as WoRow["status"],
            created_at: w.created_at,
            asset_id: w.asset ? "A" : null,
          }),
        );
        const block = workOrderBlock(rows, [], period);
        const total = block.lines.find((l) => l.type === "total");
        const types = block.lines.filter((l) => l.type !== "total");
        for (const key of ["created", "done", "closed", "open_now"] as const) {
          expect(total?.[key]).toBe(types.reduce((s, l) => s + l[key], 0));
        }
        expect(total?.created).toBe(
          rows.filter(
            (r) => r.created_at !== null && r.created_at >= period.from && r.created_at < period.to,
          ).length,
        );
        expect(total?.open_now).toBe(
          rows.filter((r) => ["open", "in_progress", "on_hold"].includes(r.status)).length,
        );
        expect(block.completeness.based_on).toBeGreaterThanOrEqual(total?.created ?? 0);
      }),
      { numRuns: 60 },
    );
  });
});

describe("done without scan (contracts §89)", () => {
  it("counts by type the work orders done in the period that asked for a close scan and have none", () => {
    const done = (id: string, extra: Partial<WoRow> = {}) =>
      wo(id, { status: "done", closed_at: NOW - DAY, ...extra });
    const rows = [
      done("1", { require_scan: "close" }),
      done("2", { require_scan: "both", type: "preventive" }),
      done("3", { require_scan: "both" }),
      done("4", { require_scan: "close", asset_id: null }),
      done("5", { require_scan: "start" }),
      done("6"),
      done("7", { require_scan: "close", closed_at: NOW - 30 * DAY }),
      wo("8", { require_scan: "close", status: "in_progress" }),
    ];
    const facts = new Map([
      [
        "3",
        [
          {
            work_order_id: "3",
            asset_id: "A1",
            moment: "close" as const,
            manual: true,
            live: true,
          },
        ],
      ],
      [
        "1",
        [
          {
            work_order_id: "1",
            asset_id: "A1",
            moment: "close" as const,
            manual: false,
            live: false,
          },
        ],
      ],
    ]);
    const out = doneWithoutScan(rows, [], facts, period);
    expect(out.asked).toBe(3);
    expect(out.by_type).toMatchObject({ corrective: 1, preventive: 1, total: 2 });
    expect(doneWithoutScan(rows.slice(4), [], facts, period).asked).toBe(0);
  });
});

describe("requests and PM", () => {
  it("requests created in the period by status, the ones without an asset noted", () => {
    const rows: RequestRow[] = [
      { id: "1", site_id: "S", status: "new", asset_id: "A", created_at: NOW - DAY },
      { id: "2", site_id: "S", status: "accepted", asset_id: null, created_at: NOW - 2 * DAY },
      { id: "3", site_id: "S", status: "rejected", asset_id: "A", created_at: NOW - 30 * DAY },
      { id: "4", site_id: "S", status: "merged", asset_id: "A", created_at: null },
    ];
    expect(requestBlock(rows, period)).toEqual({
      by_status: { new: 1, accepted: 1, merged: 0, rejected: 0 },
      total: 2,
      completeness: { based_on: 2, gaps: [{ kind: "no_asset", count: 1 }] },
    });
  });

  it("PM done on or before the due date is on time, after it late, without a due date not counted; open past due today", () => {
    const rows: WoRow[] = [
      wo("t1", { source_pm_id: "P", status: "done", due_at: NOW - DAY, closed_at: NOW - DAY }), // exactly on time
      wo("t2", {
        source_pm_id: "P",
        status: "closed",
        due_at: NOW - 3 * DAY,
        closed_at: NOW - 2 * DAY,
      }), // late
      wo("t3", { source_pm_id: "P", status: "done", due_at: null, closed_at: NOW - DAY }), // no due date
      wo("t4", { source_pm_id: "P", status: "open", due_at: NOW - HOUR }), // open, past due
      wo("t5", { source_pm_id: "P", status: "in_progress", due_at: NOW + DAY }), // open, not yet due
      wo("t6", {
        source_pm_id: "P",
        status: "done",
        due_at: NOW - 20 * DAY,
        closed_at: NOW - 20 * DAY,
      }), // outside
      wo("t7", { source_pm_id: null, status: "done", due_at: NOW - 2 * DAY, closed_at: NOW - DAY }), // not PM
    ];
    const transitions: TransitionRow[] = [
      { work_order_id: "t2", to_status: "done", at: NOW - 2 * DAY },
    ];
    expect(pmBlock(rows, transitions, period, NOW)).toEqual({
      on_time: 1,
      late: 1,
      open_past_due: 1,
      completeness: { based_on: 3, gaps: [{ kind: "no_due_date", count: 1 }] },
    });
  });
});

function event(id: string, extra: Partial<DowntimeEvent> = {}): DowntimeEvent {
  return {
    id,
    site_id: "S",
    asset_id: "A",
    started_at: NOW - 2 * HOUR,
    ended_at: NOW - HOUR,
    reason: "breakdown",
    reason_def_id: null,
    note: null,
    request_id: null,
    work_order_id: null,
    reported_by: null,
    source: null,
    deleted: false,
    ...extra,
  };
}

describe("downtime by asset", () => {
  it("sums each stop's share inside the period, ongoing ones up to now, the top ten by hours", () => {
    const events: DowntimeEvent[] = [
      event("1", { asset_id: "A", started_at: NOW - 3 * HOUR, ended_at: NOW - HOUR }),
      event("2", { asset_id: "A", started_at: NOW - 30 * MIN, ended_at: null }), // ongoing
      event("3", { asset_id: "B", started_at: NOW - 8 * DAY, ended_at: NOW - 7 * DAY + HOUR }), // 1 h inside
      event("4", { asset_id: "C", started_at: NOW - 20 * DAY, ended_at: NOW - 19 * DAY }), // outside
      event("5", { asset_id: "D", started_at: NOW - HOUR, ended_at: NOW, deleted: true }),
    ];
    const block = downtimeBlock(events, period, NOW);
    expect(block.top).toEqual([
      { asset_id: "A", hours: 2.5, stops: 2 },
      { asset_id: "B", hours: 1, stops: 1 },
    ]);
    expect(block.total_hours).toBe(3.5);
    expect(block.completeness).toEqual({ based_on: 3, gaps: [{ kind: "ongoing", count: 1 }] });
    // more than ten assets: the ten with the most hours
    const many = Array.from({ length: 14 }, (_, i) =>
      event(`m${i}`, { asset_id: `M${i}`, started_at: NOW - (i + 1) * HOUR, ended_at: NOW }),
    );
    const top = downtimeBlock(many, period, NOW).top;
    expect(top).toHaveLength(10);
    expect(top[0]?.asset_id).toBe("M13");
    expect(top[9]?.asset_id).toBe("M4");
  });
});

describe("reliability: the stops without a reason (contracts §144)", () => {
  it("names them as a gap, and counts them in no figure", () => {
    const events: DowntimeEvent[] = [
      event("1", { asset_id: "A", started_at: NOW - 3 * HOUR, ended_at: NOW - HOUR }),
      event("2", {
        asset_id: "A",
        started_at: NOW - 6 * HOUR,
        ended_at: NOW - 5 * HOUR,
        reason: "unspecified",
      }),
      event("3", {
        asset_id: "B",
        started_at: NOW - 30 * MIN,
        ended_at: null,
        reason: "unspecified",
      }),
      event("4", {
        asset_id: "B",
        started_at: NOW - 40 * DAY,
        ended_at: null,
        reason: "unspecified",
      }), // before the period
      event("5", { asset_id: "B", reason: "unspecified", deleted: true }),
    ];
    const asset = (id: string) => ({ id, kind: "machine", parent_id: null, deleted: false });
    const block = reliabilityBlock(events, [], [asset("A"), asset("B")], period, NOW);
    expect(block.figures.failures).toBe(1);
    expect(block.figures.downtime_ms).toBe(2 * HOUR);
    expect(block.unspecified).toEqual({ stops: 2, downtime_ms: HOUR + 30 * MIN });
    expect(block.completeness).toEqual({
      based_on: 1,
      gaps: [{ kind: "unspecified", count: 2 }],
    });
    // none without a reason: no gap
    const clean = reliabilityBlock(events.slice(0, 1), [], [asset("A")], period, NOW);
    expect(clean.completeness.gaps).toEqual([]);
    expect(clean.unspecified).toEqual({ stops: 0, downtime_ms: 0 });
  });
});

const MIN = 60_000;

function movement(id: string, extra: Partial<MovementInput> = {}): MovementInput {
  return {
    id,
    site_id: "S",
    part_id: "P1",
    delta: -1,
    reason: "consumption",
    work_order_id: "w1",
    unit_cost_at: 10,
    at: NOW - DAY,
    live: true,
    ...extra,
  };
}

describe("parts, labour and cost", () => {
  it("parts consumed: returns subtract, the cost at the time counts, no cost is noted; top ten by cost", () => {
    const movements: MovementInput[] = [
      movement("1", { delta: -3 }), // 3 × 10
      movement("2", { delta: 1, reason: "return" }), // −1 × 10
      movement("3", { part_id: "P2", delta: -2, unit_cost_at: 25 }), // 50
      movement("4", { part_id: "P3", delta: -5, unit_cost_at: null }), // no cost
      movement("5", { part_id: "P1", delta: -9, live: false }), // retracted
      movement("6", { part_id: "P1", delta: 7, reason: "receipt" }), // not consumption
      movement("7", { part_id: "P1", delta: -4, at: NOW - 30 * DAY }), // outside
    ];
    const block = partsBlock(movements, period);
    expect(block.top).toEqual([
      { part_id: "P2", qty: 2, cost: 50 },
      { part_id: "P1", qty: 2, cost: 20 },
      { part_id: "P3", qty: 5, cost: 0 },
    ]);
    expect(block.total_cost).toBe(70);
    expect(block.completeness).toEqual({ based_on: 4, gaps: [{ kind: "no_unit_cost", count: 1 }] });
  });

  it("labour hours and cost by the work order's asset; entries without a rate or an asset are noted", () => {
    const workOrders = [
      wo("w1", { asset_id: "A" }),
      wo("w2", { asset_id: "B" }),
      wo("w3", { asset_id: null }),
    ];
    const entries: LaborRow[] = [
      {
        id: "1",
        work_order_id: "w1",
        person_id: "p",
        minutes: 90,
        rate_at: 40,
        worked_on: NOW - DAY,
        live: true,
      },
      {
        id: "2",
        work_order_id: "w1",
        person_id: "p",
        minutes: 30,
        rate_at: null,
        worked_on: NOW - DAY,
        live: true,
      },
      {
        id: "3",
        work_order_id: "w2",
        person_id: "p",
        minutes: 60,
        rate_at: 50,
        worked_on: NOW - 2 * DAY,
        live: true,
      },
      {
        id: "4",
        work_order_id: "w3",
        person_id: "p",
        minutes: 60,
        rate_at: 50,
        worked_on: NOW - 2 * DAY,
        live: true,
      },
      {
        id: "5",
        work_order_id: "w1",
        person_id: "p",
        minutes: 600,
        rate_at: 50,
        worked_on: NOW - 40 * DAY,
        live: true,
      },
      {
        id: "6",
        work_order_id: "w1",
        person_id: "p",
        minutes: 600,
        rate_at: 50,
        worked_on: NOW - DAY,
        live: false,
      },
    ];
    const block = laborBlock(entries, workOrders, period);
    expect(block.top).toEqual([
      { asset_id: "A", hours: 2, cost: 60, entries: 2 },
      { asset_id: "B", hours: 1, cost: 50, entries: 1 },
    ]);
    expect(block.total_hours).toBe(4);
    expect(block.total_cost).toBe(160);
    expect(block.completeness).toEqual({
      based_on: 4,
      gaps: [
        { kind: "no_rate", count: 1 },
        { kind: "no_asset", count: 1 },
      ],
    });

    const costs: CostRow[] = [
      {
        id: "c1",
        work_order_id: "w2",
        amount: 300,
        label: "Crane hire",
        at: NOW - DAY,
        live: true,
      },
      { id: "c2", work_order_id: "w2", amount: 999, label: "Old", at: NOW - 30 * DAY, live: true },
    ];
    const total = costBlock(
      entries,
      [movement("m1", { work_order_id: "w1", delta: -2, unit_cost_at: 10 })],
      costs,
      workOrders,
      period,
    );
    expect(total.top).toEqual([
      { asset_id: "B", labor: 50, parts: 0, other: 300, total: 350 },
      { asset_id: "A", labor: 60, parts: 20, other: 0, total: 80 },
    ]);
    expect(total.total).toBe(430);
    // 4 entries + 1 movement + 1 cost in the period
    expect(total.completeness.based_on).toBe(6);
    expect(total.completeness.gaps).toEqual([
      { kind: "no_rate", count: 1 },
      { kind: "no_asset", count: 1 },
    ]);
  });

  it("writes the shown table as CSV with a BOM and CRLF", async () => {
    const blob = reportCsv({ columns: ["asset", "hours"], rows: [["A-0001, Filler", "2.5"]] });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM for Excel
    expect(new TextDecoder().decode(bytes.subarray(3))).toBe(
      'asset,hours\r\n"A-0001, Filler",2.5\r\n',
    );
    expect(blob.type).toBe("text/csv;charset=utf-8");
  });

  it("contracts §59.3: the Parts table shows the unit beside the quantity; its CSV writes just numbers and the unit in its own column", async () => {
    const table = partsTable(
      [
        { part_id: "p1", qty: 1500, cost: 1234.5 },
        { part_id: "p2", qty: 2.5, cost: 7 },
      ],
      (id) => (id === "p1" ? { label: "P-1 · Gear oil", unit: "L" } : undefined),
      { part: "Part", quantity: "Quantity", unit: "Unit", cost: "Cost" },
    );
    expect(table.rows).toEqual([
      ["P-1 · Gear oil", "1500 L", "1234.50"],
      ["p2", "2.500", "7.00"],
    ]);
    const bytes = new Uint8Array(await reportCsv(table).arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(3))).toBe(
      "Part,Quantity,Unit,Cost\r\nP-1 · Gear oil,1500,L,1234.50\r\np2,2.500,,7.00\r\n",
    );
  });

  it("contracts §67.2: money to the cent in the Labour and Cost tables; a four-place unit price rounds per line", async () => {
    // 3 × 0.0351 = 0.1053 → 0.11 a line; two lines 0.22 (not 0.2106 → 0.21)
    const movements: MovementInput[] = [
      movement("1", { delta: -3, unit_cost_at: 0.0351 }),
      movement("2", { delta: -3, unit_cost_at: 0.0351 }),
    ];
    const parts = partsBlock(movements, period);
    expect(parts.top).toEqual([{ part_id: "P1", qty: 6, cost: 0.22 }]);
    expect(parts.total_cost).toBe(0.22);
    const workOrders = [wo("w1", { asset_id: "A" })];
    const cost = costBlock([], movements, [], workOrders, period);
    const name = (id: string) => `Asset ${id}`;
    const costRows = costTable(cost, name, {
      asset: "Asset",
      labor: "Labour",
      parts: "Parts",
      other: "Other",
      total: "Total",
    });
    expect(costRows.rows).toEqual([["Asset A", "0.00", "0.22", "0.00", "0.22"]]);
    const labour = laborBlock(
      [
        {
          id: "l1",
          work_order_id: "w1",
          person_id: "p",
          minutes: 120,
          rate_at: 19,
          worked_on: NOW - DAY,
          live: true,
        },
      ],
      workOrders,
      period,
    );
    const labourRows = labourTable(labour, name, {
      asset: "Asset",
      hours: "Labour (h)",
      cost: "Labour cost",
      entries: "Entries",
    });
    expect(labourRows.columns).toEqual(["Asset", "Labour (h)", "Labour cost", "Entries"]);
    // hours stay a plain number, the cost is money: 38.00, not 38
    expect(labourRows.rows).toEqual([["Asset A", "2", "38.00", "1"]]);
    const bytes = new Uint8Array(await reportCsv(costRows).arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(3))).toBe(
      "Asset,Labour,Parts,Other,Total\r\nAsset A,0.00,0.22,0.00,0.22\r\n",
    );
  });
});

describe("imported history (contracts §82.2)", () => {
  it("the reported time is reported_at when the work order has one, else created_at", () => {
    const state = (fields: Record<string, unknown>) => ({
      cls: "editable" as const,
      entity: "work_order",
      entity_id: "W1",
      fields: { site_id: "S", title: "x", created_at: NOW - DAY, ...fields },
      _clocks: {},
    });
    expect(woFromState(state({})).created_at).toBe(NOW - DAY);
    expect(woFromState(state({ reported_at: NOW - 300 * DAY })).created_at).toBe(NOW - 300 * DAY);
    expect(woFromState(state({ reported_at: null })).created_at).toBe(NOW - DAY);
  });

  it("an imported closed work order (no transitions) counts in the periods of its reported and closed times, not of the import", () => {
    const imported = woFromState({
      cls: "editable",
      entity: "work_order",
      entity_id: "W1",
      fields: {
        site_id: "S",
        title: "Old job",
        status: "closed",
        external_ref: "MX-1",
        created_at: NOW - DAY,
        reported_at: NOW - 40 * DAY,
        closed_at: NOW - 39 * DAY,
      },
      _clocks: {},
    });
    const before = { from: NOW - 45 * DAY, to: NOW - 30 * DAY };
    const total = (p: Period) => workOrderBlock([imported], [], p).lines.at(-1);
    expect(total(before)).toMatchObject({ created: 1, done: 1, closed: 1, open_now: 0 });
    expect(total(period)).toMatchObject({ created: 0, done: 0, closed: 0, open_now: 0 });
  });
});
