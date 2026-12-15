// Nested PM (contracts §98): the window, which absorptions count, the cover of an occurrence
// (listed / pending / none, chains), what an absorber's work order takes, and the merged checklist.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { instantOf, occurrenceAt, pmPlanOf } from "../src/pm.ts";
import {
  absorbedOf,
  absorbsIdsOf,
  anyAbsorbs,
  listedIndex,
  mergeAbsorbed,
  occurrenceKey,
  type PmAbsorbedPart,
  type PmGroupView,
  pmAbsorbedInto,
  pmAbsorbProblem,
  pmAbsorbWindow,
  pmCoverOf,
  pmEffectiveAbsorbers,
  pmGroupSchedule,
  pmInAbsorbWindow,
  pmPendingDates,
  pmSkipNext,
} from "../src/pm-groups.ts";
import type { ChecklistItem } from "../src/tables/pm.ts";
import { showIfValid } from "../src/zod/pm.ts";

const DAY = 86_400_000;
const SITE = "01J0000000000000000000SITE";
const ASSET = "01J000000000000000000ASSET";
const Q = "01J00000000000000000000QQQ";
const M = "01J00000000000000000000MMM";
const W = "01J00000000000000000000WWW";
const ZONE = "America/Los_Angeles";

/** 23:59:59.999 local on the day, as the form writes a due date. */
function endOf(y: number, mo: number, d: number): number {
  return instantOf({ y, mo, d, h: 23, mi: 59, s: 59, ms: 999 }, ZONE);
}

type Fields = Record<string, unknown>;

function schedule(over: Fields): Fields {
  return {
    site_id: SITE,
    asset_id: ASSET,
    title: "PM",
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    start_at: endOf(2026, 10, 5),
    lead_days: 3,
    active: true,
    ...over,
  };
}

/** A view over plain schedules, with a set of listed and generated occurrences. */
function view(
  schedules: Record<string, Fields>,
  opts: { listed?: string[]; generated?: string[]; lastDue?: Record<string, number> } = {},
): PmGroupView {
  const listed = new Set(opts.listed ?? []);
  const generated = new Set(opts.generated ?? []);
  return {
    fields: (id) => schedules[id],
    absorberIds: (id) =>
      Object.entries(schedules)
        .filter(([, f]) => absorbsIdsOf(f).includes(id))
        .map(([aid]) => aid),
    zone: () => ZONE,
    lastDue: (id) => opts.lastDue?.[id] ?? null,
    generated: (id, due) => generated.has(occurrenceKey(id, due)),
    listed: (id, due) => listed.has(occurrenceKey(id, due)),
  };
}

