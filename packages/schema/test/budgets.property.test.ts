// GL codes and budgets, the invariants for any history (contracts §122, fast-check). Quantities are
// integers and prices whole cents, so money is exact and compared in cents:
//   (1) Σ byGl spent = total spent = Σ byMonth, and the cumulative ends on the total;
//   (2) the order of the input rows changes nothing;
//   (3) NO DOUBLE COUNT — any consumption, return, adjustment, transfer or count movements (live,
//       retracted, retract rows; on work orders or not; even naming a line) change neither spend nor
//       committed;
//   (4) a priced line of a receivable order with receipts at its price (two, three or four decimals,
//       §67.1): each receipt is valued on its own, `lineCost(delta, price)` to the cent, and committed
//       is `max(0, lineCost(qty, price) − received value)`, so spent + committed = max(line value,
//       received value). The two differ only by the rounding of n + 1 separate figures: at most
//       ⌊(n + 1) / 2⌋ cents with n live receipts; a retract moves the value back;
//   (5) glCodeOf against a table oracle;
//   (6) every instant lies in exactly one fiscal year, and the twelve months tile it;
//   (7) parts used and never received (review M3): the gap equals a brute-force per part and site,
//       never negative, never above the value used, unchanged by the order of the rows, and a receipt
//       can only lower it.

import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type BudgetRow,
  budgetStatus,
  type CommittedLine,
  committedLines,
  fiscalMonths,
  fiscalYearOf,
  fiscalYearRange,
  type GlLookup,
  type GlSource,
  glCodeOf,
  type SpendCostRow,
  type SpendLabourRow,
  type SpendLine,
  type SpendMovementRow,
  spendLines,
  usedLines,
} from "../src/budgets.ts";
import { lineCost } from "../src/money.ts";
import { PO_STATUSES } from "../src/tables/purchasing.ts";

const SITE = "siteA";
const OTHER_SITE = "siteB";
const ZONES = [
  "UTC",
  "America/Los_Angeles",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Asia/Kolkata",
  "Pacific/Chatham",
  "America/St_Johns",
  "America/Havana",
  "Europe/London",
] as const;
const YEAR = 2026;
const REASONS = ["receipt", "consumption", "return", "adjustment", "transfer", "count"] as const;
const NOT_SPEND_REASONS = ["consumption", "return", "adjustment", "transfer", "count"] as const;
const GL = ["g0", "g1", "g2", "g3"] as const;
const CATEGORIES = ["c0", "c1", "c2", "c3"] as const;
const WORK_ORDERS = ["w0", "w1", "w2", "w3", "w4"] as const;
const PARTS = ["p0", "p1", "p2", "p3"] as const;
const LINES = ["l0", "l1", "l2", "l3"] as const;
const ORDERS = ["o0", "o1", "o2"] as const;

const cents = (n: number) => Math.round(n * 100);

// ----- generators -----

const arbGl = fc.option(fc.constantFrom(...GL), { nil: null });

/** A lookup over random maps; some ids are left out (unknown), some map to nothing. */
const arbLookup: fc.Arbitrary<GlLookup> = fc
  .record({
    categories: fc.array(arbGl, { minLength: CATEGORIES.length, maxLength: CATEGORIES.length }),
    workOrders: fc.array(fc.option(fc.constantFrom(...CATEGORIES, "cGone"), { nil: null }), {
      minLength: WORK_ORDERS.length,
      maxLength: WORK_ORDERS.length,
    }),
    parts: fc.array(fc.option(fc.constantFrom(...CATEGORIES, "cGone"), { nil: null }), {
      minLength: PARTS.length,
      maxLength: PARTS.length,
    }),
    lines: fc.array(arbGl, { minLength: LINES.length, maxLength: LINES.length }),
  })
  .map((m) => ({
    categoryGl: (id: string) => m.categories[CATEGORIES.indexOf(id as never)] ?? null,
    workOrderCategory: (id: string) => m.workOrders[WORK_ORDERS.indexOf(id as never)] ?? null,
    partCategory: (id: string) => m.parts[PARTS.indexOf(id as never)] ?? null,
    poLineGl: (id: string) => m.lines[LINES.indexOf(id as never)] ?? null,
  }));

