// «Same as last time» (contracts §154): the rule that finds the earlier fix a new work order or
// request should show, and the count of repeats the machine card and Reliability print. Examples
// for every edge of the windows, then properties against oracles that scan every pair.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ReliabilityAsset, ReliabilityWorkOrder } from "../src/reliability.ts";
import {
  findRepeat,
  REMARK_REPEAT_DAYS,
  REPEAT_CODE_DAYS,
  REPEAT_MACHINE_DAYS,
  type RepeatRemark,
  type RepeatWorkOrder,
  remarkRepeats,
  repeatCount,
} from "../src/repeat.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 21, 12);

function wo(fields: Partial<ReliabilityWorkOrder> & { id: string }): ReliabilityWorkOrder {
  return {
    asset_id: "M1",
    type: "corrective",
    status: "done",
    closed_at: NOW - DAY,
    problem_code_id: null,
    deleted: false,
    ...fields,
  };
}

const ago = (days: number) => NOW - days * DAY;
const ask = (code: string | null = null, machine = "M1") => ({
  machine_id: machine,
  problem_code_id: code,
  now: NOW,
});

describe("findRepeat (contracts §154.1)", () => {
  it("without a code: the most recent fix of the machine within 30 days, inclusive", () => {
    const list = [
      wo({ id: "a", closed_at: ago(40) }),
      wo({ id: "b", closed_at: ago(12) }),
      wo({ id: "c", closed_at: ago(20) }),
    ];
    expect(findRepeat(list, ask())).toEqual({
      work_order_id: "b",
      kind: "same_machine",
      at: ago(12),
      days: 12,
    });
    expect(findRepeat([wo({ id: "e", closed_at: ago(REPEAT_MACHINE_DAYS) })], ask())?.days).toBe(
      30,
    );
    expect(findRepeat([wo({ id: "f", closed_at: ago(30) - 1 })], ask())).toBeNull();
    expect(findRepeat([], ask())).toBeNull();
  });

  it("with a code: the same code within 90 days beats a newer fix of another code", () => {
    const list = [
      wo({ id: "old-same", closed_at: ago(80), problem_code_id: "BRD" }),
      wo({ id: "new-other", closed_at: ago(3), problem_code_id: "NOI" }),
    ];
    expect(findRepeat(list, ask("BRD"))).toMatchObject({
      work_order_id: "old-same",
      kind: "same_code",
      days: 80,
    });
    // no code asked: the newer one, by the 30-day branch
    expect(findRepeat(list, ask())).toMatchObject({
      work_order_id: "new-other",
      kind: "same_machine",
    });
    // the same code past 90 days falls back to the machine's 30 days
    expect(
      findRepeat(
        [wo({ id: "x", closed_at: ago(REPEAT_CODE_DAYS) - 1, problem_code_id: "BRD" })],
        ask("BRD"),
      ),
    ).toBeNull();
    expect(
      findRepeat(
        [wo({ id: "x", closed_at: ago(REPEAT_CODE_DAYS), problem_code_id: "BRD" })],
        ask("BRD"),
      ),
    ).toMatchObject({ kind: "same_code", days: 90 });
    expect(
      findRepeat([wo({ id: "y", closed_at: ago(10), problem_code_id: "NOI" })], ask("BRD")),
    ).toMatchObject({ work_order_id: "y", kind: "same_machine" });
  });

  it("ties on time go to the greater id; today is day 0; days are whole 24 h periods", () => {
    const t = ago(5);
    const list = [wo({ id: "01A", closed_at: t }), wo({ id: "01B", closed_at: t })];
    expect(findRepeat(list, ask())?.work_order_id).toBe("01B");
    expect(findRepeat([wo({ id: "t", closed_at: NOW - 3_600_000 })], ask())?.days).toBe(0);
    expect(findRepeat([wo({ id: "u", closed_at: NOW - DAY - 1 })], ask())?.days).toBe(1);
  });

  it("counts only fixes: done or closed, live, with a time, of an asset, corrective or coded", () => {
    const base = { closed_at: ago(2) };
    const none = [
      wo({ id: "open", status: "open", ...base }),
      wo({ id: "prog", status: "in_progress", ...base }),
      wo({ id: "hold", status: "on_hold", ...base }),
      wo({ id: "gone", deleted: true, ...base }),
      wo({ id: "notime", closed_at: null }),
      wo({ id: "noasset", asset_id: null, ...base }),
      wo({ id: "pm", type: "preventive", ...base }),
      wo({ id: "insp", type: "inspection", ...base }),
      wo({ id: "other", asset_id: "M2", ...base }),
      wo({ id: "future", closed_at: NOW + DAY }),
    ];
    expect(findRepeat(none, ask())).toBeNull();
    expect(
      findRepeat([wo({ id: "closed", status: "closed", ...base })], ask())?.work_order_id,
    ).toBe("closed");
    // a preventive work order that carries a problem code is a fix
    expect(
      findRepeat([wo({ id: "pmc", type: "preventive", problem_code_id: "LEA", ...base })], ask())
        ?.work_order_id,
    ).toBe("pmc");
  });

  it("agrees with an oracle that scans every work order", () => {
    const machines = ["M1", "M2"];
    const codes = [null, "BRD", "NOI"];
    const arb = fc.record({
      id: fc.string({ minLength: 1, maxLength: 3 }),
      asset_id: fc.constantFrom<string | null>(...machines, null),
      type: fc.constantFrom("corrective", "preventive", "inspection"),
      status: fc.constantFrom("open", "in_progress", "done", "closed"),
      closed_at: fc.option(
        // ages on and around the two limits are as likely as any other
        fc
          .oneof(fc.integer({ min: -5, max: 140 }), fc.constantFrom(29, 30, 31, 89, 90, 91))
          .map(ago),
        { nil: null },
      ),
      problem_code_id: fc.constantFrom<string | null>(...codes),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(arb, { maxLength: 14 }),
        fc.constantFrom(...machines),
        fc.constantFrom<string | null>(...codes),
        (list, machine, code) => {
          const got = findRepeat(list, { machine_id: machine, problem_code_id: code, now: NOW });
          const fixes = list.filter(
            (w) =>
              !w.deleted &&
              w.asset_id === machine &&
              (w.status === "done" || w.status === "closed") &&
              w.closed_at !== null &&
              w.closed_at <= NOW &&
              (w.type === "corrective" || w.problem_code_id !== null),
          );
          const later = (a: (typeof fixes)[number], b: (typeof fixes)[number] | null) =>
            b === null ||
            (a.closed_at ?? 0) > (b.closed_at ?? 0) ||
            ((a.closed_at ?? 0) === (b.closed_at ?? 0) && a.id > b.id);
          let bestCode: (typeof fixes)[number] | null = null;
          let bestAny: (typeof fixes)[number] | null = null;
          for (const w of fixes) {
            const age = NOW - (w.closed_at ?? 0);
            if (
              code !== null &&
              w.problem_code_id === code &&
              age <= 90 * DAY &&
              later(w, bestCode)
            ) {
              bestCode = w;
            }
            if (age <= 30 * DAY && later(w, bestAny)) bestAny = w;
          }
          const want = bestCode ?? bestAny;
          expect(got?.work_order_id ?? null).toBe(want?.id ?? null);
          if (got && want) {
            expect(got.kind).toBe(bestCode ? "same_code" : "same_machine");
            expect(got.days).toBe(Math.floor((NOW - (want.closed_at ?? 0)) / DAY));
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("repeatCount (contracts §154.1)", () => {
  const period = { from: ago(90), to: NOW + DAY };
  const fix = (id: string, days: number, code: string | null = "BRD", machine = "M1") =>
    wo({ id, asset_id: machine, closed_at: ago(days), problem_code_id: code });

  it("the first fix of a pair is not a repeat; three fixes 30 days apart are two", () => {
    expect(repeatCount([fix("a", 5)], period, NOW)).toBe(0);
    expect(repeatCount([fix("a", 70), fix("b", 40), fix("c", 10)], period, NOW)).toBe(2);
  });

  it("needs the same machine and the same code, and at most 90 days between two fixes", () => {
    expect(repeatCount([fix("a", 60), fix("b", 10, "NOI")], period, NOW)).toBe(0);
    expect(repeatCount([fix("a", 60), fix("b", 10, "BRD", "M2")], period, NOW)).toBe(0);
    // 91 days apart: not a repeat; exactly 90 days apart: one; one millisecond more: not
    expect(repeatCount([fix("a", 100), fix("b", 9)], period, NOW)).toBe(0);
    expect(repeatCount([fix("a", 95), fix("b", 5)], period, NOW)).toBe(1);
    const over = [wo({ id: "a", closed_at: ago(95) - 1, problem_code_id: "BRD" }), fix("b", 5)];
    expect(repeatCount(over, period, NOW)).toBe(0);
  });

  it("counts a repeat by its own time in the period, its predecessor may be older", () => {
    const list = [fix("a", 130), fix("b", 100), fix("c", 20)];
    // b is a repeat of a (30 days) but before the window; c is 80 days after b
    expect(repeatCount(list, period, NOW)).toBe(1);
    expect(repeatCount(list, { from: ago(110), to: ago(90) }, NOW)).toBe(1);
    expect(repeatCount(list, { from: ago(10), to: NOW + DAY }, NOW)).toBe(0);
  });

  it("is cut at now, and fixes without a code, open, removed or not corrective do not count", () => {
    expect(repeatCount([fix("a", 40), fix("b", -3)], { from: 0, to: NOW + 10 * DAY }, NOW)).toBe(0);
    const noise = [
      fix("a", 40),
      wo({ id: "u1", closed_at: ago(10), problem_code_id: null }),
      wo({ id: "u2", closed_at: ago(9), problem_code_id: null }),
      wo({ id: "open", status: "open", closed_at: ago(8), problem_code_id: "BRD" }),
      wo({ id: "gone", deleted: true, closed_at: ago(7), problem_code_id: "BRD" }),
    ];
    expect(repeatCount(noise, period, NOW)).toBe(0);
  });

  it("agrees with an oracle, and ignores lone fixes of other machines and shifts in time", () => {
    const arb = fc.record({
      id: fc.string({ minLength: 1, maxLength: 3 }),
      asset_id: fc.constantFrom<string | null>("M1", "M2", null),
      type: fc.constantFrom("corrective", "preventive"),
      status: fc.constantFrom("open", "done", "closed"),
      closed_at: fc.option(
        // multiples of 30 days make gaps of exactly 90 days common
        fc
          .oneof(
            fc.integer({ min: 0, max: 400 }),
            fc.integer({ min: 0, max: 13 }).map((k) => k * 30),
          )
          .map(ago),
        { nil: null },
      ),
      problem_code_id: fc.constantFrom<string | null>(null, "BRD", "NOI"),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(arb, { maxLength: 14, selector: (w) => w.id }),
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 50 }),
        (list, fromAgo, length, shiftDays) => {
          const p = { from: ago(fromAgo), to: ago(fromAgo - length) };
          const got = repeatCount(list, p, NOW);
          const fixes = list.filter(
            (w) =>
              !w.deleted &&
              w.asset_id !== null &&
              (w.status === "done" || w.status === "closed") &&
              w.closed_at !== null &&
              w.problem_code_id !== null,
          );
          const before = (a: (typeof fixes)[number], b: (typeof fixes)[number]) =>
            (a.closed_at ?? 0) < (b.closed_at ?? 0) ||
            ((a.closed_at ?? 0) === (b.closed_at ?? 0) && a.id < b.id);
          const to = Math.min(p.to, NOW);
          let want = 0;
          for (const o of fixes) {
            const at = o.closed_at ?? 0;
            if (at < p.from || at >= to) continue;
            const hasNear = fixes.some(
              (q) =>
                q !== o &&
                q.asset_id === o.asset_id &&
                q.problem_code_id === o.problem_code_id &&
                before(q, o) &&
                at - (q.closed_at ?? 0) <= 90 * DAY,
            );
            if (hasNear) want += 1;
          }
          expect(got).toBe(want);
          // a lone fix of an unrelated machine moves nothing
          const lone = wo({
            id: "lone-zz",
            asset_id: "M9",
            closed_at: ago(5),
            problem_code_id: "ZZZ",
          });
          expect(repeatCount([...list, lone], p, NOW)).toBe(got);
          // the same history one window later and `now` later counts the same
          const shift = shiftDays * DAY;
          const moved = list.map((w) =>
            w.closed_at === null ? w : { ...w, closed_at: w.closed_at + shift },
          );
          expect(repeatCount(moved, { from: p.from + shift, to: p.to + shift }, NOW + shift)).toBe(
            got,
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ----- remarks that come back (contracts §169.4) -----

describe("remarkRepeats (contracts §169.4)", () => {
  const assets: ReliabilityAsset[] = [
    { id: "M1", kind: "machine", parent_id: null, deleted: false },
    { id: "P1", kind: "position", parent_id: "M1", deleted: false },
    { id: "M2", kind: "machine", parent_id: null, deleted: false },
  ];
  const remark = (id: string, days: number, asset = "M1"): RepeatRemark => ({
    id,
    asset_id: asset,
    created_at: ago(days),
  });
  const real = (days: number, asset = "M1", fields: Partial<RepeatWorkOrder> = {}) => ({
    asset_id: asset,
    type: "corrective",
    quick_fix: false,
    created_at: ago(days),
    deleted: false,
    ...fields,
  });

  it("three remarks within 14 days make a suggestion, two do not", () => {
    const three = [remark("a", 1), remark("b", 5), remark("c", 9)];
    expect(remarkRepeats(three, [], assets, NOW)).toEqual([
      { machine_id: "M1", count: 3, readable: 3, hidden: 0, latest_id: "a" },
    ]);
    expect(remarkRepeats(three.slice(0, 2), [], assets, NOW)).toEqual([]);
  });

  it("the window is 14 days, inclusive; a remark from the future never counts", () => {
    const edge = [remark("a", 1), remark("b", 5), remark("c", REMARK_REPEAT_DAYS)];
    expect(remarkRepeats(edge, [], assets, NOW)).toHaveLength(1);
    const past = [remark("a", 1), remark("b", 5), { ...remark("c", 0), created_at: ago(14) - 1 }];
    expect(remarkRepeats(past, [], assets, NOW)).toEqual([]);
    const future = [remark("a", 1), remark("b", 5), { ...remark("c", 0), created_at: NOW + 1 }];
    expect(remarkRepeats(future, [], assets, NOW)).toEqual([]);
  });

  it("counts a remark on a position for its machine, and keeps machines apart", () => {
    const list = [
      remark("a", 1, "P1"),
      remark("b", 2, "M1"),
      remark("c", 3, "P1"),
      remark("d", 1, "M2"),
    ];
    const got = remarkRepeats(list, [], assets, NOW);
    expect(got.map((r) => [r.machine_id, r.count])).toEqual([["M1", 3]]);
  });

  it("is cut at the machine's last real work order, which a quick fix is not", () => {
    const list = [remark("a", 1), remark("b", 5), remark("c", 9)];
    // a real work order made between the second and the third remark answers the third
    expect(remarkRepeats(list, [real(7)], assets, NOW)).toEqual([]);
    // made before all of them it changes nothing
    expect(remarkRepeats(list, [real(10)], assets, NOW)).toHaveLength(1);
    // a quick fix, a preventive one, a removed one and another machine's cut nothing
    const quiet = [
      real(0, "M1", { quick_fix: true }),
      real(0, "M1", { type: "preventive" }),
      real(0, "M1", { deleted: true }),
      real(0, "M2"),
    ];
    expect(remarkRepeats(list, quiet, assets, NOW)).toHaveLength(1);
    // a work order on a position cuts its machine; one made at the very time of a remark covers it
    expect(remarkRepeats(list, [real(7, "P1")], assets, NOW)).toEqual([]);
    expect(remarkRepeats(list, [real(9)], assets, NOW)).toEqual([]);
  });

  it("adds the floor-only number a manager cannot read, and offers no latest remark then", () => {
    const two = [remark("a", 1), remark("b", 5)];
    expect(remarkRepeats(two, [], assets, NOW, new Map([["M1", 1]]))).toEqual([
      { machine_id: "M1", count: 3, readable: 2, hidden: 1, latest_id: null },
    ]);
    // only hidden ones: the machine is still named, with no readable remark
    expect(remarkRepeats([], [], assets, NOW, new Map([["M2", 3]]))).toEqual([
      { machine_id: "M2", count: 3, readable: 0, hidden: 3, latest_id: null },
    ]);
    expect(remarkRepeats(two, [], assets, NOW, new Map([["M1", 0]]))).toEqual([]);
  });

  it("orders most remarks first, then by machine, and breaks a tie of time by the later id", () => {
    const list = [
      remark("a", 1, "M2"),
      remark("b", 1, "M2"),
      remark("c", 1, "M2"),
      remark("d", 1, "M2"),
      remark("e", 2),
      remark("f", 2),
      remark("g", 2),
    ];
    const got = remarkRepeats(list, [], assets, NOW);
    expect(got.map((r) => [r.machine_id, r.count, r.latest_id])).toEqual([
      ["M2", 4, "d"],
      ["M1", 3, "g"],
    ]);
  });

  it("agrees with a plain oracle that scans every remark and work order", () => {
    const item = fc.record({
      id: fc.uuid(),
      asset: fc.constantFrom("M1", "P1", "M2"),
      days: fc.integer({ min: -2, max: 20 }),
    });
    const order = fc.record({
      asset: fc.constantFrom("M1", "P1", "M2"),
      days: fc.integer({ min: 0, max: 20 }),
      quick: fc.boolean(),
      type: fc.constantFrom("corrective", "preventive"),
      deleted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(item, { maxLength: 25 }),
        fc.array(order, { maxLength: 6 }),
        (rs, os) => {
          const remarks = rs.map((r) => ({ id: r.id, asset_id: r.asset, created_at: ago(r.days) }));
          const wos = os.map((o) =>
            real(o.days, o.asset, { quick_fix: o.quick, type: o.type, deleted: o.deleted }),
          );
          const machineOfAsset = (a: string) => (a === "P1" ? "M1" : a);
          const expected = new Map<string, number>();
          for (const r of rs) {
            const m = machineOfAsset(r.asset);
            const at = ago(r.days);
            if (at > NOW || NOW - at > 14 * DAY) continue;
            const covered = os.some(
              (o) =>
                !o.deleted &&
                !o.quick &&
                o.type === "corrective" &&
                machineOfAsset(o.asset) === m &&
                ago(o.days) >= at,
            );
            if (!covered) expected.set(m, (expected.get(m) ?? 0) + 1);
          }
          const got = new Map(
            remarkRepeats(remarks, wos, assets, NOW).map((x) => [x.machine_id, x.count]),
          );
          const want = new Map([...expected].filter(([, n]) => n >= 3));
          expect(got).toEqual(want);
        },
      ),
    );
  });
});
