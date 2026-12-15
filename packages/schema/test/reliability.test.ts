// Reliability figures (contracts §55, decision 6): examples, and the properties the device and
// the server rely on — availability stays in [0, 1]; MTBF × failures + downtime = the period
// when there are failures; splitting a period in two keeps failures and downtime additive; an
// open stop grows with now; and the time conflicts of the seen times.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assetSums,
  byMachine,
  coveredMs,
  cutPeriod,
  figuresOf,
  machineOf,
  type ReliabilityAsset,
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  reliabilityReport,
  sameFigures,
  stopTimeConflicts,
  TIME_CONFLICT_MS,
  topProblemCodes,
} from "../src/reliability.ts";

const H = 3_600_000;
const T0 = Date.UTC(2026, 8, 1);
const DAY = 24 * H;

function stop(fields: Partial<ReliabilityStop> & { started_at: number }): ReliabilityStop {
  return {
    id: `s${fields.started_at}`,
    asset_id: "A",
    ended_at: null,
    reason: "breakdown",
    deleted: false,
    ...fields,
  };
}

describe("figures of one asset (contracts §55)", () => {
  it("counts failures by their start, downtime by overlap, MTTR over the ended ones", () => {
    const period = { from: T0, to: T0 + 10 * DAY };
    const stops = [
      stop({ started_at: T0 - H, ended_at: T0 + H }), // before the period: downtime only
      stop({ started_at: T0 + DAY, ended_at: T0 + DAY + 2 * H }),
      stop({ started_at: T0 + 2 * DAY, ended_at: T0 + 2 * DAY + 4 * H }),
      stop({ started_at: T0 + 3 * DAY, ended_at: null }), // open: runs to now
      stop({ started_at: T0 + 4 * DAY, ended_at: T0 + 5 * DAY, reason: "planned" }),
      stop({ started_at: T0 + 4 * DAY, ended_at: T0 + 5 * DAY, deleted: true }),
      stop({ started_at: T0 + 4 * DAY, ended_at: T0 + 5 * DAY, asset_id: "B" }),
    ];
    const now = T0 + 3 * DAY + 3 * H;
    const s = assetSums(stops, "A", period, now);
    expect(s).toEqual({
      failures: 3,
      ended: 2,
      downtime_ms: H + 2 * H + 4 * H + 3 * H,
      repair_ms: 6 * H,
      period_ms: 3 * DAY + 3 * H,
    });
    const f = figuresOf(s);
    expect(f.mttr_ms).toBe(3 * H);
    expect(f.mtbf_ms).toBe((3 * DAY + 3 * H - 10 * H) / 3);
    expect(f.availability).toBeCloseTo((3 * DAY + 3 * H - 10 * H) / (3 * DAY + 3 * H));
  });

  it("says “no failures” and “—” as null, and 100 % without stops", () => {
    const f = figuresOf(assetSums([], "A", { from: T0, to: T0 + DAY }, T0 + 2 * DAY));
    expect(f).toEqual({
      failures: 0,
      ended: 0,
      downtime_ms: 0,
      mttr_ms: null,
      mtbf_ms: null,
      availability: 1,
    });
    // A period that has not started yet is empty.
    expect(
      figuresOf(assetSums([], "A", { from: T0, to: T0 + DAY }, T0 - H)).availability,
    ).toBeNull();
  });

  it("counts two overlapping stops of one asset (two phones) once", () => {
    const stops = [
      stop({ started_at: T0, ended_at: T0 + 2 * H }),
      stop({ id: "b", started_at: T0 + H, ended_at: T0 + 3 * H }),
    ];
    expect(coveredMs(stops, T0, T0 + DAY)).toBe(3 * H);
    expect(assetSums(stops, "A", { from: T0, to: T0 + DAY }, T0 + DAY).downtime_ms).toBe(3 * H);
  });
});

