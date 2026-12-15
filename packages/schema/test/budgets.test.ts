// GL codes and budgets, the pure rules (contracts §122): the fiscal year on a site's calendar, the GL
// code of a cost (every branch of the table), spend lines (rates, retracts, overrides, receipts with
// and without a line or a price, the other reasons giving nothing), committed lines (statuses,
// partial, over-received, no price, deleted), the status of a budget (total / sum / none, current /
// past, «No GL code», over, over_total, months, gaps), the warnings, and the worked example of 122.5.

import { describe, expect, it } from "vitest";
import {
  type BudgetRow,
  type BudgetStatusInput,
  budgetStatus,
  budgetWarnings,
  type CommittedInput,
  committedLines,
  fiscalMonths,
  fiscalStartMonthOf,
  fiscalYearOf,
  fiscalYearRange,
  type GlLookup,
  type GlSource,
  glCodeOf,
  glOfPart,
  glOfWorkOrder,
  isPartsSpend,
  OPENING_STOCK_NOTE,
  PARTS_SPEND_AT,
  type SpendCostRow,
  type SpendLabourRow,
  type SpendLine,
  type SpendMovementRow,
  type StateLike,
  type StateSource,
  spendInputFrom,
  spendLines,
  type UsedLine,
  usedLines,
} from "../src/budgets.ts";
import { lineCost } from "../src/money.ts";

const H = 3_600_000;
const D = 24 * H;
const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";

describe("the fiscal year (contracts §122.3)", () => {
  it("fiscalStartMonthOf reads an integer 1-12, anything else is January", () => {
    expect(fiscalStartMonthOf({ fiscal_year_start_month: 4 })).toBe(4);
    expect(fiscalStartMonthOf({ fiscal_year_start_month: 1 })).toBe(1);
    expect(fiscalStartMonthOf({ fiscal_year_start_month: 12 })).toBe(12);
    for (const bad of [0, 13, -1, 4.5, "4", null, Number.NaN, undefined, {}]) {
      expect(fiscalStartMonthOf({ fiscal_year_start_month: bad }), String(bad)).toBe(1);
    }
    expect(fiscalStartMonthOf({})).toBe(1);
    expect(fiscalStartMonthOf(null)).toBe(1);
    expect(fiscalStartMonthOf(undefined)).toBe(1);
    expect(fiscalStartMonthOf("April")).toBe(1);
    expect(fiscalStartMonthOf([4])).toBe(1);
  });

  it("a year is named by the calendar year it starts in", () => {
    const march = Date.UTC(2027, 2, 15, 12);
    const april = Date.UTC(2027, 3, 15, 12);
    expect(fiscalYearOf(march, "UTC", 1)).toBe(2027);
    expect(fiscalYearOf(march, "UTC", 4)).toBe(2026);
    expect(fiscalYearOf(april, "UTC", 4)).toBe(2027);
    expect(fiscalYearOf(Date.UTC(2026, 11, 31, 23, 59), "UTC", 12)).toBe(2026);
    expect(fiscalYearOf(Date.UTC(2027, 0, 1), "UTC", 12)).toBe(2026);
    expect(fiscalYearOf(Date.UTC(2027, 10, 30), "UTC", 12)).toBe(2026);
    expect(fiscalYearOf(Date.UTC(2027, 11, 1), "UTC", 12)).toBe(2027);
  });

  it("31 December 23:30 and 1 January 00:30 are read on the site's own clock", () => {
    // Los Angeles is UTC-8 in winter: 23:30 on 31 Dec is 07:30Z on 1 Jan.
    const laDec31 = Date.UTC(2027, 0, 1, 7, 30);
    const laJan1 = Date.UTC(2027, 0, 1, 8, 30);
    expect(fiscalYearOf(laDec31, LA, 1)).toBe(2026);
    expect(fiscalYearOf(laJan1, LA, 1)).toBe(2027);
    // The same instants in UTC are both in 2027.
    expect(fiscalYearOf(laDec31, "UTC", 1)).toBe(2027);
    // Tokyo is UTC+9: 23:30 on 31 Dec is 14:30Z; 00:30 on 1 Jan is 15:30Z on 31 Dec.
    const tokyoDec31 = Date.UTC(2026, 11, 31, 14, 30);
    const tokyoJan1 = Date.UTC(2026, 11, 31, 15, 30);
    expect(fiscalYearOf(tokyoDec31, TOKYO, 1)).toBe(2026);
    expect(fiscalYearOf(tokyoJan1, TOKYO, 1)).toBe(2027);
    expect(fiscalYearOf(tokyoJan1, "UTC", 1)).toBe(2026);
  });

  it("with an April start, 31 March 23:30 and 1 April 00:30 sit in different years (DST in Los Angeles)", () => {
    // 31 Mar 2027 in Los Angeles is PDT (UTC-7): 23:30 is 06:30Z on 1 Apr.
    expect(fiscalYearOf(Date.UTC(2027, 3, 1, 6, 30), LA, 4)).toBe(2026);
    expect(fiscalYearOf(Date.UTC(2027, 3, 1, 7, 30), LA, 4)).toBe(2027);
    // Tokyo: 23:30 on 31 Mar is 14:30Z.
    expect(fiscalYearOf(Date.UTC(2027, 2, 31, 14, 30), TOKYO, 4)).toBe(2026);
    expect(fiscalYearOf(Date.UTC(2027, 2, 31, 15, 30), TOKYO, 4)).toBe(2027);
  });

  it("the range of a year is day 1 of the start month to day 1 a year later, at 00:00 on the site's clock", () => {
    expect(fiscalYearRange(2026, "UTC", 1)).toEqual({
      from: Date.UTC(2026, 0, 1),
      to: Date.UTC(2027, 0, 1),
    });
    expect(fiscalYearRange(2026, "UTC", 4)).toEqual({
      from: Date.UTC(2026, 3, 1),
      to: Date.UTC(2027, 3, 1),
    });
    // Los Angeles: 1 Jan 2026 00:00 PST = 08:00Z; 1 Apr 2026 00:00 PDT = 07:00Z.
    expect(fiscalYearRange(2026, LA, 1)).toEqual({
      from: Date.UTC(2026, 0, 1, 8),
      to: Date.UTC(2027, 0, 1, 8),
    });
    expect(fiscalYearRange(2026, LA, 4)).toEqual({
      from: Date.UTC(2026, 3, 1, 7),
      to: Date.UTC(2027, 3, 1, 7),
    });
    // Tokyo is UTC+9 all year.
    expect(fiscalYearRange(2026, TOKYO, 1)).toEqual({
      from: Date.UTC(2025, 11, 31, 15),
      to: Date.UTC(2026, 11, 31, 15),
    });
    // An unknown zone reads as UTC, like every other date of the product.
    expect(fiscalYearRange(2026, "Not/AZone", 1)).toEqual(fiscalYearRange(2026, "UTC", 1));
  });

  it("the twelve months follow the start month, name the calendar month and tile the range", () => {
    const months = fiscalMonths(2026, "UTC", 4);
    expect(months.map((m) => m.key)).toEqual([
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
      "2026-12",
      "2027-01",
      "2027-02",
      "2027-03",
    ]);
    const range = fiscalYearRange(2026, "UTC", 4);
    expect(months[0]?.from).toBe(range.from);
    expect(months[11]?.to).toBe(range.to);
    for (let i = 1; i < 12; i++) expect(months[i]?.from).toBe(months[i - 1]?.to);
    expect(months[1]?.to).toBe(Date.UTC(2026, 5, 1));
    expect(fiscalMonths(2026, "UTC", 1).map((m) => m.key)[11]).toBe("2026-12");
  });

  it("a month in which the clocks change is one hour shorter or longer", () => {
    // Los Angeles: clocks go forward on 8 Mar 2026 (a 23-hour day) and back on 1 Nov 2026 (25).
    const byKey = new Map(fiscalMonths(2026, LA, 1).map((m) => [m.key, m]));
    const length = (key: string) => {
      const m = byKey.get(key);
      return m ? m.to - m.from : 0;
    };
    expect(length("2026-02")).toBe(28 * D);
    expect(length("2026-03")).toBe(31 * D - H);
    expect(length("2026-04")).toBe(30 * D);
    expect(length("2026-10")).toBe(31 * D);
    expect(length("2026-11")).toBe(30 * D + H);
    // The instant of midnight on 1 April is 07:00Z (PDT), on 1 March 08:00Z (PST).
    expect(byKey.get("2026-04")?.from).toBe(Date.UTC(2026, 3, 1, 7));
    expect(byKey.get("2026-03")?.from).toBe(Date.UTC(2026, 2, 1, 8));
  });
});