/** Instants from the year before to the year after the fiscal year, in any zone. */
const arbAt = fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2028, 0, 1) });

const arbSite = fc.constantFrom(SITE, SITE, SITE, OTHER_SITE);
const arbPriceCents = fc.option(fc.integer({ min: 0, max: 20_000 }), { nil: null });

const arbLabour = (idPrefix: string): fc.Arbitrary<SpendLabourRow[]> =>
  fc
    .array(
      fc.record({
        site_id: arbSite,
        work_order_id: fc.constantFrom(...WORK_ORDERS, "wGone"),
        minutes: fc.integer({ min: 1, max: 600 }),
        rate_at: arbPriceCents.map((c) => (c === null ? null : c / 100)),
        worked_on: arbAt,
        live: fc.boolean(),
      }),
      { maxLength: 12 },
    )
    .map((rows) => rows.map((r, i) => ({ id: `${idPrefix}L${i}`, ...r })));

const arbCosts = (idPrefix: string): fc.Arbitrary<SpendCostRow[]> =>
  fc
    .array(
      fc.record({
        site_id: arbSite,
        work_order_id: fc.constantFrom(...WORK_ORDERS, "wGone"),
        amount: fc.integer({ min: 0, max: 100_000 }).map((c) => c / 100),
        at: arbAt,
        gl_code_id: arbGl,
        live: fc.boolean(),
      }),
      { maxLength: 12 },
    )
    .map((rows) => rows.map((r, i) => ({ id: `${idPrefix}C${i}`, ...r })));

const arbMovement = (
  reasons: readonly (typeof REASONS)[number][],
): fc.Arbitrary<Omit<SpendMovementRow, "id">> =>
  fc
    .record({
      site_id: arbSite,
      part_id: fc.constantFrom(...PARTS, "pGone"),
      reason: fc.constantFrom(...reasons),
      qty: fc.integer({ min: 1, max: 30 }),
      unit_cost_at: arbPriceCents.map((c) => (c === null ? null : c / 100)),
      at: arbAt,
      work_order_id: fc.option(fc.constantFrom(...WORK_ORDERS, "wGone"), { nil: null }),
      po_line_id: fc.option(fc.constantFrom(...LINES, "lGone"), { nil: null }),
      live: fc.boolean(),
    })
    .map(({ qty, reason, ...rest }) => ({
      ...rest,
      reason,
      delta: reason === "consumption" ? -qty : qty,
    }));

const arbMovements = (
  idPrefix: string,
  reasons: readonly (typeof REASONS)[number][] = REASONS,
): fc.Arbitrary<SpendMovementRow[]> =>
  fc
    .array(arbMovement(reasons), { maxLength: 14 })
    .map((rows) => rows.map((r, i) => ({ id: `${idPrefix}M${i}`, ...r })));

const arbOrders = fc
  .array(fc.record({ status: fc.constantFrom(...PO_STATUSES), live: fc.boolean() }), {
    minLength: ORDERS.length,
    maxLength: ORDERS.length,
  })
  .map((rows) => rows.map((r, i) => ({ id: ORDERS[i] ?? "oX", ...r })));

const arbPoLines = fc
  .array(
    fc.record({
      site_id: arbSite,
      purchase_order_id: fc.constantFrom(...ORDERS, "oGone"),
      part_id: fc.constantFrom(...PARTS),
      qty: fc.integer({ min: 1, max: 40 }),
      unit_price: arbPriceCents.map((c) => (c === null ? null : c / 100)),
      gl_code_id: arbGl,
      live: fc.boolean(),
    }),
    { maxLength: 8 },
  )
  .map((rows) => rows.map((r, i) => ({ id: LINES[i] ?? `lX${i}`, ...r })));

const arbBudgets = fc
  .array(
    fc.record({
      site_id: arbSite,
      year: fc.constantFrom(YEAR, YEAR, YEAR - 1),
      gl_code_id: arbGl,
      amount: fc.integer({ min: 0, max: 5_000_000 }).map((c) => c / 100),
    }),
    { maxLength: 7 },
  )
  .map((rows): BudgetRow[] => rows.map((r, i) => ({ id: `B${String(i).padStart(2, "0")}`, ...r })));