describe("the report of a scope", () => {
  it("sums over the assets, keeps the ten with the most breakdown time, and counts codes", () => {
    const period = { from: T0, to: T0 + 10 * DAY };
    const now = T0 + 10 * DAY;
    const stops: ReliabilityStop[] = [];
    for (let i = 0; i < 12; i++) {
      stops.push(
        stop({
          id: `x${i}`,
          asset_id: `A${String(i).padStart(2, "0")}`,
          started_at: T0 + DAY,
          ended_at: T0 + DAY + (i + 1) * H,
        }),
      );
    }
    const wos: ReliabilityWorkOrder[] = [
      {
        id: "w1",
        asset_id: "A00",
        type: "corrective",
        status: "done",
        closed_at: T0 + 2 * DAY,
        problem_code_id: "BRD",
        deleted: false,
      },
      {
        id: "w2",
        asset_id: "A01",
        type: "corrective",
        status: "closed",
        closed_at: T0 + 2 * DAY,
        problem_code_id: "BRD",
        deleted: false,
      },
      {
        id: "w3",
        asset_id: "A02",
        type: "corrective",
        status: "done",
        closed_at: T0 + 2 * DAY,
        problem_code_id: null,
        deleted: false,
      },
      {
        id: "w4",
        asset_id: "A02",
        type: "preventive",
        status: "done",
        closed_at: T0 + 2 * DAY,
        problem_code_id: null,
        deleted: false,
      },
      {
        id: "w5",
        asset_id: "A02",
        type: "preventive",
        status: "done",
        closed_at: T0 + 2 * DAY,
        problem_code_id: "VIB",
        deleted: false,
      },
      {
        id: "w6",
        asset_id: "A03",
        type: "corrective",
        status: "in_progress",
        closed_at: null,
        problem_code_id: "VIB",
        deleted: false,
      },
      {
        id: "w7",
        asset_id: "Z",
        type: "corrective",
        status: "done",
        closed_at: T0 + 2 * DAY,
        problem_code_id: "VIB",
        deleted: false,
      },
    ];
    const assets = [...new Set(stops.map((s) => s.asset_id)), "IDLE"];
    const r = reliabilityReport(stops, wos, assets, period, now);
    expect(r.asset_count).toBe(13);
    expect(r.figures.failures).toBe(12);
    expect(r.figures.ended).toBe(12);
    expect(r.figures.downtime_ms).toBe(78 * H);
    expect(r.figures.availability).toBeCloseTo((13 * 10 * DAY - 78 * H) / (13 * 10 * DAY));
    expect(r.assets).toHaveLength(10);
    expect(r.assets[0]?.asset_id).toBe("A11");
    expect(r.assets[0]?.downtime_ms).toBe(12 * H);
    expect(r.top_problem_codes).toEqual([
      { code_id: "BRD", count: 2 },
      { code_id: "VIB", count: 1 },
      { code_id: null, count: 1 },
    ]);
    // A deleted asset whose stop counts is added to the scope.
    const gone = reliabilityReport(stops, [], ["A00"], period, now);
    expect(gone.asset_count).toBe(12);
  });

  it("compares the device's and the server's figures: failures, ended, downtime within a minute", () => {
    const a = figuresOf({
      failures: 2,
      ended: 1,
      downtime_ms: 5 * H,
      repair_ms: H,
      period_ms: DAY,
    });
    expect(sameFigures(a, { ...a, downtime_ms: 5 * H + 60_000 })).toBe(true);
    expect(sameFigures(a, { ...a, downtime_ms: 5 * H + 60_001 })).toBe(false);
    expect(sameFigures(a, { ...a, ended: 2 })).toBe(false);
    expect(sameFigures(a, { ...a, failures: 3 })).toBe(false);
  });

  it("counts problem codes only for work orders done inside the period cut at now", () => {
    const w = (closed_at: number): ReliabilityWorkOrder => ({
      id: String(closed_at),
      asset_id: "A",
      type: "corrective",
      status: "done",
      closed_at,
      problem_code_id: "BRD",
      deleted: false,
    });
    const counts = topProblemCodes(
      [w(T0 - 1), w(T0), w(T0 + H), w(T0 + 2 * H)],
      { from: T0, to: T0 + DAY },
      T0 + H + 1,
    );
    expect(counts).toEqual([{ code_id: "BRD", count: 2 }]);
  });
});

// ----- properties -----

interface StopDraft {
  asset: string;
  start: number;
  length: number | null;
  reason: string;
  deleted: boolean;
}

const arbStops: fc.Arbitrary<StopDraft[]> = fc.array(
  fc.record({
    asset: fc.constantFrom("A", "B"),
    start: fc.integer({ min: -5 * DAY, max: 15 * DAY }),
    length: fc.option(fc.integer({ min: 0, max: 3 * DAY }), { nil: null }),
    reason: fc.constantFrom("breakdown", "breakdown", "planned"),
    deleted: fc.boolean(),
  }),
  { maxLength: 12 },
);

function toStops(list: readonly StopDraft[]): ReliabilityStop[] {
  return list.map((s, i) => ({
    id: `s${i}`,
    asset_id: s.asset,
    started_at: T0 + s.start,
    ended_at: s.length === null ? null : T0 + s.start + s.length,
    reason: s.reason,
    deleted: s.deleted && i % 3 === 0,
  }));
}