// ----- the GL code of a cost -----

/** A lookup over plain maps: category → code, work order → category, part → category, line → code. */
function lookupOf(maps: {
  categories?: Record<string, string | null>;
  workOrders?: Record<string, string | null>;
  parts?: Record<string, string | null>;
  lines?: Record<string, string | null>;
}): GlLookup {
  const get = (m: Record<string, string | null> | undefined, k: string) =>
    m && Object.hasOwn(m, k) ? (m[k] ?? null) : null;
  return {
    categoryGl: (id) => get(maps.categories, id),
    workOrderCategory: (id) => get(maps.workOrders, id),
    partCategory: (id) => get(maps.parts, id),
    poLineGl: (id) => get(maps.lines, id),
  };
}

const LOOKUP = lookupOf({
  categories: { cMech: "g6100", cBear: "g6200", cPlain: null },
  workOrders: { woMech: "cMech", woPlain: "cPlain", woBear: "cBear" },
  parts: { pBear: "cBear", pPlain: "cPlain", pMech: "cMech" },
  lines: { lineOverride: "g6300", linePlain: null },
});

describe("glCodeOf (contracts §122.2)", () => {
  const movement = (
    reason: string,
    part_id: string,
    work_order_id: string | null,
    po_line_id: string | null,
  ): GlSource => ({ kind: "movement", reason, part_id, work_order_id, po_line_id });

  const cases: Array<[string, GlSource, string | null]> = [
    // labour: the work order's category's code, nothing else
    [
      "labour on a work order in a mapped category",
      { kind: "labour", work_order_id: "woMech" },
      "g6100",
    ],
    [
      "labour on a work order whose category has no code",
      { kind: "labour", work_order_id: "woPlain" },
      null,
    ],
    ["labour on a work order that is not known", { kind: "labour", work_order_id: "woGone" }, null],
    // other: its own override first, then the work order's
    [
      "a cost with an override",
      { kind: "other", work_order_id: "woMech", gl_code_id: "g6300" },
      "g6300",
    ],
    ["a cost without one", { kind: "other", work_order_id: "woMech", gl_code_id: null }, "g6100"],
    [
      "a cost without one on a work order with no code",
      { kind: "other", work_order_id: "woPlain", gl_code_id: null },
      null,
    ],
    [
      "a cost with an override on a work order with no code",
      { kind: "other", work_order_id: "woPlain", gl_code_id: "g6300" },
      "g6300",
    ],
    // a receipt: its line's override, then the part's
    [
      "a receipt on a line with an override",
      movement("receipt", "pBear", null, "lineOverride"),
      "g6300",
    ],
    ["a receipt on a line without one", movement("receipt", "pBear", null, "linePlain"), "g6200"],
    [
      "a receipt on a line that is not known",
      movement("receipt", "pBear", null, "lineGone"),
      "g6200",
    ],
    ["a receipt without a line", movement("receipt", "pBear", null, null), "g6200"],
    [
      "a receipt of a part with no code, without a line",
      movement("receipt", "pPlain", null, null),
      null,
    ],
    ["a receipt of a part that is not known", movement("receipt", "pGone", null, null), null],
    // a receipt never reads a work order
    [
      "a receipt that names a work order anyway",
      movement("receipt", "pBear", "woMech", null),
      "g6200",
    ],
    // consumption and return: the work order's (when named), then the part's
    [
      "consumption on a work order with a code",
      movement("consumption", "pBear", "woMech", null),
      "g6100",
    ],
    [
      "consumption on a work order with no code",
      movement("consumption", "pBear", "woPlain", null),
      "g6200",
    ],
    ["consumption without a work order", movement("consumption", "pBear", null, null), "g6200"],
    [
      "consumption of a part with no code on one with no code",
      movement("consumption", "pPlain", "woPlain", null),
      null,
    ],
    ["a return on a work order with a code", movement("return", "pBear", "woMech", null), "g6100"],
    ["a return without a work order", movement("return", "pMech", null, null), "g6100"],
    // every other reason: the part's
    ["an adjustment", movement("adjustment", "pBear", null, null), "g6200"],
    ["a transfer", movement("transfer", "pBear", null, null), "g6200"],
    ["a count", movement("count", "pMech", null, null), "g6100"],
    [
      "an adjustment that names a work order and a line",
      movement("adjustment", "pBear", "woMech", "lineOverride"),
      "g6200",
    ],
  ];
  it.each(cases)("%s", (_name, source, expected) => {
    expect(glCodeOf(source, LOOKUP)).toBe(expected);
  });

  it("glOfWorkOrder and glOfPart: null stays null, an unknown id is none", () => {
    expect(glOfWorkOrder(null, LOOKUP)).toBeNull();
    expect(glOfWorkOrder("woMech", LOOKUP)).toBe("g6100");
    expect(glOfWorkOrder("woGone", LOOKUP)).toBeNull();
    expect(glOfPart("pBear", LOOKUP)).toBe("g6200");
    expect(glOfPart("pGone", LOOKUP)).toBeNull();
  });

  it("is resolved when read: mapping a category again moves the cost already recorded", () => {
    const source: GlSource = { kind: "labour", work_order_id: "woMech" };
    expect(glCodeOf(source, LOOKUP)).toBe("g6100");
    const remapped = lookupOf({
      categories: { cMech: "g6400" },
      workOrders: { woMech: "cMech" },
    });
    expect(glCodeOf(source, remapped)).toBe("g6400");
  });
});

// ----- spend -----

const S = "siteA";
const T = Date.UTC(2026, 2, 10, 9);

const labour = (id: string, extra: Partial<SpendLabourRow> = {}): SpendLabourRow => ({
  id,
  site_id: S,
  work_order_id: "woMech",
  minutes: 120,
  rate_at: 40,
  worked_on: T,
  live: true,
  ...extra,
});
const cost = (id: string, extra: Partial<SpendCostRow> = {}): SpendCostRow => ({
  id,
  site_id: S,
  work_order_id: "woMech",
  amount: 300,
  at: T,
  gl_code_id: null,
  live: true,
  ...extra,
});
const move = (
  id: string,
  reason: string,
  delta: number,
  extra: Partial<SpendMovementRow> = {},
): SpendMovementRow => ({
  id,
  site_id: S,
  part_id: "pBear",
  reason,
  delta,
  unit_cost_at: 5,
  at: T,
  work_order_id: null,
  po_line_id: null,
  live: true,
  ...extra,
});