describe("the window (contracts §98.1)", () => {
  it("is the absorber's due day ± the absorbed lead, in site days", () => {
    const dA = endOf(2026, 11, 2);
    expect(pmInAbsorbWindow(dA, endOf(2026, 10, 30), 3, ZONE)).toBe(true);
    expect(pmInAbsorbWindow(dA, endOf(2026, 11, 5), 3, ZONE)).toBe(true);
    expect(pmInAbsorbWindow(dA, endOf(2026, 11, 6), 3, ZONE)).toBe(false);
    expect(pmInAbsorbWindow(dA, endOf(2026, 10, 29), 3, ZONE)).toBe(false);
    expect(
      pmInAbsorbWindow(
        dA,
        instantOf({ y: 2026, mo: 11, d: 2, h: 0, mi: 0, s: 0, ms: 0 }, ZONE),
        0,
        ZONE,
      ),
    ).toBe(true);
    expect(pmInAbsorbWindow(dA, endOf(2026, 11, 3), 0, ZONE)).toBe(false);
  });

  it("an instant is in [from, to) exactly when it is in the window (any lead, across DST)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 400 }),
        fc.integer({ min: -70 * 24, max: 70 * 24 }),
        fc.integer({ min: 0, max: 60 }),
        (dayA, hours, lead) => {
          const dA = endOf(2026, 1, 1) + dayA * DAY;
          const dB = dA + hours * 3_600_000;
          const { from, to } = pmAbsorbWindow(dA, lead, ZONE);
          expect(dB >= from && dB < to).toBe(pmInAbsorbWindow(dA, dB, lead, ZONE));
          expect(pmInAbsorbWindow(dA, dB, lead, ZONE)).toBe(pmInAbsorbWindow(dB, dA, lead, ZONE));
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("which absorptions count", () => {
  it("a longer calendar schedule of the same site and asset only", () => {
    const monthly = schedule({ interval_unit: "month" });
    expect(pmAbsorbProblem(monthly, schedule({}))).toBeNull();
    expect(pmAbsorbProblem(monthly, undefined)).toBe("gone");
    expect(pmAbsorbProblem(monthly, schedule({ deleted_at: 1 }))).toBe("gone");
    expect(pmAbsorbProblem(monthly, schedule({ mode: "meter" }))).toBe("calendar");
    expect(pmAbsorbProblem(monthly, schedule({ site_id: "01J0000000000000000000SIT2" }))).toBe(
      "site",
    );
    expect(pmAbsorbProblem(monthly, schedule({ asset_id: null }))).toBe("asset");
    expect(
      pmAbsorbProblem({ ...monthly, asset_id: null }, { ...schedule({}), asset_id: null }),
    ).toBe("asset");
    expect(pmAbsorbProblem(monthly, schedule({ interval_unit: "month" }))).toBe("interval");
    expect(pmAbsorbProblem(monthly, schedule({ interval_count: 5 }))).toBe("interval");
    expect(pmAbsorbProblem(monthly, schedule({ interval_count: 4 }))).toBeNull();
  });

  it("the effective absorbers: live, active, still fitting — the longest first", () => {
    const s = {
      [Q]: schedule({ interval_unit: "month", interval_count: 3, absorbs_ids: [W, M] }),
      [M]: schedule({ interval_unit: "month", absorbs_ids: [W] }),
      [W]: schedule({}),
    };
    expect(pmEffectiveAbsorbers(view(s), W).map((a) => a.id)).toEqual([Q, M]);
    expect(pmEffectiveAbsorbers(view(s), M).map((a) => a.id)).toEqual([Q]);
    expect(
      pmEffectiveAbsorbers(view({ ...s, [Q]: { ...s[Q], active: false } }), W).map((a) => a.id),
    ).toEqual([M]);
    expect(
      pmEffectiveAbsorbers(view({ ...s, [W]: { ...s[W], interval_unit: "year" } }), W),
    ).toEqual([]);
    expect(pmEffectiveAbsorbers(view({ ...s, [W]: { ...s[W], active: false } }), W)).toEqual([]);
    expect(absorbsIdsOf({ absorbs_ids: [W, "nope", W, M] })).toEqual([W, M]);
    expect(anyAbsorbs([s[W] as Fields])).toBe(false);
    expect(anyAbsorbs(Object.values(s))).toBe(true);
  });
});

describe("the cover of an occurrence", () => {
  // Weekly lube (lead 3) every Monday from 5 Oct; Monthly service (lead 3) on 2 Nov, 2 Dec …
  const monthly = schedule({
    title: "Monthly service",
    interval_unit: "month",
    start_at: endOf(2026, 11, 2),
    absorbs_ids: [W],
  });
  const weekly = schedule({ title: "Weekly lube" });
  const s = { [M]: monthly, [W]: weekly };

  it("pending on the absorber's next date when the week is in its window, none otherwise", () => {
    const v = view(s);
    expect(pmCoverOf(v, W, endOf(2026, 11, 2))).toEqual({
      kind: "pending",
      absorber_id: M,
      due: endOf(2026, 11, 2),
    });
    expect(pmCoverOf(v, W, endOf(2026, 10, 26))).toBeNull();
    expect(pmCoverOf(v, W, endOf(2026, 11, 9))).toBeNull();
    // the calendar ahead counts too (a fixed absorber's dates are known)
    expect(pmCoverOf(v, W, endOf(2026, 11, 30))).toEqual({
      kind: "pending",
      absorber_id: M,
      due: endOf(2026, 12, 2),
    });
  });

  it("listed wins; a generated absorber date is no longer pending", () => {
    const due = endOf(2026, 11, 2);
    expect(pmCoverOf(view(s, { listed: [occurrenceKey(W, due)] }), W, due)).toEqual({
      kind: "listed",
    });
    const gen = view(s, { generated: [occurrenceKey(M, due)] });
    expect(pmCoverOf(gen, W, due)).toBeNull();
  });

  it("a floating absorber covers with its current date only", () => {
    const floating = { ...monthly, mode: "floating" };
    const v = view({ [M]: floating, [W]: weekly });
    expect(pmCoverOf(v, W, endOf(2026, 11, 2))?.kind).toBe("pending");
    expect(pmCoverOf(v, W, endOf(2026, 11, 30))).toBeNull();
    const m = pmGroupSchedule(v, M);
    expect(m && pmPendingDates(v, m, 0, Number.MAX_SAFE_INTEGER)).toEqual([endOf(2026, 11, 2)]);
  });

  it("chains: an absorber date that is itself absorbed does not cover", () => {
    // Quarterly on 4 Nov absorbs Monthly's 2 Nov (two days apart, Monthly's lead 3). Weekly (lead
    // 1) on 2 Nov is in Monthly's window but not in Quarterly's: Monthly never generates 2 Nov, so
    // nothing takes Weekly's 2 Nov — it goes alone.
    const quarterly = schedule({
      title: "Quarterly",
      interval_unit: "month",
      interval_count: 3,
      start_at: endOf(2026, 11, 4),
      lead_days: 7,
      absorbs_ids: [M, W],
    });
    const lead1 = { ...weekly, lead_days: 1 };
    const v = view({ [Q]: quarterly, [M]: monthly, [W]: lead1 });
    expect(pmCoverOf(v, M, endOf(2026, 11, 2))).toEqual({
      kind: "pending",
      absorber_id: Q,
      due: endOf(2026, 11, 4),
    });
    expect(pmCoverOf(view({ [M]: monthly, [W]: lead1 }), W, endOf(2026, 11, 2))?.kind).toBe(
      "pending",
    );
    expect(pmCoverOf(v, W, endOf(2026, 11, 2))).toBeNull();
    expect(pmAbsorbedInto(v, Q, endOf(2026, 11, 4))).toEqual([
      { schedule_id: M, dues: [endOf(2026, 11, 2)] },
    ]);
    expect(pmAbsorbedInto(v, M, endOf(2026, 11, 2))).toEqual([]);
  });

  it("what the absorber's work order takes is exactly what is pending on it", () => {
    const daily = schedule({ title: "Daily wipe", interval_unit: "day", lead_days: 1 });
    const v = view({ [M]: { ...monthly, absorbs_ids: [W, Q] }, [W]: weekly, [Q]: daily });
    const due = endOf(2026, 11, 2);
    expect(pmAbsorbedInto(v, M, due)).toEqual([
      { schedule_id: W, dues: [due] },
      { schedule_id: Q, dues: [endOf(2026, 11, 1), due, endOf(2026, 11, 3)] },
    ]);
  });

  it("a floating absorbed schedule gives its run of dates from the current one", () => {
    const daily = schedule({ interval_unit: "day", mode: "floating", lead_days: 1 });
    const due = endOf(2026, 11, 2);
    // current date 1 Nov: 1, 2, 3 Nov (each "done on its due day")
    const at1 = view({
      [M]: { ...monthly, absorbs_ids: [Q] },
      [Q]: { ...daily, next_due_at: endOf(2026, 11, 1) },
    });
    expect(pmAbsorbedInto(at1, M, due)).toEqual([
      { schedule_id: Q, dues: [endOf(2026, 11, 1), due, endOf(2026, 11, 3)] },
    ]);
    // current date 30 Oct, outside the window: its next dates wait for its Done — none taken
    const at30 = view({
      [M]: { ...monthly, absorbs_ids: [Q] },
      [Q]: { ...daily, next_due_at: endOf(2026, 10, 30) },
    });
    expect(pmAbsorbedInto(at30, M, due)).toEqual([]);
    const plan = pmPlanOf({ ...daily, next_due_at: endOf(2026, 11, 1) });
    expect(plan && pmSkipNext(plan, endOf(2026, 11, 1), ZONE)).toBe(endOf(2026, 11, 2));
  });

  it("skip moves a fixed schedule one calendar date on, no catch-up jump", () => {
    const plan = pmPlanOf(weekly);
    const start = weekly.start_at as number;
    expect(plan && pmSkipNext(plan, start, ZONE)).toBe(occurrenceAt(start, 1, 1, "week", ZONE));
  });
});

describe("the merged checklist", () => {
  const own = {
    version: 4,
    items: [
      { id: "a", label: "Belt", kind: "pass_fail" },
      { id: "n1", label: "A clash", kind: "text" },
    ],
    procedure_id: "01J0000000000000000000PROC",
  };
  const part: PmAbsorbedPart = {
    pm_id: W,
    title: "Weekly lube",
    dues: [1, 2],
    items: [
      { id: "a", label: "Grease", kind: "pass_fail" },
      { id: "b", label: "Leak", kind: "text", show_if: { item: "a", answer: "fail" } },
    ],
  };

  it("appends a section per absorbed schedule, its items renamed, and records what it took", () => {
    const merged = mergeAbsorbed(own, [part]);
    expect(merged).toMatchObject({ version: 4, procedure_id: own.procedure_id });
    const items = merged?.items as ChecklistItem[];
    expect(items.map((i) => [i.id, i.kind, i.label])).toEqual([
      ["a", "pass_fail", "Belt"],
      ["n1", "text", "A clash"],
      ["n1_2", "section", "Weekly lube"],
      ["n1_a", "pass_fail", "Grease"],
      ["n1_b", "text", "Leak"],
    ]);
    expect(items[4]?.show_if).toEqual({ item: "n1_a", answer: "fail" });
    expect(absorbedOf(merged)).toEqual([{ pm_id: W, title: "Weekly lube", dues: [1, 2] }]);
    expect(listedIndex([merged, null, { absorbed: "x" }])).toEqual(
      new Set([occurrenceKey(W, 1), occurrenceKey(W, 2)]),
    );
    expect(mergeAbsorbed(null, [])).toBeNull();
    expect(mergeAbsorbed(null, [{ ...part, items: [] }])?.items).toEqual([
      { id: "n1", label: "Weekly lube", kind: "section" },
    ]);
  });

  it("ids stay distinct, valid and every show_if still names an earlier pass/fail item", () => {
    const id = fc.constantFrom("a", "b", "n1", "n1_a", "n2", "x".repeat(64), "n1_2");
    const item = fc.record({
      id,
      label: fc.constant("x"),
      kind: fc.constantFrom<ChecklistItem["kind"]>("pass_fail", "text", "section"),
    });
    const list = fc.uniqueArray(item, { selector: (i) => i.id, maxLength: 6 }).map((items) =>
      items.map((it, i): ChecklistItem => {
        const earlier = items.slice(0, i).find((e) => e.kind === "pass_fail");
        return earlier && it.kind !== "section"
          ? { ...it, show_if: { item: earlier.id, answer: "pass" } }
          : it;
      }),
    );
    fc.assert(
      fc.property(list, fc.array(list, { maxLength: 3 }), (mine, others) => {
        const merged = mergeAbsorbed(
          { version: 1, items: mine },
          others.map((items, k) => ({ pm_id: W, title: `S${k}`, dues: [k], items })),
        );
        const items = (merged?.items ?? []) as ChecklistItem[];
        expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
        for (const i of items) expect(i.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(showIfValid(items)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});