const arbPeriod = fc
  .record({
    from: fc.integer({ min: -2 * DAY, max: 8 * DAY }),
    length: fc.integer({ min: 0, max: 10 * DAY }),
  })
  .map(({ from, length }) => ({ from: T0 + from, to: T0 + from + length }));
const arbNow = fc.integer({ min: -3 * DAY, max: 20 * DAY }).map((n) => T0 + n);

describe("stops without a reason (contracts §144)", () => {
  const period = { from: T0, to: T0 + 10 * DAY };
  const now = T0 + 10 * DAY;

  it("names them in `unspecified` and counts them in no other figure", () => {
    const base: ReliabilityStop[] = [
      stop({ id: "b1", started_at: T0 + DAY, ended_at: T0 + DAY + 2 * H }),
      stop({
        id: "p1",
        started_at: T0 + 2 * DAY,
        ended_at: T0 + 2 * DAY + 5 * H,
        reason: "planned",
      }),
    ];
    const withUnspecified: ReliabilityStop[] = [
      ...base,
      stop({
        id: "u1",
        started_at: T0 + 3 * DAY,
        ended_at: T0 + 3 * DAY + 3 * H,
        reason: "unspecified",
      }),
      stop({
        id: "u2",
        started_at: T0 + 4 * DAY,
        ended_at: T0 + 4 * DAY + H,
        reason: "unspecified",
        asset_id: "B",
      }),
      // not live, or before the period, or in another reason: not named
      stop({
        id: "u3",
        started_at: T0 + 5 * DAY,
        ended_at: T0 + 5 * DAY + H,
        reason: "unspecified",
        deleted: true,
      }),
      stop({ id: "u4", started_at: T0 - DAY, ended_at: T0 - DAY + H, reason: "unspecified" }),
    ];
    const plain = reliabilityReport(base, [], ["A", "B"], period, now);
    const mixed = reliabilityReport(withUnspecified, [], ["A", "B"], period, now);
    expect(plain.unspecified).toEqual({ stops: 0, downtime_ms: 0 });
    expect(mixed.unspecified).toEqual({ stops: 2, downtime_ms: 4 * H });
    // failures, downtime, MTBF, MTTR, availability and the per-asset list are the same without them
    expect(mixed.figures).toEqual(plain.figures);
    expect(mixed.assets).toEqual(plain.assets);
    expect(mixed.asset_count).toBe(plain.asset_count);
    expect(sameFigures(mixed.figures, plain.figures)).toBe(true);
  });

  it("cuts an open one at now and counts the ones that start in the period only", () => {
    const stops: ReliabilityStop[] = [
      stop({ id: "open", started_at: T0 + 9 * DAY, ended_at: null, reason: "unspecified" }),
      stop({ id: "later", started_at: T0 + 20 * DAY, ended_at: null, reason: "unspecified" }),
    ];
    const cut = T0 + 9 * DAY + 6 * H;
    const r = reliabilityReport(stops, [], ["A"], period, cut);
    expect(r.unspecified).toEqual({ stops: 1, downtime_ms: 6 * H });
    expect(r.figures.failures).toBe(0);
    expect(r.figures.downtime_ms).toBe(0);
  });

  it("counts two overlapping stops of one asset once in the time, twice in the number", () => {
    const stops: ReliabilityStop[] = [
      stop({ id: "u1", started_at: T0 + DAY, ended_at: T0 + DAY + 4 * H, reason: "unspecified" }),
      stop({
        id: "u2",
        started_at: T0 + DAY + 2 * H,
        ended_at: T0 + DAY + 6 * H,
        reason: "unspecified",
      }),
    ];
    expect(reliabilityReport(stops, [], ["A"], period, now).unspecified).toEqual({
      stops: 2,
      downtime_ms: 6 * H,
    });
  });
});