describe("spendLines (contracts §122.5)", () => {
  const lines = (input: Partial<Parameters<typeof spendLines>[0]>) =>
    spendLines({ labour: [], costs: [], movements: [], lookup: LOOKUP, ...input });

  it("labour is minutes at the rate it was written with, on the day worked, under its work order's code", () => {
    const [line] = lines({ labour: [labour("L1", { minutes: 90, rate_at: 40 })] });
    expect(line).toEqual({
      source: "labor_entry",
      id: "L1",
      site_id: S,
      kind: "labour",
      at: T,
      amount: 60,
      gl_code_id: "g6100",
      work_order_id: "woMech",
      po_line_id: null,
      part_id: null,
      quantity: 90,
    });
  });

  it("a labour entry without a rate counts, with no known amount", () => {
    const [line] = lines({ labour: [labour("L1", { rate_at: null })] });
    expect(line?.amount).toBeNull();
    expect(line?.quantity).toBe(120);
    expect(line?.kind).toBe("labour");
  });

  it("a retracted entry and the retract row itself give nothing (neither is live)", () => {
    const out = lines({
      labour: [labour("L1", { live: false }), labour("L2", { live: false }), labour("L3")],
      costs: [cost("C1", { live: false }), cost("C2", { live: false }), cost("C3")],
      movements: [
        move("M1", "receipt", 5, { live: false }),
        move("M2", "receipt", -5, { live: false }),
        move("M3", "receipt", 5),
      ],
    });
    expect(out.map((l) => l.id)).toEqual(["L3", "C3", "M3"]);
  });

  it("an additional cost is its amount, on the day recorded, with its own override or its work order's code", () => {
    const out = lines({
      costs: [
        cost("C1", { gl_code_id: "g6300" }),
        cost("C2"),
        cost("C3", { work_order_id: "woPlain" }),
      ],
    });
    expect(out.map((l) => [l.kind, l.amount, l.gl_code_id, l.at])).toEqual([
      ["other", 300, "g6300", T],
      ["other", 300, "g6100", T],
      ["other", 300, null, T],
    ]);
    expect(out[0]?.source).toBe("additional_cost");
    expect(out[0]?.quantity).toBeNull();
  });

  it("a receipt is delta at the unit cost it was written with, to the cent; the line's override wins", () => {
    const out = lines({
      movements: [
        move("M1", "receipt", 6, { unit_cost_at: 5.0125, po_line_id: "lineOverride" }),
        move("M2", "receipt", 4, { po_line_id: "linePlain" }),
        move("M3", "receipt", 3),
      ],
    });
    expect(out.map((l) => [l.kind, l.amount, l.gl_code_id, l.po_line_id, l.quantity])).toEqual([
      ["parts", 30.08, "g6300", "lineOverride", 6],
      ["parts", 20, "g6200", "linePlain", 4],
      ["parts", 15, "g6200", null, 3],
    ]);
    expect(out[0]?.source).toBe("inventory_movement");
    expect(out[0]?.part_id).toBe("pBear");
  });

  it("a receipt without a line or without a price still counts; a receipt without a price has no amount", () => {
    const out = lines({
      movements: [
        move("M1", "receipt", 3),
        move("M2", "receipt", 3, { unit_cost_at: null }),
        move("M3", "receipt", 3, { unit_cost_at: 0 }),
      ],
    });
    expect(out.map((l) => l.amount)).toEqual([15, null, 0]);
  });

  it("the five other reasons give nothing, live or not, on a work order or not", () => {
    for (const reason of ["consumption", "return", "adjustment", "transfer", "count"]) {
      const out = lines({
        movements: [
          move("A", reason, reason === "consumption" ? -3 : 3),
          move("B", reason, 3, { work_order_id: "woMech" }),
          move("C", reason, 3, { po_line_id: "lineOverride" }),
        ],
      });
      expect(out, reason).toEqual([]);
    }
  });

  it("the rule is one function: only a receipt is parts spend", () => {
    expect(PARTS_SPEND_AT).toBe("receipt");
    expect(isPartsSpend("receipt")).toBe(true);
    for (const reason of [
      "consumption",
      "return",
      "adjustment",
      "transfer",
      "count",
      "",
      1,
      null,
    ]) {
      expect(isPartsSpend(reason), String(reason)).toBe(false);
    }
  });

  it("whatever the work order's status: a labour entry of a work order since deleted still counts", () => {
    const out = lines({ labour: [labour("L1", { work_order_id: "woGone" })] });
    expect(out).toHaveLength(1);
    expect(out[0]?.gl_code_id).toBeNull();
  });
});

// H1 of the review of §122: stock a plant already had when it imported its catalogue is not something
// it paid for this year. Today's import writes it as an `adjustment`; imports of earlier builds wrote a
// `receipt` with the note «Opening stock» and no purchase order line, and those rows stay in the log.
describe("opening stock is not spend (contracts §122.5, review H1)", () => {
  const lines = (movements: SpendMovementRow[]) =>
    spendLines({ labour: [], costs: [], movements, lookup: LOOKUP });

  it("the literal is one named constant", () => {
    expect(OPENING_STOCK_NOTE).toBe("Opening stock");
  });

  it("a receipt without a purchase order line whose note is exactly the import's literal is not spend", () => {
    const out = lines([
      move("M1", "receipt", 400, { unit_cost_at: 25, note: OPENING_STOCK_NOTE }),
      move("M2", "receipt", 3),
    ]);
    expect(out.map((l) => [l.id, l.amount])).toEqual([["M2", 15]]);
  });

  it("only the exact note: another note, another case, a padded one or none still count", () => {
    for (const note of [
      "opening stock",
      "Opening stock ",
      " Opening stock",
      "Opening stock 2",
      "",
      null,
    ]) {
      const out = lines([move("M1", "receipt", 3, { note })]);
      expect(
        out.map((l) => l.amount),
        JSON.stringify(note),
      ).toEqual([15]);
    }
  });

  it("a receipt that names a purchase order line counts whatever its note says", () => {
    const out = lines([
      move("M1", "receipt", 6, { po_line_id: "linePlain", note: OPENING_STOCK_NOTE }),
    ]);
    expect(out.map((l) => [l.id, l.amount])).toEqual([["M1", 30]]);
  });

  it("a retracted opening receipt and an adjustment with the note give nothing either way", () => {
    expect(
      lines([
        move("M1", "receipt", 5, { note: OPENING_STOCK_NOTE, live: false }),
        move("M2", "adjustment", 400, { note: OPENING_STOCK_NOTE }),
      ]),
    ).toEqual([]);
  });

  it("the budget of a plant that imported 400 bearings at 25.00 reads nothing spent", () => {
    const status = budgetStatus({
      siteId: S,
      year: 2026,
      timeZone: "UTC",
      startMonth: 1,
      now: Date.UTC(2026, 9, 4, 17),
      budgets: [{ id: "b1", site_id: S, year: 2026, gl_code_id: null, amount: 5000 }],
      spend: lines([move("M1", "receipt", 400, { unit_cost_at: 25, note: OPENING_STOCK_NOTE })]),
      committed: [],
      codeOf: (x) => x,
    });
    expect(status.total.spent).toBe(0);
    expect(status.total.remaining).toBe(5000);
  });

  it("the adapter reads the note of a movement from the state", () => {
    const states: StateLike[] = [
      {
        cls: "row",
        entity_id: "M1",
        fields: {
          site_id: S,
          part_id: "pBear",
          reason: "receipt",
          delta: 400,
          unit_cost_at: 25,
          at: T,
          note: OPENING_STOCK_NOTE,
        },
        retracted_by: null,
      },
      {
        cls: "row",
        entity_id: "M2",
        fields: {
          site_id: S,
          part_id: "pBear",
          reason: "receipt",
          delta: 2,
          unit_cost_at: 5,
          at: T,
        },
        retracted_by: null,
      },
    ];
    const byId = new Map(states.map((s) => [s.entity_id, s]));
    const source: StateSource = {
      all: (entity) => (entity === "inventory_movement" ? states : []),
      get: (entity, id) => (entity === "inventory_movement" ? byId.get(id) : undefined),
    };
    const out = spendLines(spendInputFrom(source));
    expect(out.map((l) => [l.id, l.amount])).toEqual([["M2", 10]]);
  });
});