const arbWorld = fc.record({
  lookup: arbLookup,
  labour: arbLabour(""),
  costs: arbCosts(""),
  movements: arbMovements(""),
  orders: arbOrders,
  lines: arbPoLines,
  budgets: arbBudgets,
  zone: fc.constantFrom(...ZONES),
  startMonth: fc.integer({ min: 1, max: 12 }),
  now: arbAt,
});

/** Everything the status needs from a world, computed the way the screen and the export do. */
interface WorldInput {
  lookup: GlLookup;
  labour: SpendLabourRow[];
  costs: SpendCostRow[];
  movements: SpendMovementRow[];
  orders: Array<{ id: string; status: string; live: boolean }>;
  lines: Array<{
    id: string;
    site_id: string;
    purchase_order_id: string;
    part_id: string;
    qty: number;
    unit_price: number | null;
    gl_code_id: string | null;
    live: boolean;
  }>;
  budgets: BudgetRow[];
  zone: string;
  startMonth: number;
  now: number;
}

function linesOf(w: WorldInput): { spend: SpendLine[]; committed: CommittedLine[] } {
  return {
    spend: spendLines({
      labour: w.labour,
      costs: w.costs,
      movements: w.movements,
      lookup: w.lookup,
    }),
    committed: committedLines({
      orders: w.orders,
      lines: w.lines,
      movements: w.movements,
      lookup: w.lookup,
    }),
  };
}

function makeStatus(w: WorldInput) {
  const { spend, committed } = linesOf(w);
  return budgetStatus({
    siteId: SITE,
    year: YEAR,
    timeZone: w.zone,
    startMonth: w.startMonth,
    now: w.now,
    budgets: w.budgets,
    spend,
    committed,
    codeOf: (id) => id,
  });
}