describe("reliability properties (contracts §55)", () => {
  it("availability stays in [0, 1] for an asset and for a site", () => {
    fc.assert(
      fc.property(arbStops, arbPeriod, arbNow, (list, period, now) => {
        const stops = toStops(list);
        const one = figuresOf(assetSums(stops, "A", period, now)).availability;
        const site = reliabilityReport(stops, [], ["A", "B"], period, now).figures.availability;
        return [one, site].every((a) => a === null || (a >= 0 && a <= 1));
      }),
    );
  });

  it("MTBF × failures + downtime = the period when there are failures", () => {
    fc.assert(
      fc.property(arbStops, arbPeriod, arbNow, (list, period, now) => {
        const s = assetSums(toStops(list), "A", period, now);
        const f = figuresOf(s);
        if (f.failures === 0) return f.mtbf_ms === null;
        const back = (f.mtbf_ms ?? 0) * f.failures + f.downtime_ms;
        return Math.abs(back - s.period_ms) < 1e-6 * Math.max(1, s.period_ms);
      }),
    );
  });

  it("splitting a period in two keeps failures and downtime additive", () => {
    fc.assert(
      fc.property(
        arbStops,
        arbPeriod,
        fc.double({ min: 0, max: 1, noNaN: true }),
        arbNow,
        (list, period, cut, now) => {
          const stops = toStops(list);
          const mid = Math.floor(period.from + (period.to - period.from) * cut);
          const whole = assetSums(stops, "A", period, now);
          const a = assetSums(stops, "A", { from: period.from, to: mid }, now);
          const b = assetSums(stops, "A", { from: mid, to: period.to }, now);
          return (
            whole.failures === a.failures + b.failures &&
            whole.downtime_ms === a.downtime_ms + b.downtime_ms &&
            whole.period_ms === a.period_ms + b.period_ms
          );
        },
      ),
    );
  });

  it("an open stop grows with now, and nothing counts past now", () => {
    fc.assert(
      fc.property(
        arbStops,
        arbPeriod,
        arbNow,
        fc.integer({ min: 0, max: 5 * DAY }),
        (list, period, now, later) => {
          const stops = [
            ...toStops(list),
            stop({ id: "open", started_at: period.from, ended_at: null }),
          ];
          const before = assetSums(stops, "A", period, now);
          const after = assetSums(stops, "A", period, now + later);
          const cut = cutPeriod(period, now);
          return (
            after.downtime_ms >= before.downtime_ms &&
            before.downtime_ms <= cut.to - cut.from &&
            after.failures >= before.failures
          );
        },
      ),
    );
  });
});

describe("time conflicts of the seen times (contracts §55)", () => {
  const seen = (s: Partial<Parameters<typeof stopTimeConflicts>[1] & object> = {}) => ({
    started_seen_at: T0,
    ended_seen_at: T0 + 2 * H,
    resolved: null,
    ...s,
  });

  it("flags a start more than 15 minutes from what the server saw, always", () => {
    expect(
      stopTimeConflicts(
        { started_at: T0 - TIME_CONFLICT_MS, ended_at: null, deleted: false },
        seen(),
      ),
    ).toEqual([]);
    expect(
      stopTimeConflicts(
        { started_at: T0 - TIME_CONFLICT_MS - 1, ended_at: null, deleted: false },
        seen(),
      ),
    ).toEqual([{ field: "started_at", device_at: T0 - TIME_CONFLICT_MS - 1, server_at: T0 }]);
    expect(stopTimeConflicts({ started_at: T0 - H, ended_at: null, deleted: false }, null)).toEqual(
      [],
    );
  });

  it("flags an end only when the server saw the start before the device's end", () => {
    const end = T0 + 2 * H - 30 * 60_000;
    expect(stopTimeConflicts({ started_at: T0, ended_at: end, deleted: false }, seen())).toEqual([
      { field: "ended_at", device_at: end, server_at: T0 + 2 * H },
    ]);
    // The whole stop arrived at once, after it had ended: the server never counted it.
    expect(
      stopTimeConflicts(
        { started_at: T0 - 3 * H, ended_at: T0 - 2 * H, deleted: false },
        seen({ started_seen_at: T0, ended_seen_at: T0 }),
      ).map((c) => c.field),
    ).toEqual(["started_at"]);
  });

  it("drops a field a manager resolved for that very time; another time is a difference again", () => {
    const end = T0 + H;
    const resolved = { ended_at: { use: "device" as const, value: end } };
    expect(
      stopTimeConflicts({ started_at: T0, ended_at: end, deleted: false }, seen({ resolved })),
    ).toEqual([]);
    expect(
      stopTimeConflicts(
        { started_at: T0, ended_at: end - 60_000, deleted: false },
        seen({ resolved }),
      ),
    ).toHaveLength(1);
  });
});

