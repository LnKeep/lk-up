import type { EditableState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DowntimeEvent } from "./downtime.ts";
import {
  doneThisWeek,
  downtimeLastWeekMs,
  machinesDown,
  pmDueThisWeek,
  unassignedWork,
  WEEK_MS,
} from "./manager-board.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 8, 27, 17, 0);

function event(id: string, extra: Partial<DowntimeEvent> = {}): DowntimeEvent {
  return {
    id,
    site_id: "S",
    asset_id: "A",
    started_at: NOW - HOUR,
    ended_at: null,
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

function wo(id: string, fields: Record<string, unknown>): EditableState {
  return {
    cls: "editable",
    entity: "work_order",
    entity_id: id,
    fields: { status: "open", priority: "medium", created_at: NOW - DAY, ...fields },
    _clocks: {},
  };
}

describe("the manager's home (contracts §30)", () => {
  it("machines down: one row per asset with an ongoing stop, the longest down first", () => {
    const rows = machinesDown([
      event("E1", { asset_id: "A", started_at: NOW - 2 * HOUR }),
      event("E2", { asset_id: "A", started_at: NOW - HOUR, request_id: "R1" }),
      event("E3", { asset_id: "B", started_at: NOW - 5 * HOUR, work_order_id: "W1" }),
      event("E4", { asset_id: "C", started_at: NOW - 9 * HOUR, ended_at: NOW - 8 * HOUR }),
      event("E5", { asset_id: "D", deleted: true }),
    ]);
    expect(rows.map((r) => [r.asset_id, r.since, r.events.map((e) => e.id)])).toEqual([
      ["B", NOW - 5 * HOUR, ["E3"]],
      ["A", NOW - 2 * HOUR, ["E2", "E1"]],
    ]);
    expect(rows[0]).toMatchObject({ request_id: null, work_order_id: "W1" });
    expect(rows[1]).toMatchObject({ request_id: "R1", work_order_id: null });
  });

  it("downtime of the week: each stop's share of the last seven days, ongoing up to now", () => {
    expect(
      downtimeLastWeekMs(
        [
          event("E1", { started_at: NOW - 2 * HOUR }), // ongoing: 2 h
          event("E2", { started_at: NOW - WEEK_MS - HOUR, ended_at: NOW - WEEK_MS + HOUR }), // 1 h in
          event("E3", { started_at: NOW - 9 * DAY, ended_at: NOW - 8 * DAY }), // before the week
          event("E4", { started_at: NOW - 3 * HOUR, ended_at: NOW - HOUR, deleted: true }),
        ],
        NOW,
      ),
    ).toBe(3 * HOUR);
    // Never more than the machines times the week, never negative.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            start: fc.integer({ min: -10 * DAY, max: DAY }),
            length: fc.option(fc.integer({ min: 0, max: 10 * DAY }), { nil: null }),
          }),
          { maxLength: 8 },
        ),
        (specs) => {
          const events = specs.map((s, i) =>
            event(`E${i}`, {
              asset_id: `A${i}`,
              started_at: NOW + s.start,
              ended_at: s.length === null ? null : NOW + s.start + s.length,
            }),
          );
          const total = downtimeLastWeekMs(events, NOW);
          return total >= 0 && total <= events.length * WEEK_MS;
        },
      ),
    );
  });

  it("PM due this week: open generated work due within seven days or overdue, earliest first", () => {
    const list = pmDueThisWeek(
      [
        wo("W1", { source_pm_id: "P1", due_at: NOW + 3 * DAY }),
        wo("W2", { source_pm_id: "P1", due_at: NOW - DAY, status: "in_progress" }),
        wo("W3", { source_pm_id: "P2", due_at: NOW + 8 * DAY }),
        wo("W4", { source_pm_id: "P2", due_at: NOW + DAY, status: "done" }),
        wo("W5", { due_at: NOW + DAY }),
        wo("W6", { source_pm_id: "P3" }),
      ],
      NOW,
    );
    expect(list.map((w) => w.entity_id)).toEqual(["W2", "W1"]);
  });

  it("unassigned: open work without an assignee, the most urgent first, then the oldest", () => {
    const list = unassignedWork([
      wo("W1", { priority: "low", created_at: NOW - 3 * DAY }),
      wo("W2", { priority: "critical", created_at: NOW - DAY }),
      wo("W3", { priority: "critical", created_at: NOW - 2 * DAY }),
      wo("W4", { assignee_id: "P", priority: "critical" }),
      wo("W5", { status: "done" }),
      wo("W6", { status: "on_hold", priority: "high" }),
    ]);
    expect(list.map((w) => w.entity_id)).toEqual(["W3", "W2", "W6", "W1"]);
  });

  it("done this week: done or closed with the Done time inside the last seven days", () => {
    expect(
      doneThisWeek(
        [
          wo("W1", { status: "done", closed_at: NOW - DAY }),
          wo("W2", { status: "closed", closed_at: NOW - 6 * DAY }),
          wo("W3", { status: "done", closed_at: NOW - 8 * DAY }),
          wo("W4", { status: "open", closed_at: null }),
          wo("W5", { status: "done" }),
        ],
        NOW,
      ),
    ).toBe(2);
  });
});