// ----- committed -----

describe("committedLines (contracts §122.6)", () => {
  const order = (id: string, status: string, live = true) => ({ id, status, live });
  const poLine = (
    id: string,
    po: string,
    qty: number,
    extra: Partial<CommittedInput["lines"] extends Iterable<infer L> ? L : never> = {},
  ) => ({
    id,
    site_id: S,
    purchase_order_id: po,
    part_id: "pBear",
    qty,
    unit_price: 5,
    gl_code_id: null,
    live: true,
    ...extra,
  });
  const committed = (input: Partial<CommittedInput>) =>
    committedLines({ orders: [], lines: [], movements: [], lookup: LOOKUP, ...input });

  it("only approved, sent and partly received orders commit; drafts, submitted, received and cancelled do not", () => {
    for (const [status, expected] of [
      ["draft", 0],
      ["submitted", 0],
      ["approved", 1],
      ["sent", 1],
      ["partly_received", 1],
      ["received", 0],
      ["cancelled", 0],
    ] as const) {
      const out = committed({ orders: [order("O", status)], lines: [poLine("L", "O", 10)] });
      expect(out, status).toHaveLength(expected);
    }
  });

  it("a line commits what is open, priced, under its override or its part's code", () => {
    const [a, b] = committed({
      orders: [order("O", "approved")],
      lines: [
        poLine("L1", "O", 10),
        poLine("L2", "O", 4, { gl_code_id: "g6300", unit_price: 2.5 }),
      ],
    });
    expect(a).toEqual({
      line_id: "L1",
      purchase_order_id: "O",
      site_id: S,
      part_id: "pBear",
      open: 10,
      amount: 50,
      gl_code_id: "g6200",
    });
    expect(b?.amount).toBe(10);
    expect(b?.gl_code_id).toBe("g6300");
  });

  it("a receipt moves its value from committed to spent; a partial receipt leaves the rest open", () => {
    const out = committed({
      orders: [order("O", "partly_received")],
      lines: [poLine("L1", "O", 10)],
      movements: [move("M1", "receipt", 6, { po_line_id: "L1" })],
    });
    expect(out.map((l) => [l.open, l.amount])).toEqual([[4, 20]]);
  });

  it("a line received in full, or over, is not committed at all", () => {
    const full = committed({
      orders: [order("O", "partly_received")],
      lines: [poLine("L1", "O", 10)],
      movements: [
        move("M1", "receipt", 6, { po_line_id: "L1" }),
        move("M2", "receipt", 4, { po_line_id: "L1" }),
      ],
    });
    expect(full).toEqual([]);
    const over = committed({
      orders: [order("O", "approved")],
      lines: [poLine("L1", "O", 10)],
      movements: [move("M1", "receipt", 12, { po_line_id: "L1" })],
    });
    expect(over).toEqual([]);
  });

  it("a retracted receipt gives its quantity back to the line; other movements and other lines change nothing", () => {
    const out = committed({
      orders: [order("O", "approved")],
      lines: [poLine("L1", "O", 10), poLine("L2", "O", 3)],
      movements: [
        move("M1", "receipt", 6, { po_line_id: "L1", live: false }),
        move("M2", "receipt", -6, { po_line_id: "L1", live: false }),
        move("M3", "consumption", -6, { po_line_id: "L1" }),
        move("M4", "receipt", 3, { po_line_id: "L2" }),
        move("M5", "receipt", 5),
      ],
    });
    expect(out.map((l) => [l.line_id, l.open])).toEqual([["L1", 10]]);
  });

  it("a line without a price is committed with no known amount", () => {
    const [line] = committed({
      orders: [order("O", "sent")],
      lines: [poLine("L1", "O", 7, { unit_price: null })],
    });
    expect(line?.open).toBe(7);
    expect(line?.amount).toBeNull();
  });

  it("a deleted order, a deleted line and a line of an unknown order commit nothing", () => {
    expect(
      committed({ orders: [order("O", "approved", false)], lines: [poLine("L1", "O", 10)] }),
    ).toEqual([]);
    expect(
      committed({
        orders: [order("O", "approved")],
        lines: [poLine("L1", "O", 10, { live: false })],
      }),
    ).toEqual([]);
    expect(committed({ orders: [], lines: [poLine("L1", "O", 10)] })).toEqual([]);
  });

  it("a fractional quantity is carried to six places", () => {
    const [line] = committed({
      orders: [order("O", "approved")],
      lines: [poLine("L1", "O", 2.5, { unit_price: 3.3333 })],
      // a receipt carries the line's price (§103.6)
      movements: [move("M1", "receipt", 0.1, { po_line_id: "L1", unit_cost_at: 3.3333 })],
    });
    expect(line?.open).toBe(2.4);
    // the line is worth lineCost(2.5, 3.3333) = 8.33; the 0.1 received 0.33 of it
    expect(line?.amount).toBe(8);
  });

  // Review L1 of §122: a receipt moves EXACTLY its own value from committed to spent. With a unit price of
  // three or four decimals the old rule (lineCost of what is still open) drifted by a cent per receipt:
  // 3 at 0.3333 is 1.00, received one by one 0.33 + 0.33 + 0.33 = 0.99.
  describe("a receipt moves exactly its value from committed to spent (§67.1, review L1)", () => {
    const worth = (qty: number, price: number, received: number[]) => {
      const movements = received.map((d, i) =>
        move(`M${i}`, "receipt", d, { po_line_id: "L1", unit_cost_at: price }),
      );
      const out = committedLines({
        orders: [order("O", "partly_received")],
        lines: [poLine("L1", "O", qty, { unit_price: price })],
        movements,
        lookup: LOOKUP,
      });
      const spent = spendLines({ labour: [], costs: [], movements, lookup: LOOKUP }).reduce(
        (n, l) => n + (l.amount ?? 0),
        0,
      );
      const left = out.reduce((n, l) => n + (l.amount ?? 0), 0);
      return { spent: Math.round(spent * 100) / 100, left: Math.round(left * 100) / 100 };
    };

    it("3 at 0.3333, received one at a time: spent + committed stays 1.00 at every step", () => {
      expect(worth(3, 0.3333, [])).toEqual({ spent: 0, left: 1 });
      expect(worth(3, 0.3333, [1])).toEqual({ spent: 0.33, left: 0.67 });
      expect(worth(3, 0.3333, [1, 1])).toEqual({ spent: 0.66, left: 0.34 });
      // the crumb of a cent stays with the line until its order is received in full
      expect(worth(3, 0.3333, [1, 1, 1])).toEqual({ spent: 0.99, left: 0.01 });
    });

    it("2 at 1.005: the order is 2.01 and two receipts of 1 leave a cent committed", () => {
      expect(worth(2, 1.005, [])).toEqual({ spent: 0, left: 2.01 });
      expect(worth(2, 1.005, [1])).toEqual({ spent: 1, left: 1.01 });
      expect(worth(2, 1.005, [1, 1])).toEqual({ spent: 2, left: 0.01 });
    });

    it("more than ordered: nothing is committed, never a negative amount", () => {
      expect(worth(3, 0.3333, [2, 2])).toEqual({ spent: 1.34, left: 0 });
      expect(worth(2, 1.005, [3])).toEqual({ spent: 3.01, left: 0 });
    });

    it("whole-cent prices are as before: the open quantity at the price", () => {
      expect(worth(10, 5, [6])).toEqual({ spent: 30, left: 20 });
      expect(worth(10, 5, [6, 4])).toEqual({ spent: 50, left: 0 });
    });

    it("a fully received line with no crumb commits nothing; the quantity open is shown", () => {
      expect(
        committed({
          orders: [order("O", "approved")],
          lines: [poLine("L1", "O", 4, { unit_price: 2.5 })],
          movements: [move("M1", "receipt", 4, { po_line_id: "L1", unit_cost_at: 2.5 })],
        }),
      ).toEqual([]);
      const [crumb] = committed({
        orders: [order("O", "approved")],
        lines: [poLine("L1", "O", 3, { unit_price: 0.3333 })],
        movements: [1, 1, 1].map((d, i) =>
          move(`M${i}`, "receipt", d, { po_line_id: "L1", unit_cost_at: 0.3333 }),
        ),
      });
      expect(crumb?.open).toBe(0);
      expect(crumb?.amount).toBe(0.01);
    });

    it("a receipt priced differently from the line (an old row) is worth what it was written with", () => {
      const [line] = committed({
        orders: [order("O", "approved")],
        lines: [poLine("L1", "O", 10, { unit_price: 5 })],
        movements: [move("M1", "receipt", 2, { po_line_id: "L1", unit_cost_at: 4 })],
      });
      expect(line?.amount).toBe(42); // 50.00 ordered − 8.00 received
    });

    // Each receipt is valued on its own, to the cent, so the receipts of a line can add up to a cent or
    // two more or less than the line itself (n + 1 figures rounded, at most ⌊(n + 1) / 2⌋ cents apart).
    // Committed never goes below zero: spent + committed is the larger of the two (review L1, property 4).
    it("received in full, the receipts can add up to MORE than the line: 57 at 195.305 in four receipts is 11132.40 against 11132.39, nothing committed", () => {
      expect(lineCost(57, 195.305)).toBe(11132.39);
      expect(worth(57, 195.305, [20, 21, 3, 13])).toEqual({ spent: 11132.4, left: 0 });
      // part way, the line still has what the receipts leave of its value
      expect(worth(57, 195.305, [20, 21, 3])).toEqual({ spent: 8593.43, left: 2538.96 });
    });

    it("a budget set to the order's total is a cent over once the line is received: remaining -0.01 (Reports says «Over by $0.01»), committed stays 0", () => {
      const movements = [20, 21, 3, 13].map((d, i) =>
        move(`M${i}`, "receipt", d, { po_line_id: "L1", unit_cost_at: 195.305, at: T }),
      );
      const s = budgetStatus({
        siteId: S,
        year: 2026,
        timeZone: "UTC",
        startMonth: 1,
        now: Date.UTC(2026, 5, 15, 12),
        budgets: [{ id: "B", site_id: S, year: 2026, gl_code_id: null, amount: 11132.39 }],
        spend: spendLines({ labour: [], costs: [], movements, lookup: LOOKUP }),
        committed: committedLines({
          orders: [order("O", "partly_received")],
          lines: [poLine("L1", "O", 57, { unit_price: 195.305 })],
          movements,
          lookup: LOOKUP,
        }),
        codeOf: (id) => id,
      });
      expect(s.total).toMatchObject({ spent: 11132.4, committed: 0, remaining: -0.01 });
    });

    it("received in full, the receipts can add up to LESS than the line: 3 at 0.334 in three receipts is 0.99 against 1.00, a cent stays committed", () => {
      expect(lineCost(3, 0.334)).toBe(1);
      expect(worth(3, 0.334, [1, 1, 1])).toEqual({ spent: 0.99, left: 0.01 });
      // split another way the rounding falls the other way: 0.67 + 0.33 = 1.00
      expect(worth(3, 0.334, [2, 1])).toEqual({ spent: 1, left: 0 });
    });

    it("a priced line's receipt with no price of its own is worth the line's price", () => {
      const [line] = committed({
        orders: [order("O", "approved")],
        lines: [poLine("L1", "O", 10, { unit_price: 5 })],
        movements: [move("M1", "receipt", 2, { po_line_id: "L1", unit_cost_at: null })],
      });
      expect(line?.amount).toBe(40);
    });
  });
});