describe("totals by machine (the owner, 2026-09-29)", () => {
  const asset = (id: string, kind: string, parent_id: string | null = null, deleted = false) =>
    ({ id, kind, parent_id, deleted }) satisfies ReliabilityAsset;
  // M1 ⟵ S1 (sub-assembly) ⟵ P1 (position); M2 alone; P9 a position whose machine was deleted
  const TREE: ReliabilityAsset[] = [
    asset("M1", "machine"),
    asset("S1", "sub_assembly", "M1"),
    asset("P1", "position", "S1"),
    asset("M2", "machine"),
    asset("M9", "machine", null, true),
    asset("P9", "position", "M9"),
    asset("R1", "sub_assembly"),
    asset("P2", "position", "R1"),
  ];
  const tree = new Map(TREE.map((a) => [a.id, a]));
  const period = { from: T0, to: T0 + 10 * DAY };
  const now = T0 + 20 * DAY;

  it("finds an asset's machine: itself, the nearest machine above, or the root of what is left", () => {
    expect(machineOf("M1", tree)).toBe("M1");
    expect(machineOf("S1", tree)).toBe("M1");
    expect(machineOf("P1", tree)).toBe("M1");
    expect(machineOf("P9", tree)).toBe("M9");
    expect(machineOf("P2", tree)).toBe("R1");
    expect(machineOf("unknown", tree)).toBe("unknown");
    const loop = new Map<string, ReliabilityAsset>([
      ["X", asset("X", "position", "Y")],
      ["Y", asset("Y", "position", "X")],
    ]);
    expect(["X", "Y"]).toContain(machineOf("X", loop));
  });

  it("sums a site over its live machines, a part's stop on its machine", () => {
    const stops = [
      stop({ id: "a", asset_id: "P1", started_at: T0 + DAY, ended_at: T0 + DAY + H }),
      stop({ id: "b", asset_id: "M2", started_at: T0 + 2 * DAY, ended_at: T0 + 2 * DAY + H }),
      stop({ id: "c", asset_id: "P9", started_at: T0 + 3 * DAY, ended_at: T0 + 3 * DAY + H }),
    ];
    const scoped = byMachine(stops, [], TREE, null);
    // a live part keeps its machine in the sums even when the machine itself was deleted
    expect(scoped.assetIds).toEqual(["M1", "M2", "M9", "R1"]);
    expect(scoped.stops.map((s) => s.asset_id)).toEqual(["M1", "M2", "M9"]);
    const report = reliabilityReport(scoped.stops, [], scoped.assetIds, period, now);
    expect(report.figures.failures).toBe(3);
    expect(report.asset_count).toBe(4);
    expect(report.assets.map((a) => a.asset_id).sort()).toEqual(["M1", "M2", "M9"]);
  });

  it("gives a machine's card its parts' stops and a part's card its own", () => {
    const stops = [
      stop({ id: "a", asset_id: "P1", started_at: T0 + DAY, ended_at: T0 + DAY + H }),
      stop({ id: "b", asset_id: "M1", started_at: T0 + 2 * DAY, ended_at: T0 + 2 * DAY + H }),
      stop({ id: "c", asset_id: "M2", started_at: T0 + 3 * DAY, ended_at: T0 + 3 * DAY + H }),
    ];
    const wos: ReliabilityWorkOrder[] = [
      {
        id: "w",
        asset_id: "S1",
        type: "corrective",
        status: "done",
        closed_at: T0 + DAY,
        problem_code_id: "BRD",
        deleted: false,
      },
    ];
    const machine = byMachine(stops, wos, TREE, "M1");
    expect(machine.assetIds).toEqual(["M1"]);
    expect(machine.stops.map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect(machine.workOrders.map((w) => w.asset_id)).toEqual(["M1"]);
    const part = byMachine(stops, wos, TREE, "P1");
    expect(part.stops.map((s) => s.id)).toEqual(["a"]);
    expect(part.stops[0]?.asset_id).toBe("P1");
    expect(part.workOrders).toEqual([]);
  });

  it("moving stops to machines keeps every failure, counts one machine's overlaps once, never adds downtime", () => {
    const ids = ["M1", "S1", "P1", "M2", "P9", "R1", "P2"] as const;
    const arbStop = fc.record({
      asset: fc.constantFrom(...ids),
      start: fc.integer({ min: 0, max: 9 * 24 }),
      hours: fc.integer({ min: 1, max: 30 }),
    });
    fc.assert(
      fc.property(fc.array(arbStop, { maxLength: 12 }), (raw) => {
        const stops = raw.map((r, i) =>
          stop({
            id: `s${i}`,
            asset_id: r.asset,
            started_at: T0 + r.start * H,
            ended_at: T0 + (r.start + r.hours) * H,
          }),
        );
        const flat = reliabilityReport(stops, [], [...ids], period, now);
        const scoped = byMachine(stops, [], TREE, null);
        const machines = reliabilityReport(scoped.stops, [], scoped.assetIds, period, now);
        return (
          machines.figures.failures === flat.figures.failures &&
          machines.figures.ended === flat.figures.ended &&
          machines.figures.downtime_ms <= flat.figures.downtime_ms
        );
      }),
      { numRuns: 200 },
    );
  });
});
