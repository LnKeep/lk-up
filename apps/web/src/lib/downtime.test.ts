import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptPatches,
  asksReason,
  checkDowntimeTimes,
  type DowntimeEvent,
  downtimeFromFields,
  durationMs,
  endPatches,
  formatDuration,
  ongoing,
  overlapMs,
  stopPlan,
} from "./downtime.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 8, 27, 10, 42);

function event(extra: Partial<DowntimeEvent> = {}): DowntimeEvent {
  return {
    id: "D1",
    site_id: "S",
    asset_id: "A",
    started_at: T0,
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

/** An event: a start, and either an end at or after it or none (ongoing). */
const arbEvent = fc
  .record({
    start: fc.integer({ min: 0, max: 10 * 24 * HOUR }),
    length: fc.option(fc.integer({ min: 0, max: 5 * 24 * HOUR }), { nil: null }),
  })
  .map(({ start, length }) =>
    event({ started_at: T0 + start, ended_at: length === null ? null : T0 + start + length }),
  );
const arbRange = fc
  .tuple(
    fc.integer({ min: -HOUR, max: 12 * 24 * HOUR }),
    fc.integer({ min: 0, max: 12 * 24 * HOUR }),
  )
  .map(([from, span]) => ({ from: T0 + from, to: T0 + from + span }));
const arbNow = fc.integer({ min: 0, max: 16 * 24 * HOUR }).map((n) => T0 + n);

describe("duration math (contracts §29)", () => {
  it("an ended event lasts from start to end; an ongoing one up to now; never negative", () => {
    expect(durationMs(event({ ended_at: T0 + 72 * MIN }), T0 + 999 * HOUR)).toBe(72 * MIN);
    expect(durationMs(event(), T0 + 45 * MIN)).toBe(45 * MIN);
    // a phone whose clock runs behind the start
    expect(durationMs(event(), T0 - MIN)).toBe(0);
    fc.assert(fc.property(arbEvent, arbNow, (e, now) => durationMs(e, now) >= 0));
  });

  it("the overlap stays within the range and the event, and is never negative", () => {
    fc.assert(
      fc.property(arbEvent, arbRange, arbNow, (e, { from, to }, now) => {
        const o = overlapMs(e, from, to, now);
        return o >= 0 && o <= to - from && o <= durationMs(e, now);
      }),
    );
  });

  it("the overlaps over a range split in pieces add up to the overlap with the whole", () => {
    fc.assert(
      fc.property(
        arbEvent,
        arbRange,
        arbNow,
        fc.uniqueArray(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 6 }),
        (e, { from, to }, now, cuts) => {
          const points = [
            from,
            ...cuts.map((c) => from + Math.floor(c * (to - from))).sort((a, b) => a - b),
            to,
          ];
          let sum = 0;
          for (let i = 0; i < points.length - 1; i++) {
            sum += overlapMs(e, points[i] as number, points[i + 1] as number, now);
          }
          return sum === overlapMs(e, from, to, now);
        },
      ),
    );
  });

  it("a range that holds the whole event gives its whole duration", () => {
    fc.assert(
      fc.property(arbEvent, arbNow, (e, now) => {
        const end = e.ended_at ?? now;
        return (
          overlapMs(e, e.started_at - HOUR, Math.max(end, e.started_at) + HOUR, now) ===
          durationMs(e, now)
        );
      }),
    );
  });

  it("formats minutes, hours with two-digit minutes, days with hours", () => {
    expect(formatDuration(0)).toBe("< 1 min");
    expect(formatDuration(59_999)).toBe("< 1 min");
    expect(formatDuration(45 * MIN)).toBe("45 min");
    expect(formatDuration(59 * MIN + 59_999)).toBe("59 min");
    expect(formatDuration(3 * HOUR + 5 * MIN)).toBe("3 h 05 min");
    expect(formatDuration(HOUR)).toBe("1 h 00 min");
    expect(formatDuration(23 * HOUR + 59 * MIN)).toBe("23 h 59 min");
    expect(formatDuration(2 * 24 * HOUR + 4 * HOUR + 30 * MIN)).toBe("2 d 4 h");
    expect(formatDuration(-5)).toBe("< 1 min");
    expect(formatDuration(Number.NaN)).toBe("< 1 min");
  });
});

describe("ongoing events and a stop reported now", () => {
  const events = [
    event({ id: "old", started_at: T0 - 2 * HOUR, ended_at: T0 - HOUR }),
    event({ id: "a1", started_at: T0 }),
    event({ id: "a2", started_at: T0 + MIN, request_id: "R1" }),
    event({ id: "gone", started_at: T0 + 2 * MIN, deleted: true }),
    event({ id: "other", asset_id: "B", started_at: T0 }),
  ];

  it("lists the asset's live events without an end, newest first", () => {
    expect(ongoing(events, "A").map((e) => e.id)).toEqual(["a2", "a1"]);
    expect(ongoing(events, "C")).toEqual([]);
  });

  it("creates when the asset runs, links the newest free ongoing event, else leaves it", () => {
    expect(stopPlan(events, "C")).toEqual({ kind: "create" });
    expect(stopPlan(events, "A")).toEqual({ kind: "link", id: "a1" });
    expect(
      stopPlan(
        events.filter((e) => e.id !== "a1"),
        "A",
      ),
    ).toEqual({ kind: "none" });
  });

  it("reads replica fields: a missing reason is unspecified (contracts §144)", () => {
    expect(
      downtimeFromFields("X", { asset_id: "A", site_id: "S", started_at: T0, deleted_at: null }),
    ).toMatchObject({ reason: "unspecified", ended_at: null, deleted: false, note: null });
    expect(downtimeFromFields("X", { reason: "from_a_newer_phone" }).reason).toBe("unspecified");
    expect(downtimeFromFields("X", { reason: "planned", deleted_at: T0 }).deleted).toBe(true);
  });

  it("the sheet refuses a start in the future and an end before the start", () => {
    expect(checkDowntimeTimes(T0, null, T0)).toBeNull();
    expect(checkDowntimeTimes(T0 + 30_000, null, T0)).toBeNull();
    expect(checkDowntimeTimes(T0 + 2 * MIN, null, T0)).toBe("future");
    expect(checkDowntimeTimes(null, null, T0)).toBe("invalid");
    expect(checkDowntimeTimes(T0, T0 - 1, T0)).toBe("end_before_start");
  });
});

describe("what running again and accept write (permissions)", () => {
  const SITE = "S";
  const op = { person_id: "OP", role: "operator" as const, site_ids: [SITE] };
  const tech = { person_id: "TE", role: "technician" as const, site_ids: [SITE] };
  const manager = { person_id: "MA", role: "manager" as const, site_ids: [SITE] };
  const events = [
    event({ id: "mine", site_id: SITE, reported_by: "OP" }),
    event({ id: "theirs", site_id: SITE, reported_by: "TE", work_order_id: "W0" }),
    event({ id: "anon", site_id: SITE, reported_by: null, request_id: "R1" }),
    event({ id: "done", site_id: SITE, ended_at: T0 + MIN }),
    event({ id: "elsewhere", site_id: "OTHER" }),
  ];

  it("a technician ends every ongoing event of their sites and links the work order when empty", () => {
    expect(endPatches(events, tech, T0 + HOUR, "W1")).toEqual([
      { id: "mine", patch: { ended_at: T0 + HOUR, work_order_id: "W1" } },
      { id: "theirs", patch: { ended_at: T0 + HOUR } },
      { id: "anon", patch: { ended_at: T0 + HOUR, work_order_id: "W1" } },
    ]);
  });

  it("an operator ends every ongoing stop of their site, whoever recorded it, without the work order; nobody signed in ends nothing (contracts §173)", () => {
    expect(endPatches(events, op, T0 + HOUR, "W1")).toEqual([
      { id: "mine", patch: { ended_at: T0 + HOUR } },
      { id: "theirs", patch: { ended_at: T0 + HOUR } },
      { id: "anon", patch: { ended_at: T0 + HOUR } },
    ]);
    // a viewer ends nothing, and an operator of another site ends nothing here
    const viewer = { person_id: "VI", role: "viewer" as const, site_ids: [SITE] };
    const stranger = { person_id: "ST", role: "operator" as const, site_ids: ["OTHER"] };
    expect(endPatches(events, viewer, T0 + HOUR)).toEqual([]);
    expect(endPatches(events.slice(0, 3), stranger, T0 + HOUR)).toEqual([]);
    expect(endPatches(events, null, T0 + HOUR)).toEqual([]);
  });

  it("a clock behind the start ends the event at its start, never before", () => {
    expect(endPatches([events[0] as DowntimeEvent], tech, T0 - HOUR)).toEqual([
      { id: "mine", patch: { ended_at: T0 } },
    ]);
  });

  it("accept links the ongoing events of the request that have no work order yet", () => {
    expect(acceptPatches(events, manager, "R1", "W9")).toEqual([
      { id: "anon", patch: { work_order_id: "W9" } },
    ]);
    expect(acceptPatches(events, manager, "R2", "W9")).toEqual([]);
    expect(acceptPatches(events, op, "R1", "W9")).toEqual([]);
  });
});

describe("ending a stop nobody gave a reason (contracts §144)", () => {
  const SITE = "S";
  const op = { person_id: "OP", role: "operator" as const, site_ids: [SITE] };
  const tech = { person_id: "TE", role: "technician" as const, site_ids: [SITE] };
  const mine = event({ id: "mine", site_id: SITE, reported_by: "OP", reason: "unspecified" });
  const theirs = event({ id: "theirs", site_id: SITE, reported_by: "TE", reason: "unspecified" });
  const diagnosed = event({ id: "diag", site_id: SITE, reported_by: "TE", reason: "no_material" });
  const choice = { reason: "bad_material" as const, reason_def_id: null };
  const end = T0 + HOUR;

  it("asks when every stop the person may end has no reason and they may name it", () => {
    expect(asksReason([mine, theirs], tech, end)).toBe(true);
    // an operator ends their own stop but may not set a reason
    expect(asksReason([mine], op, end)).toBe(false);
    // one stop already has a reason, or there is nothing to end, or nobody is signed in
    expect(asksReason([mine, diagnosed], tech, end)).toBe(false);
    expect(asksReason([diagnosed], tech, end)).toBe(false);
    expect(asksReason([event({ ended_at: T0 + MIN, reason: "unspecified" })], tech, end)).toBe(
      false,
    );
    expect(asksReason([], tech, end)).toBe(false);
    expect(asksReason([mine], null, end)).toBe(false);
    // an operator ends someone else's stop too (contracts §173) and still may not name a reason
    expect(asksReason([theirs], op, end)).toBe(false);
  });

  it("writes the chosen reason with the end, and only to a stop that has none", () => {
    expect(endPatches([mine, theirs, diagnosed], tech, end, null, choice)).toEqual([
      { id: "mine", patch: { ended_at: end, reason: "bad_material" } },
      { id: "theirs", patch: { ended_at: end, reason: "bad_material" } },
      { id: "diag", patch: { ended_at: end } },
    ]);
  });

  it("a choice of our own reason is other with its id; from a work order it rides with the work order", () => {
    const own = { reason: "other" as const, reason_def_id: "DEF1" };
    expect(endPatches([theirs], tech, end, "W1", own)).toEqual([
      {
        id: "theirs",
        patch: { ended_at: end, work_order_id: "W1", reason: "other", reason_def_id: "DEF1" },
      },
    ]);
  });

  it("leaving Not specified, or an operator's choice, changes nothing but the end", () => {
    expect(
      endPatches([mine, theirs], tech, end, null, { reason: "unspecified", reason_def_id: null }),
    ).toEqual(endPatches([mine, theirs], tech, end));
    expect(endPatches([mine, theirs], op, end, null, choice)).toEqual([
      { id: "mine", patch: { ended_at: end } },
      { id: "theirs", patch: { ended_at: end } },
    ]);
    expect(endPatches([mine], null, end, null, choice)).toEqual([]);
  });
});