// ----- the status of a budget -----

const YEAR = 2026;
const NOW = Date.UTC(2026, 5, 15, 12);
const codeOf = (id: string) =>
  ({ g6100: "6100", g6200: "6200", g6300: "6300", gX: "5.1.02" })[id] ?? id;
const budget = (
  id: string,
  gl: string | null,
  amount: number,
  extra: Partial<BudgetRow> = {},
): BudgetRow => ({
  id,
  site_id: S,
  year: YEAR,
  gl_code_id: gl,
  amount,
  ...extra,
});
const spend = (
  kind: "labour" | "other" | "parts",
  amount: number | null,
  at: number,
  gl: string | null,
  extra: Partial<SpendLine> = {},
): SpendLine => ({
  source:
    kind === "labour" ? "labor_entry" : kind === "other" ? "additional_cost" : "inventory_movement",
  id: `${kind}-${at}-${gl}-${amount}`,
  site_id: S,
  kind,
  at,
  amount,
  gl_code_id: gl,
  work_order_id: null,
  po_line_id: null,
  part_id: null,
  quantity: null,
  ...extra,
});
const status = (input: Partial<BudgetStatusInput>) =>
  budgetStatus({
    siteId: S,
    year: YEAR,
    timeZone: "UTC",
    startMonth: 1,
    now: NOW,
    budgets: [],
    spend: [],
    committed: [],
    codeOf,
    ...input,
  } as BudgetStatusInput);