/** Deterministic shuffle (mulberry32), so a failing case replays. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

// Intl is slow the first time a zone is asked for: a property over nine zones may take seconds on a
// loaded machine (the full suite runs sixty files at once), more than the default limit.
vi.setConfig({ testTimeout: 60_000 });

const RUNS = { numRuns: 300 };

describe("budget properties (contracts §122)", () => {
  it("(1) Σ byGl spent = total spent = Σ byMonth, and the cumulative ends on the total", () => {
    fc.assert(
      fc.property(arbWorld, (w: WorldInput) => {
        const s = makeStatus(w);
        const total = cents(s.total.spent);
        expect(s.byGl.reduce((n, l) => n + cents(l.spent), 0)).toBe(total);
        expect(s.byMonth.reduce((n, m) => n + cents(m.total), 0)).toBe(total);
        expect(cents(s.byMonth[11]?.cumulative ?? 0)).toBe(total);
        for (const m of s.byMonth) {
          expect(cents(m.total)).toBe(cents(m.labour) + cents(m.other) + cents(m.parts));
        }
        // and it is what the spend lines of the site in the year add up to, counted apart
        const { spend } = linesOf(w);
        const oracle = spend
          .filter((l) => l.site_id === SITE && l.at >= s.from && l.at < s.to && l.amount !== null)
          .reduce((n, l) => n + cents(l.amount ?? 0), 0);
        expect(total).toBe(oracle);
        // committed: the same agreement, for the current year only
        if (s.current) {
          expect(s.byGl.reduce((n, l) => n + cents(l.committed ?? 0), 0)).toBe(
            cents(s.total.committed ?? 0),
          );
        } else {
          expect(s.total.committed).toBeNull();
          expect(s.byGl.every((l) => l.committed === null)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it("(2) the order of the input rows changes nothing", () => {
    fc.assert(
      fc.property(arbWorld, fc.integer(), (w: WorldInput, seed) => {
        const mixed: WorldInput = {
          ...w,
          labour: shuffled(w.labour, seed),
          costs: shuffled(w.costs, seed + 1),
          movements: shuffled(w.movements, seed + 2),
          orders: shuffled(w.orders, seed + 3),
          lines: shuffled(w.lines, seed + 4),
          budgets: shuffled(w.budgets, seed + 5),
        };
        expect(makeStatus(mixed)).toEqual(makeStatus(w));
        const byId = (a: { id?: string; line_id?: string }, b: { id?: string; line_id?: string }) =>
          String(a.id ?? a.line_id).localeCompare(String(b.id ?? b.line_id));
        expect(linesOf(mixed).spend.sort(byId)).toEqual(linesOf(w).spend.sort(byId));
        expect(linesOf(mixed).committed.sort(byId)).toEqual(linesOf(w).committed.sort(byId));
      }),
      RUNS,
    );
  });

  it("(3) no double count: consumption, return, adjustment, transfer and count change neither spend nor committed", () => {
    fc.assert(
      fc.property(
        arbWorld,
        arbMovements("X", NOT_SPEND_REASONS),
        (w: WorldInput, extra: SpendMovementRow[]) => {
          const before = linesOf(w);
          const withUse: WorldInput = { ...w, movements: [...w.movements, ...extra] };
          const after = linesOf(withUse);
          expect(after.spend).toEqual(before.spend);
          expect(after.committed).toEqual(before.committed);
          expect(makeStatus(withUse)).toEqual(makeStatus(w));
        },
      ),
      RUNS,
    );
  });

  it("(3b) the rule is the receipt: a receipt is exactly what moves spend", () => {
    fc.assert(
      fc.property(
        arbWorld,
        arbMovements("R", ["receipt"]),
        (w: WorldInput, receipts: SpendMovementRow[]) => {
          const before = linesOf(w).spend.map((l) => l.id);
          const after = linesOf({ ...w, movements: [...w.movements, ...receipts] }).spend.map(
            (l) => l.id,
          );
          const added = new Set(receipts.filter((r) => r.live).map((r) => r.id));
          expect(after.filter((id) => !before.includes(id)).sort()).toEqual([...added].sort());
        },
      ),
      RUNS,
    );
  });

  it("(4) a priced line of a receivable order: committed = max(0, lineCost(qty, price) − Σ lineCost(receipt)), so spent + committed = max(line, received), within the rounding of n + 1 figures; prices of two, three and four decimals; a retract moves the value back", () => {
    const arbCase = fc.record({
      qty: fc.integer({ min: 1, max: 60 }),
      // a unit price of up to four decimals (contracts §67.1): 0.0001 steps up to 200
      priceUnits: fc.integer({ min: 0, max: 2_000_000 }),
      decimals: fc.constantFrom(2, 3, 4),
      status: fc.constantFrom("approved", "sent", "partly_received"),
      receipts: fc.array(
        fc.record({
          delta: fc.integer({ min: 1, max: 25 }),
          retracted: fc.boolean(),
          day: fc.integer({ min: 0, max: 364 }),
        }),
        { maxLength: 8 },
      ),
      zone: fc.constantFrom(...ZONES),
    });
    fc.assert(
      fc.property(arbCase, (c) => {
        // 4 decimals as drawn, or cut to 3 or 2 (a price typed with fewer places)
        const places = 10 ** (4 - c.decimals);
        const price = (Math.floor(c.priceUnits / places) * places) / 10_000;
        const lookup: GlLookup = {
          categoryGl: () => null,
          workOrderCategory: () => null,
          partCategory: () => null,
          poLineGl: () => null,
        };
        const range = fiscalYearRange(YEAR, c.zone, 1);
        const now = range.from + 100 * 86_400_000;
        const movements: SpendMovementRow[] = c.receipts.flatMap((r, i): SpendMovementRow[] => {
          const at = range.from + (r.day + 1) * 86_400_000 - 3_600_000;
          const base = {
            site_id: SITE,
            part_id: "p0",
            reason: "receipt",
            unit_cost_at: price,
            at,
            work_order_id: null,
            po_line_id: "l0",
          };
          // A retract takes the receipt and its correcting row out of every sum.
          return r.retracted
            ? [
                { id: `R${i}`, delta: r.delta, live: false, ...base },
                { id: `R${i}x`, delta: -r.delta, live: false, ...base },
              ]
            : [{ id: `R${i}`, delta: r.delta, live: true, ...base }];
        });
        const live = c.receipts.filter((r) => !r.retracted).reduce((n, r) => n + r.delta, 0);
        // each receipt is worth its own quantity × the price, to the cent (§67.2)
        const receivedCents = c.receipts
          .filter((r) => !r.retracted)
          .reduce((n, r) => n + cents(lineCost(r.delta, price)), 0);
        const orderedCents = cents(lineCost(c.qty, price));
        const spend = spendLines({ labour: [], costs: [], movements, lookup });
        const committed = committedLines({
          orders: [{ id: "o0", status: c.status, live: true }],
          lines: [
            {
              id: "l0",
              site_id: SITE,
              purchase_order_id: "o0",
              part_id: "p0",
              qty: c.qty,
              unit_price: price,
              gl_code_id: null,
              live: true,
            },
          ],
          movements,
          lookup,
        });
        const s = budgetStatus({
          siteId: SITE,
          year: YEAR,
          timeZone: c.zone,
          startMonth: 1,
          now,
          budgets: [],
          spend,
          committed,
          codeOf: (id) => id,
        });
        expect(s.current).toBe(true);
        const spent = cents(s.total.spent);
        const still = cents(s.total.committed ?? 0);
        const n = c.receipts.filter((r) => !r.retracted).length;
        // Each receipt and the line itself are rounded to the cent on their own, and a rounding is
        // off by at most half a cent. The line value is q·p + e₀ and the n receipts s·p + Σeᵢ with
        // |e| ≤ ½ cent, so the two differ by at most (n + 1) / 2 cents — an integer, hence ⌊(n + 1) / 2⌋
        // (⌈n / 2⌉). A .5 tie may round either way in binary floating point, so the bound is not
        // strict: 4 receipts of a line can add up to one cent more (or less) than the line.
        const rounding = (terms: number) => Math.floor(terms / 2);
        expect(spent).toBe(receivedCents);
        // committed of the line is what its value has left after the receipts, never below zero …
        expect(still).toBe(Math.max(0, orderedCents - receivedCents));
        // … so spent + committed is the larger of the line's value and the value received
        expect(spent + still).toBe(Math.max(orderedCents, receivedCents));
        // the received value can overshoot the line (4 receipts: 11132.40 against 11132.39), by rounding only
        if (live <= c.qty) {
          expect(receivedCents - orderedCents).toBeLessThanOrEqual(rounding(n + 1));
          // what is still to come is the open quantity's value, give or take the same rounding
          expect(Math.abs(still - cents(lineCost(c.qty - live, price)))).toBeLessThanOrEqual(
            rounding(n + 2),
          );
        }
        // received in full: a crumb of a cent or two may stay committed, no more
        if (live === c.qty) expect(still).toBeLessThanOrEqual(rounding(n + 1));
        // received beyond the order: nothing but a rounding crumb is committed
        if (live > c.qty) expect(still).toBeLessThanOrEqual(rounding(n + 1));
        expect(still).toBeGreaterThanOrEqual(0);
        // a retract moves the value back: without the live receipts' retracted twins nothing changes,
        // and dropping one live receipt takes exactly its value out of spent and gives the line back
        // what that leaves of its value
        const firstLive = movements.find((m) => m.live);
        if (firstLive && live <= c.qty) {
          const dropped = movements.map((m) => (m.id === firstLive.id ? { ...m, live: false } : m));
          const s2 = budgetStatus({
            siteId: SITE,
            year: YEAR,
            timeZone: c.zone,
            startMonth: 1,
            now,
            budgets: [],
            spend: spendLines({ labour: [], costs: [], movements: dropped, lookup }),
            committed: committedLines({
              orders: [{ id: "o0", status: c.status, live: true }],
              lines: [
                {
                  id: "l0",
                  site_id: SITE,
                  purchase_order_id: "o0",
                  part_id: "p0",
                  qty: c.qty,
                  unit_price: price,
                  gl_code_id: null,
                  live: true,
                },
              ],
              movements: dropped,
              lookup,
            }),
            codeOf: (id) => id,
          });
          const gone = cents(lineCost(firstLive.delta, price));
          expect(cents(s2.total.spent)).toBe(receivedCents - gone);
          expect(cents(s2.total.committed ?? 0)).toBe(
            Math.max(0, orderedCents - (receivedCents - gone)),
          );
          expect(cents(s2.total.spent) + cents(s2.total.committed ?? 0)).toBe(
            Math.max(orderedCents, receivedCents - gone),
          );
        }
      }),
      RUNS,
    );
  });

  it("(5) glCodeOf against a table oracle", () => {
    const arbSource: fc.Arbitrary<GlSource> = fc.oneof(
      fc.record({
        kind: fc.constant("labour" as const),
        work_order_id: fc.constantFrom(...WORK_ORDERS, "wGone"),
      }),
      fc.record({
        kind: fc.constant("other" as const),
        work_order_id: fc.constantFrom(...WORK_ORDERS, "wGone"),
        gl_code_id: arbGl,
      }),
      fc.record({
        kind: fc.constant("movement" as const),
        reason: fc.constantFrom(...REASONS),
        part_id: fc.constantFrom(...PARTS, "pGone"),
        work_order_id: fc.option(fc.constantFrom(...WORK_ORDERS, "wGone"), { nil: null }),
        po_line_id: fc.option(fc.constantFrom(...LINES, "lGone"), { nil: null }),
      }),
    );
    fc.assert(
      fc.property(arbLookup, arbSource, (l: GlLookup, source: GlSource) => {
        const ofWo = (id: string | null) => {
          const cat = id === null ? null : l.workOrderCategory(id);
          return cat === null ? null : l.categoryGl(cat);
        };
        const ofPart = (id: string) => {
          const cat = l.partCategory(id);
          return cat === null ? null : l.categoryGl(cat);
        };
        // the table of 122.2, one row per case, the candidates in the order they are tried
        let candidates: Array<string | null>;
        if (source.kind === "labour") candidates = [ofWo(source.work_order_id)];
        else if (source.kind === "other")
          candidates = [source.gl_code_id, ofWo(source.work_order_id)];
        else if (source.reason === "receipt")
          candidates = [
            source.po_line_id === null ? null : l.poLineGl(source.po_line_id),
            ofPart(source.part_id),
          ];
        else if (source.reason === "consumption" || source.reason === "return")
          candidates = [ofWo(source.work_order_id), ofPart(source.part_id)];
        else candidates = [ofPart(source.part_id)];
        const expected = candidates.find((c) => c !== null) ?? null;
        expect(glCodeOf(source, l)).toBe(expected);
      }),
      { numRuns: 1000 },
    );
  });

  it("(6) every instant lies in exactly one fiscal year, and the twelve months tile it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(1990, 0, 1), max: Date.UTC(2060, 0, 1) }),
        fc.constantFrom(...ZONES),
        fc.integer({ min: 1, max: 12 }),
        (ms, zone, start) => {
          const year = fiscalYearOf(ms, zone, start);
          const inRange = (y: number) => {
            const r = fiscalYearRange(y, zone, start);
            return ms >= r.from && ms < r.to;
          };
          expect(inRange(year), "its own year").toBe(true);
          expect(inRange(year - 1), "the year before").toBe(false);
          expect(inRange(year + 1), "the year after").toBe(false);
          // consecutive years meet without a gap or an overlap
          expect(fiscalYearRange(year, zone, start).to).toBe(
            fiscalYearRange(year + 1, zone, start).from,
          );
          // the months tile the year, and the instant is in exactly one of them
          const range = fiscalYearRange(year, zone, start);
          const months = fiscalMonths(year, zone, start);
          expect(months).toHaveLength(12);
          expect(months[0]?.from).toBe(range.from);
          expect(months[11]?.to).toBe(range.to);
          for (let i = 0; i < 12; i++) {
            const m = months[i];
            expect(m && m.from < m.to).toBe(true);
            if (i > 0) expect(m?.from).toBe(months[i - 1]?.to);
          }
          expect(months.filter((m) => ms >= m.from && ms < m.to)).toHaveLength(1);
        },
      ),
      { numRuns: 600 },
    );
  });
});

describe("parts used that were never received here (review M3, property)", () => {
  const MOVE_AT = Date.UTC(2026, 5, 10, 12);
  const YEAR_START = Date.UTC(2026, 0, 1);
  const YEAR_END = Date.UTC(2027, 0, 1);
  const NO_LOOKUP: GlLookup = {
    categoryGl: () => null,
    workOrderCategory: () => null,
    partCategory: () => null,
    poLineGl: () => null,
  };
  const arbMove: fc.Arbitrary<SpendMovementRow> = fc
    .record({
      id: fc.uuid(),
      site_id: fc.constantFrom(SITE, OTHER_SITE),
      part_id: fc.constantFrom(...PARTS),
      reason: fc.constantFrom(...REASONS),
      delta: fc.integer({ min: 1, max: 20 }),
      unit_cost_at: fc.option(
        fc.integer({ min: 0, max: 5000 }).map((c) => c / 100),
        { nil: null },
      ),
      at: fc.constantFrom(MOVE_AT, Date.UTC(2025, 11, 31, 23), Date.UTC(2027, 0, 1), YEAR_START),
      work_order_id: fc.constant(null),
      po_line_id: fc.constant(null),
      live: fc.boolean(),
    })
    .map((m) => ({
      ...m,
      // consumption leaves stock, everything else here arrives
      delta: m.reason === "consumption" ? -m.delta : m.delta,
    }));
  const STATUS = (movements: SpendMovementRow[]) =>
    budgetStatus({
      siteId: SITE,
      year: YEAR,
      timeZone: "UTC",
      startMonth: 1,
      now: MOVE_AT,
      budgets: [],
      spend: spendLines({ labour: [], costs: [], movements, lookup: NO_LOOKUP }),
      used: usedLines(movements),
      committed: [],
      codeOf: (x) => x,
    });

  /** The gap by hand: per part at the site in the year, used − received (receipts and uses live and priced), floored. */
  function oracle(movements: SpendMovementRow[]): number {
    const used = new Map<string, number>();
    const got = new Map<string, number>();
    for (const m of movements) {
      if (!m.live || m.site_id !== SITE || m.at < YEAR_START || m.at >= YEAR_END) continue;
      if (m.unit_cost_at === null) continue;
      const cents100 = Math.round(Math.abs(m.delta) * m.unit_cost_at * 100);
      if (m.reason === "consumption") used.set(m.part_id, (used.get(m.part_id) ?? 0) + cents100);
      else if (m.reason === "return") used.set(m.part_id, (used.get(m.part_id) ?? 0) - cents100);
      else if (m.reason === "receipt") got.set(m.part_id, (got.get(m.part_id) ?? 0) + cents100);
    }
    let missing = 0;
    for (const [part, u] of used) missing += Math.max(0, u - (got.get(part) ?? 0));
    return missing / 100;
  }

  it("equals a brute-force per part and site, is never negative, never above what was used", () => {
    fc.assert(
      fc.property(fc.array(arbMove, { maxLength: 40 }), (movements) => {
        const gap = STATUS(movements).gaps.used_not_received;
        expect(cents(gap)).toBe(cents(oracle(movements)));
        expect(gap).toBeGreaterThanOrEqual(0);
        // a receipt of an unknown price, a use of an unknown price and a tombstone add nothing
        const allUsed = usedLines(movements)
          .filter((l) => l.site_id === SITE && l.at >= YEAR_START && l.at < YEAR_END)
          .reduce((n, l) => n + Math.max(0, l.amount ?? 0), 0);
        expect(cents(gap)).toBeLessThanOrEqual(cents(allUsed));
      }),
      { numRuns: 400 },
    );
  });

  it("is the same for any order of the rows, and a receipt can only lower it", () => {
    fc.assert(
      fc.property(
        fc.array(arbMove, { maxLength: 30 }),
        fc.array(arbMove, { maxLength: 6 }),
        (movements, extra) => {
          const gap = STATUS(movements).gaps.used_not_received;
          expect(STATUS([...movements].reverse()).gaps.used_not_received).toBe(gap);
          const receipts = extra.map((m) => ({
            ...m,
            reason: "receipt" as const,
            delta: Math.abs(m.delta),
          }));
          expect(
            cents(STATUS([...movements, ...receipts]).gaps.used_not_received),
          ).toBeLessThanOrEqual(cents(gap));
        },
      ),
      { numRuns: 300 },
    );
  });
});