describe("budgetStatus (contracts §122.6)", () => {
  it("a total row is the site's budget; remaining is budget minus spent minus committed", () => {
    const s = status({
      budgets: [budget("B1", null, 1000)],
      spend: [spend("labour", 80, Date.UTC(2026, 3, 2), "g6100")],
      committed: [
        {
          line_id: "L",
          purchase_order_id: "O",
          site_id: S,
          part_id: "p",
          open: 4,
          amount: 20,
          gl_code_id: "g6200",
        },
      ],
    });
    expect(s.total).toEqual({
      gl_code_id: null,
      budget: 1000,
      spent: 80,
      committed: 20,
      remaining: 900,
      source: "site",
    });
    expect(s.current).toBe(true);
    expect(s.from).toBe(Date.UTC(2026, 0, 1));
    expect(s.to).toBe(Date.UTC(2027, 0, 1));
    expect(s.over_total).toBe(false);
  });

  it("without a total row the sum of the code rows is the budget; without either, none", () => {
    const sum = status({ budgets: [budget("B1", "g6100", 600), budget("B2", "g6200", 400.5)] });
    expect(sum.total.budget).toBe(1000.5);
    expect(sum.total.source).toBe("sum");
    expect(sum.total.remaining).toBe(1000.5);
    expect(sum.over_total).toBe(false);
    const none = status({ spend: [spend("other", 50, Date.UTC(2026, 3, 2), null)] });
    expect(none.total.budget).toBeNull();
    expect(none.total.source).toBeNull();
    expect(none.total.remaining).toBeNull();
    expect(none.total.spent).toBe(50);
    expect(none.byGl.map((l) => l.remaining)).toEqual([null]);
  });

  it("a total row wins over the code rows; code rows above it are said, not refused", () => {
    const s = status({
      budgets: [budget("B1", null, 1000), budget("B2", "g6100", 700), budget("B3", "g6200", 400)],
    });
    expect(s.total.budget).toBe(1000);
    expect(s.total.source).toBe("site");
    expect(s.over_total).toBe(true);
    const equal = status({
      budgets: [budget("B1", null, 1000), budget("B2", "g6100", 600), budget("B3", "g6200", 400)],
    });
    expect(equal.over_total).toBe(false);
    // Code rows only: they are the total, never "above" it.
    expect(status({ budgets: [budget("B2", "g6100", 700)] }).over_total).toBe(false);
  });

  it("another site's or another year's rows and lines are not this budget", () => {
    const at = Date.UTC(2026, 3, 2);
    const s = status({
      budgets: [
        budget("B1", null, 1000),
        budget("B2", null, 5, { site_id: "siteB" }),
        budget("B3", null, 7, { year: 2025 }),
      ],
      spend: [
        spend("other", 10, at, null),
        spend("other", 99, at, null, { site_id: "siteB" }),
        spend("other", 98, Date.UTC(2025, 11, 31, 23), null),
        spend("other", 97, Date.UTC(2027, 0, 1), null),
      ],
    });
    expect(s.total.budget).toBe(1000);
    expect(s.total.spent).toBe(10);
  });

  it("the year is half-open: the first instant is in, the first instant of the next year is out", () => {
    const s = status({
      budgets: [budget("B1", null, 100)],
      spend: [
        spend("other", 1, Date.UTC(2026, 0, 1), null),
        spend("other", 2, Date.UTC(2027, 0, 1) - 1, null),
        spend("other", 4, Date.UTC(2027, 0, 1), null),
        spend("other", 8, Date.UTC(2026, 0, 1) - 1, null),
      ],
    });
    expect(s.total.spent).toBe(3);
    expect(s.byMonth[0]?.other).toBe(1);
    expect(s.byMonth[11]?.other).toBe(2);
  });

  it("a past year counts no committed: committed and remaining ignore it", () => {
    const line = {
      line_id: "L",
      purchase_order_id: "O",
      site_id: S,
      part_id: "p",
      open: 4,
      amount: 20,
      gl_code_id: "g6200",
    };
    const past = status({
      now: Date.UTC(2027, 1, 1),
      budgets: [budget("B1", null, 100)],
      committed: [line],
    });
    expect(past.current).toBe(false);
    expect(past.total.committed).toBeNull();
    expect(past.total.remaining).toBe(100);
    expect(past.byGl).toEqual([]);
    expect(past.gaps.committed_no_price).toBe(0);
    // A future year: the same.
    const future = status({ year: 2027, now: NOW, budgets: [], committed: [line] });
    expect(future.current).toBe(false);
    expect(future.total.committed).toBeNull();
  });

  it("the codes with a row, spend or committed, ordered by code text; «No GL code» last", () => {
    const at = Date.UTC(2026, 3, 2);
    const s = status({
      budgets: [budget("B1", "g6200", 2000), budget("B2", "gX", 50)],
      spend: [
        spend("other", 10, at, null),
        spend("other", 300, at, "g6300"),
        spend("other", 30, at, "g6200"),
      ],
      committed: [
        {
          line_id: "L",
          purchase_order_id: "O",
          site_id: S,
          part_id: "p",
          open: 4,
          amount: 20,
          gl_code_id: "g6100",
        },
      ],
    });
    expect(s.byGl.map((l) => l.gl_code_id)).toEqual(["gX", "g6100", "g6200", "g6300", null]);
    const byKey = new Map(s.byGl.map((l) => [l.gl_code_id, l]));
    expect(byKey.get("g6200")).toEqual({
      gl_code_id: "g6200",
      budget: 2000,
      spent: 30,
      committed: 0,
      remaining: 1970,
    });
    expect(byKey.get("g6100")).toEqual({
      gl_code_id: "g6100",
      budget: null,
      spent: 0,
      committed: 20,
      remaining: null,
    });
    expect(byKey.get(null)).toEqual({
      gl_code_id: null,
      budget: null,
      spent: 10,
      committed: 0,
      remaining: null,
    });
  });

  it("«No GL code» is left out when nothing is booked to it, and a code with a row but no spend stays", () => {
    const s = status({ budgets: [budget("B1", "g6200", 2000)] });
    expect(s.byGl).toHaveLength(1);
    expect(s.byGl[0]).toEqual({
      gl_code_id: "g6200",
      budget: 2000,
      spent: 0,
      committed: 0,
      remaining: 2000,
    });
  });

  it("a negative remaining is kept as it is (the screen says «Over by»)", () => {
    const s = status({
      budgets: [budget("B1", null, 100), budget("B2", "g6100", 50)],
      spend: [spend("other", 130, Date.UTC(2026, 3, 2), "g6100")],
    });
    expect(s.total.remaining).toBe(-30);
    expect(s.byGl[0]?.remaining).toBe(-80);
  });

  it("the months: twelve of them, each kind apart, the cumulative total running", () => {
    const s = status({
      startMonth: 4,
      now: Date.UTC(2026, 5, 15),
      spend: [
        spend("labour", 80, Date.UTC(2026, 3, 1), "g6100"),
        spend("parts", 30, Date.UTC(2026, 2 + 1, 10), "g6200"),
        spend("other", 300, Date.UTC(2026, 3, 20), "g6300"),
        spend("parts", 20, Date.UTC(2027, 2, 31, 23), "g6200"),
        spend("labour", 5, Date.UTC(2027, 3, 1), null),
      ],
    });
    expect(s.byMonth).toHaveLength(12);
    expect(s.byMonth[0]).toEqual({
      month: "2026-04",
      labour: 80,
      other: 300,
      parts: 30,
      total: 410,
      cumulative: 410,
    });
    expect(s.byMonth[11]).toEqual({
      month: "2027-03",
      labour: 0,
      other: 0,
      parts: 20,
      total: 20,
      cumulative: 430,
    });
    expect(s.byMonth[5]?.cumulative).toBe(410);
    expect(s.total.spent).toBe(430);
    expect(s.byMonth.reduce((n, m) => n + m.total, 0)).toBe(430);
    expect(s.from).toBe(Date.UTC(2026, 3, 1));
  });

  it("lines of unknown value are counted as gaps and add nothing", () => {
    const at = Date.UTC(2026, 3, 2);
    const line = (price: number | null) => ({
      line_id: "L",
      purchase_order_id: "O",
      site_id: S,
      part_id: "p",
      open: 4,
      amount: price,
      gl_code_id: "g6200",
    });
    const s = status({
      budgets: [budget("B1", null, 100)],
      spend: [
        spend("labour", null, at, "g6100"),
        spend("labour", null, at, "g6100"),
        spend("parts", null, at, "g6200"),
        spend("other", 10, at, null),
      ],
      committed: [line(null), line(null), line(null), line(20)],
    });
    expect(s.gaps).toEqual({
      no_rate: 2,
      no_unit_cost: 1,
      committed_no_price: 3,
      used_not_received: 0,
    });
    expect(s.total.spent).toBe(10);
    expect(s.total.committed).toBe(20);
    // A line of unknown value still shows its code
    expect(s.byGl.map((l) => l.gl_code_id)).toEqual(["g6100", "g6200", null]);
  });

  it("two rows of one key (a duplicate that slipped in) read as the one with the lowest id, in any order", () => {
    const rows = [budget("B2", null, 900), budget("B1", null, 1000)];
    expect(status({ budgets: rows }).total.budget).toBe(1000);
    expect(status({ budgets: [...rows].reverse() }).total.budget).toBe(1000);
  });
});

describe("budgetWarnings (contracts §122.6, §122.12)", () => {
  const base = () =>
    status({
      budgets: [budget("B1", null, 1000), budget("B2", "g6200", 100)],
      spend: [spend("parts", 30, Date.UTC(2026, 3, 2), "g6200")],
    });

  it("none while the need fits what is left", () => {
    expect(budgetWarnings(base(), new Map([["g6200", 70]]))).toEqual([]);
    expect(budgetWarnings(base(), new Map())).toEqual([]);
    expect(budgetWarnings(base(), new Map([["g6200", 0]]))).toEqual([]);
  });

  it("a code is warned when its own need is above what is left of its row", () => {
    expect(budgetWarnings(base(), new Map([["g6200", 70.01]]))).toEqual([
      { gl_code_id: "g6200", remaining: 70, over: 0.01 },
    ]);
  });

  it("the total is warned when Σ need is above what is left of it, every key counting", () => {
    const need = new Map<string | null, number>([
      ["g6200", 60],
      ["g6100", 500],
      [null, 410],
    ]);
    // left 970; need 970 fits exactly
    expect(budgetWarnings(base(), need)).toEqual([]);
    need.set(null, 410.5);
    expect(budgetWarnings(base(), need)).toEqual([{ gl_code_id: null, remaining: 970, over: 0.5 }]);
    need.set("g6200", 80);
    expect(budgetWarnings(base(), need)).toEqual([
      { gl_code_id: null, remaining: 970, over: 20.5 },
      { gl_code_id: "g6200", remaining: 70, over: 10 },
    ]);
  });

  it("a key without a row is not warned on its own, only through the total; without a budget nothing is", () => {
    const status0 = status({ budgets: [budget("B2", "g6200", 100)] });
    expect(budgetWarnings(status0, new Map([["g6100", 5000]]))).toEqual([
      { gl_code_id: null, remaining: 100, over: 4900 },
    ]);
    expect(budgetWarnings(status({}), new Map([["g6100", 5000]]))).toEqual([]);
  });

  it("only the current year warns", () => {
    const past = status({ now: Date.UTC(2027, 5, 1), budgets: [budget("B1", null, 10)] });
    expect(budgetWarnings(past, new Map([[null, 100]]))).toEqual([]);
  });

  it("an amount already over still warns with the whole of the need above what is left", () => {
    const s = status({
      budgets: [budget("B1", null, 100)],
      spend: [spend("other", 130, Date.UTC(2026, 3, 2), null)],
    });
    expect(budgetWarnings(s, new Map([[null, 5]]))).toEqual([
      { gl_code_id: null, remaining: -30, over: 35 },
    ]);
    // but nothing to buy is not a warning
    expect(budgetWarnings(s, new Map())).toEqual([]);
  });
});

// ----- the worked example of 122.5 -----

describe("the example of contracts §122.5", () => {
  // Site A, calendar year 2026, UTC. «Mechanical» work orders → 6100, the part category «Bearings»
  // → 6200; budgets: total 10 000.00 and 6200 2 000.00.
  const lookup = lookupOf({
    categories: { cMech: "g6100", cBear: "g6200" },
    workOrders: { wo7: "cMech", woCrane: "cMech" },
    parts: { bearing: "cBear" },
    lines: { line1: null },
  });
  const budgets = [budget("B1", null, 10_000), budget("B2", "g6200", 2_000)];
  const bearing = (id: string, reason: string, delta: number, at: number, extra = {}) =>
    move(id, reason, delta, { part_id: "bearing", at, ...extra });
  const mar10 = Date.UTC(2026, 2, 10, 9);
  const apr2 = Date.UTC(2026, 3, 2, 9);
  const order = (status: string) => ({ id: "PO-12", status, live: true });
  const line = {
    id: "line1",
    site_id: S,
    purchase_order_id: "PO-12",
    part_id: "bearing",
    qty: 10,
    unit_price: 5,
    gl_code_id: null,
    live: true,
  };

  /** The status of the year as of `now`, from the movements, labour and costs so far. */
  function at(
    now: number,
    rows: {
      status: string;
      movements?: SpendMovementRow[];
      labour?: SpendLabourRow[];
      costs?: SpendCostRow[];
    },
  ) {
    const movements = rows.movements ?? [];
    const input = { labour: rows.labour ?? [], costs: rows.costs ?? [], movements, lookup };
    return budgetStatus({
      siteId: S,
      year: 2026,
      timeZone: "UTC",
      startMonth: 1,
      now,
      budgets,
      spend: spendLines(input),
      committed: committedLines({ orders: [order(rows.status)], lines: [line], movements, lookup }),
      codeOf,
    });
  }
  const g = (s: ReturnType<typeof at>, key: string | null) =>
    s.byGl.find((l) => l.gl_code_id === key);

  it("approved on 3 March: 6200 committed 50.00, nothing spent", () => {
    const s = at(Date.UTC(2026, 2, 3, 12), { status: "approved" });
    expect(g(s, "g6200")).toMatchObject({ spent: 0, committed: 50, remaining: 1950 });
    expect(s.total).toMatchObject({ spent: 0, committed: 50, remaining: 9950 });
  });

  it("6 received on 10 March: spent 30.00, committed 20.00", () => {
    const received = bearing("M1", "receipt", 6, mar10, { po_line_id: "line1" });
    const s = at(Date.UTC(2026, 2, 11), { status: "partly_received", movements: [received] });
    expect(g(s, "g6200")).toMatchObject({ spent: 30, committed: 20, remaining: 1950 });
  });

  it("4 more on 2 April: +20.00, committed 0; the use of 3 and the return of 1 change nothing", () => {
    const receipts = [
      bearing("M1", "receipt", 6, mar10, { po_line_id: "line1" }),
      bearing("M2", "receipt", 4, apr2, { po_line_id: "line1" }),
    ];
    const use = [
      bearing("M3", "consumption", -3, apr2, { work_order_id: "wo7" }),
      bearing("M4", "return", 1, apr2, { work_order_id: "wo7" }),
    ];
    const withoutUse = at(Date.UTC(2026, 3, 3), { status: "received", movements: receipts });
    const withUse = at(Date.UTC(2026, 3, 3), {
      status: "received",
      movements: [...receipts, ...use],
    });
    expect(g(withoutUse, "g6200")).toMatchObject({ spent: 50, committed: 0, remaining: 1950 });
    expect(withUse).toEqual(withoutUse);
  });

  it("labour 2 h at 40.00 is 6100 80.00; a crane 300.00 with the override 6300 is 6300 300.00; the year reads 430.00", () => {
    const movements = [
      bearing("M1", "receipt", 6, mar10, { po_line_id: "line1" }),
      bearing("M2", "receipt", 4, apr2, { po_line_id: "line1" }),
      bearing("M3", "consumption", -3, apr2, { work_order_id: "wo7" }),
      bearing("M4", "return", 1, apr2, { work_order_id: "wo7" }),
    ];
    const s = at(Date.UTC(2026, 3, 4), {
      status: "received",
      movements,
      labour: [labour("LE1", { work_order_id: "wo7", minutes: 120, rate_at: 40, worked_on: apr2 })],
      costs: [
        cost("AC1", { work_order_id: "woCrane", amount: 300, gl_code_id: "g6300", at: apr2 }),
      ],
    });
    expect(g(s, "g6100")).toMatchObject({ spent: 80, budget: null });
    expect(g(s, "g6300")).toMatchObject({ spent: 300 });
    // 6200 50.00 of 2 000.00 and the site 430.00 of 10 000.00.
    expect(g(s, "g6200")).toMatchObject({ budget: 2000, spent: 50, remaining: 1950 });
    expect(s.total).toMatchObject({ budget: 10_000, spent: 430, committed: 0, remaining: 9570 });
    expect(s.byGl.reduce((n, l) => n + l.spent, 0)).toBe(430);
    // Counting the use too would read 6200 60.00 (3 − 1 = 2 more bearings at 5.00).
    expect(g(s, "g6200")?.spent).not.toBe(60);
    // WO-7's own card still shows its parts: 3 used, 1 returned = 2 × 5.00 = 10.00 (§40) — a
    // different question, answered elsewhere.
  });
});

// ----- parts used that were never received here (review M3) -----
//
// Parts count as spend when they are RECEIVED. A plant that never records receipts therefore reads
// zero parts spend while it keeps using parts, and nothing said how much was missing. The gap: per
// part and site, the value used in the year (consumption minus returns, at the unit cost each row was
// written with) minus the value received in the year (the spend lines of parts — an opening stock is
// none), floored at 0 per part, summed.

describe("parts used that were never received here (contracts §122.6, review M3)", () => {
  const YR = Date.UTC(2026, 3, 10, 9);
  const use = (id: string, part: string, delta: number, extra: Partial<SpendMovementRow> = {}) =>
    move(id, delta < 0 ? "consumption" : "return", delta, {
      part_id: part,
      at: YR,
      unit_cost_at: 5,
      ...extra,
    });
  const received = (part: string, amount: number | null, at = YR, site = S): SpendLine =>
    spend("parts", amount, at, "g6200", { part_id: part, site_id: site });
  /** The gap `budgetStatus` reports for a plant with these movements and receipts. */
  const gapOf = (movements: SpendMovementRow[], receipts: SpendLine[]) =>
    status({ used: usedLines(movements), spend: receipts }).gaps.used_not_received;

  it("usedLines: a live consumption is value used, a return gives it back; the other reasons are not a use", () => {
    const out = usedLines([
      use("U1", "pA", -10),
      use("U2", "pA", 4),
      use("U3", "pB", -3, { unit_cost_at: null }),
      move("R", "receipt", 5, { part_id: "pA", at: YR }),
      move("A", "adjustment", -5, { part_id: "pA", at: YR }),
      move("T", "transfer", -5, { part_id: "pA", at: YR }),
      move("C", "count", -5, { part_id: "pA", at: YR }),
      use("U4", "pA", -2, { live: false }),
    ]);
    expect(out.map((l: UsedLine) => [l.id, l.part_id, l.site_id, l.at, l.amount])).toEqual([
      ["U1", "pA", S, YR, 50],
      ["U2", "pA", S, YR, -20],
      ["U3", "pB", S, YR, null],
    ]);
  });

  it("a plant that only consumes: everything it used is missing from the budget", () => {
    const s = status({
      used: usedLines([use("U1", "pA", -10), use("U2", "pB", -4, { unit_cost_at: 2.5 })]),
      budgets: [budget("B1", null, 1000)],
    });
    expect(s.gaps.used_not_received).toBe(60); // 10 × 5.00 + 4 × 2.50
    expect(s.total.spent).toBe(0);
    expect(s.total.remaining).toBe(1000);
  });

  it("a plant that receives everything it uses: no gap, and more received than used is not a negative gap", () => {
    expect(gapOf([use("U1", "pA", -10)], [received("pA", 50)])).toBe(0);
    expect(gapOf([use("U1", "pA", -10)], [received("pA", 200)])).toBe(0);
    expect(gapOf([], [received("pA", 200)])).toBe(0);
    expect(gapOf([], [])).toBe(0);
  });

  it("mixed: per part, used minus received floored at 0 — a part received in surplus never offsets another", () => {
    const movements = [
      use("U1", "pA", -10), // 50 used, 20 received → 30 missing
      use("U2", "pB", -2), //  10 used, 40 received → 0 (surplus)
      use("U3", "pC", -5), //  25 used, 15 given back, none received → 10
      use("U4", "pC", 3),
      use("U5", "pD", -1, { unit_cost_at: null }), // value unknown: not guessed
    ];
    const receipts = [received("pA", 20), received("pB", 40), received("pX", 999)];
    expect(gapOf(movements, receipts)).toBe(30 + 0 + 10);
    // the receipt of pA as two lines: the same
    expect(gapOf(movements, [received("pA", 12.5), received("pA", 7.5), received("pB", 40)])).toBe(
      40,
    );
  });

  it("a part returned more than used in the year is not a negative use", () => {
    expect(gapOf([use("U1", "pA", -2), use("U2", "pA", 5)], [])).toBe(0);
  });

  it("only this site, this year, live rows and known values", () => {
    const outside = [
      use("U1", "pA", -10, { site_id: "siteB" }),
      use("U2", "pA", -10, { at: Date.UTC(2025, 11, 31, 23) }),
      use("U3", "pA", -10, { at: Date.UTC(2027, 0, 1) }),
      use("U4", "pA", -10, { live: false }),
    ];
    expect(gapOf(outside, [])).toBe(0);
    // a receipt of another site or year does not cover this use
    expect(
      gapOf(
        [use("U5", "pA", -10)],
        [received("pA", 50, YR, "siteB"), received("pA", 50, Date.UTC(2025, 5, 1))],
      ),
    ).toBe(50);
    // the first instant of the year is in, the first instant of the next is out
    expect(gapOf([use("U6", "pA", -2, { at: Date.UTC(2026, 0, 1) })], [])).toBe(10);
    expect(gapOf([use("U7", "pA", -2, { at: Date.UTC(2027, 0, 1) })], [])).toBe(0);
  });

  it("a receipt of unknown value covers nothing (its value is not known)", () => {
    expect(gapOf([use("U1", "pA", -10)], [received("pA", null)])).toBe(50);
  });

  it("the stock a plant imported is not a receipt: its use is a gap", () => {
    const states: StateLike[] = [
      {
        cls: "row",
        entity_id: "OPEN",
        fields: {
          site_id: S,
          part_id: "pA",
          reason: "receipt",
          delta: 400,
          unit_cost_at: 25,
          at: YR - 1000,
          note: OPENING_STOCK_NOTE,
        },
        retracted_by: null,
      },
      {
        cls: "row",
        entity_id: "USE",
        fields: {
          site_id: S,
          part_id: "pA",
          reason: "consumption",
          delta: -4,
          unit_cost_at: 25,
          at: YR,
        },
        retracted_by: null,
      },
    ];
    const source: StateSource = {
      all: (entity) => (entity === "inventory_movement" ? states : []),
      get: () => undefined,
    };
    const input = spendInputFrom(source);
    expect(
      status({ used: usedLines(input.movements), spend: spendLines(input) }).gaps.used_not_received,
    ).toBe(100);
  });

  it("without the rows it reads, the gap is 0 (a caller that has none)", () => {
    expect(status({}).gaps.used_not_received).toBe(0);
  });
});
