// Purchase orders, the pure rules (contracts §103): the edges, the total, the approval per site
// (§78's rule with a line without a price counted as unknown), what each line received and the
// status the server keeps after receipts, and the reorder proposals of the auto-PO (rooms with
// their own limits, the site's limits into the default storeroom, on order, the preferred offer vs
// the part's own vendor, the minimum order, count units). Properties (fast-check): the approval
// rule is monotone in the total and an approval of at least the total covers it; the proposals
// bring the inventory position (stock + on order + proposed) exactly back to the maximum and never
// above it. Contracts §109: the proposals read available (on hand − what open work orders hold) and
// the ETA of a reservation picks the earliest ordered line (properties for both).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  autoPoOn,
  type EtaLine,
  type HeldByPart,
  PO_ORDERED_STATUSES,
  PO_STATUSES,
  PO_TRANSITIONS,
  type PoApprovalLine,
  type ProposalInput,
  type ProposalPart,
  poApprovalOverOf,
  poEtaFor,
  poNeedsApproval,
  poReceiveState,
  poReceiveTarget,
  poRemaining,
  poTotal,
  poTransitionAllowed,
  poWaitingForApproval,
  receivedByLine,
  reorderProposals,
} from "../src/index.ts";
import type { StockByPart } from "../src/stock.ts";

const S1 = "S1";
const S2 = "S2";

describe("the edges (contracts §103.3)", () => {
  it("received and cancelled are final; a draft never jumps to sent; the same status is no move", () => {
    expect(PO_TRANSITIONS.received).toEqual([]);
    expect(PO_TRANSITIONS.cancelled).toEqual([]);
    expect(poTransitionAllowed("draft", "sent")).toBe(false);
    expect(poTransitionAllowed("draft", "approved")).toBe(true);
    expect(poTransitionAllowed("approved", "draft")).toBe(true);
    expect(poTransitionAllowed("partly_received", "cancelled")).toBe(false);
    expect(poTransitionAllowed("sent", "sent")).toBe(true);
    expect(poTransitionAllowed("draft", "lost")).toBe(false);
    for (const from of PO_STATUSES)
      for (const to of PO_TRANSITIONS[from]) expect(PO_STATUSES).toContain(to);
  });
});

describe("the total and the approval (contracts §103.1, §103.4)", () => {
  it("sums the known line costs to the cent and counts the lines without a price", () => {
    expect(poTotal([])).toEqual({ total: 0, without_price: 0 });
    expect(
      poTotal([
        { qty: 3, unit_price: 0.0351 },
        { qty: 2.5, unit_price: 12.5 },
        { qty: 1, unit_price: null },
      ]),
    ).toEqual({ total: 31.36, without_price: 1 });
  });

  it("per site: off without a threshold, over it until a covering approval, unknown prices ask", () => {
    const fact = (decision: PoApprovalLine["decision"], amount: number | null, at: number) => ({
      id: `F${at}`,
      decision,
      amount,
      at,
    });
    const t = { total: 125, without_price: 0 };
    expect(poNeedsApproval(null, t, [])).toBe(false);
    expect(poNeedsApproval(200, t, [])).toBe(false);
    expect(poNeedsApproval(100, t, [])).toBe(true);
    expect(poNeedsApproval(100, t, [fact("approved", 125, 1)])).toBe(false);
    expect(poNeedsApproval(100, t, [fact("approved", 120, 1)])).toBe(true);
    expect(poNeedsApproval(100, t, [fact("approved", 125, 1), fact("rejected", null, 2)])).toBe(
      true,
    );
    expect(poNeedsApproval(100, t, [fact("approved", 125, 1), fact("requested", null, 2)])).toBe(
      false,
    );
    const unknown = { total: 10, without_price: 1 };
    expect(poNeedsApproval(100, unknown, [])).toBe(true);
    expect(poNeedsApproval(100, unknown, [fact("approved", 10, 1)])).toBe(false);
    expect(poNeedsApproval(null, unknown, [])).toBe(false);
    // waiting: submitted and the latest row a request (or none)
    expect(poWaitingForApproval("submitted", [])).toBe(true);
    expect(poWaitingForApproval("submitted", [fact("requested", null, 1)])).toBe(true);
    expect(poWaitingForApproval("submitted", [fact("rejected", null, 2)])).toBe(false);
    expect(poWaitingForApproval("draft", [])).toBe(false);
  });

  it("property: monotone in the total; an approval of at least the total covers it", () => {
    const cents = fc.integer({ min: 0, max: 1_000_000 }).map((c) => c / 100);
    fc.assert(
      fc.property(cents, cents, cents, fc.option(cents, { nil: null }), (a, b, th, approved) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const rows: PoApprovalLine[] =
          approved === null ? [] : [{ id: "F", decision: "approved", amount: approved, at: 1 }];
        const needLo = poNeedsApproval(th, { total: lo, without_price: 0 }, rows);
        const needHi = poNeedsApproval(th, { total: hi, without_price: 0 }, rows);
        // more money never needs less approval
        if (needLo && !needHi) return false;
        // an approval of at least the total always covers it
        if (approved !== null && approved >= hi && needHi) return false;
        return true;
      }),
      { numRuns: 2000 },
    );
  });

  it("settings: per site, a finite threshold ≥ 0 and an explicit auto_po", () => {
    const settings = { purchasing: { S1: { approval_over: 250, auto_po: true }, S2: {} } };
    expect(poApprovalOverOf(settings, S1)).toBe(250);
    expect(poApprovalOverOf(settings, S2)).toBeNull();
    expect(poApprovalOverOf({ purchasing: { S1: { approval_over: -1 } } }, S1)).toBeNull();
    expect(poApprovalOverOf(null, S1)).toBeNull();
    expect(autoPoOn(settings, S1)).toBe(true);
    expect(autoPoOn(settings, S2)).toBe(false);
    expect(autoPoOn({ purchasing: { toString: { auto_po: true } } }, "toString")).toBe(true);
    expect(autoPoOn({}, "constructor")).toBe(false);
  });
});

describe("received (contracts §103.6, §103.8)", () => {
  it("sums the live receipts per line; the remaining; the state and the server's target", () => {
    const got = receivedByLine([
      { po_line_id: "L1", reason: "receipt", delta: 4 },
      { po_line_id: "L1", reason: "receipt", delta: 3, retracted_by: "X" },
      { po_line_id: "L1", reason: "receipt", delta: 3, retracts: "M2" },
      { po_line_id: "L2", reason: "receipt", delta: 0.1 },
      { po_line_id: "L2", reason: "receipt", delta: 0.2 },
      { po_line_id: null, reason: "receipt", delta: 9 },
    ]);
    expect(got).toEqual(
      new Map([
        ["L1", 4],
        ["L2", 0.3],
      ]),
    );
    expect(poRemaining(10, 4)).toBe(6);
    expect(poRemaining(10, 12)).toBe(0);
    const lines = [
      { id: "L1", qty: 10 },
      { id: "L2", qty: 0.3 },
    ];
    expect(poReceiveState(lines, got)).toBe("partial");
    expect(poReceiveState(lines, new Map())).toBe("none");
    expect(poReceiveState([], got)).toBe("none");
    expect(poReceiveState(lines, new Map([...got, ["L1", 10]]))).toBe("full");
    expect(poReceiveTarget("sent", lines, got)).toBe("partly_received");
    expect(poReceiveTarget("partly_received", lines, got)).toBeNull();
    expect(poReceiveTarget("partly_received", lines, new Map([...got, ["L1", 11]]))).toBe(
      "received",
    );
    expect(poReceiveTarget("approved", lines, new Map())).toBeNull();
    expect(poReceiveTarget("draft", lines, got)).toBeNull();
    expect(poReceiveTarget("cancelled", lines, got)).toBeNull();
    expect(poReceiveTarget("received", lines, new Map([...got, ["L1", 11]]))).toBeNull();
  });
});

describe("the reorder proposals (contracts §103.8)", () => {
  const part = (id: string, extra: Partial<ProposalPart> = {}): ProposalPart => ({
    id,
    site_id: S1,
    min_qty: 5,
    max_qty: 20,
    unit: "pc",
    unit_cost: 2.5,
    vendor_id: null,
    ...extra,
  });
  const stockOf = (entries: Array<[string, string, number]>): StockByPart => {
    const out: StockByPart = new Map();
    for (const [p, r, q] of entries) {
      const rooms = out.get(p) ?? new Map<string, number>();
      rooms.set(r, q);
      out.set(p, rooms);
    }
    return out;
  };
  const base = (extra: Partial<ProposalInput> = {}): ProposalInput => ({
    siteId: S1,
    parts: [],
    // R9 is the default (the greatest id); R1 a second room; R7 a removed one; R5 another site's.
    rooms: [
      { id: "R9", site_id: S1, deleted: false },
      { id: "R1", site_id: S1, deleted: false },
      { id: "R7", site_id: S1, deleted: true },
      { id: "R5", site_id: S2, deleted: false },
    ],
    stock: new Map(),
    siteLimits: [],
    roomLimits: [],
    offers: [],
    vendors: new Map([
      ["V1", { id: "V1", site_id: S1 }],
      ["V2", { id: "V2", site_id: S2 }],
      ["VO", { id: "VO", site_id: null }],
    ]),
    onOrder: [],
    ...extra,
  });

  it("the site's limits against the site total (removed rooms count) into the default storeroom", () => {
    const out = reorderProposals(
      base({
        parts: [part("P1", { vendor_id: "V1" }), part("P2"), part("P3", { min_qty: null })],
        stock: stockOf([
          ["P1", "R1", 2],
          ["P1", "R7", 1],
          ["P1", "R5", 50],
          ["P2", "R9", 6],
        ]),
      }),
    );
    expect(out).toEqual([
      {
        site_id: S1,
        part_id: "P1",
        storeroom_id: "R9",
        vendor_id: "V1",
        qty: 17,
        unit_price: 2.5,
        vendor_part_no: null,
      },
    ]);
  });

  it("a room with its own row decides itself; the default's own row replaces the site check", () => {
    const out = reorderProposals(
      base({
        parts: [part("P1", { min_qty: 2, max_qty: 4 })],
        stock: stockOf([
          ["P1", "R1", 0],
          ["P1", "R9", 3],
        ]),
        roomLimits: [{ part_id: "P1", storeroom_id: "R1", min_qty: 1, max_qty: 6 }],
      }),
    );
    // R1: 0 ≤ 1 → 6; the site: 3 + 6 on the way > 2 → nothing more
    expect(out.map((p) => [p.storeroom_id, p.qty])).toEqual([["R1", 6]]);
    const own = reorderProposals(
      base({
        parts: [part("P1", { min_qty: 50, max_qty: 60 })],
        stock: stockOf([["P1", "R9", 3]]),
        roomLimits: [{ part_id: "P1", storeroom_id: "R9", min_qty: 1, max_qty: 6 }],
      }),
    );
    expect(own).toEqual([]);
  });

  it("on order counts; the preferred offer wins over the part's vendor; minimum order; count units", () => {
    const out = reorderProposals(
      base({
        parts: [
          part("P1", { vendor_id: "V1" }),
          part("P2", { site_id: null, unit: "m", min_qty: 1, max_qty: 2.25, vendor_id: "V2" }),
          part("P3", { unit: "pc", min_qty: 1, max_qty: 1.5 }),
        ],
        stock: stockOf([["P2", "R9", 0.5]]),
        onOrder: [{ part_id: "P1", storeroom_id: "R1", remaining: 10 }],
        offers: [
          {
            part_id: "P1",
            vendor_id: "VO",
            site_id: null,
            preferred: true,
            unit_price: 1.9,
            vendor_part_no: "VO-1",
            min_order_qty: 25,
          },
          // another site's preferred offer is not this site's
          {
            part_id: "P2",
            vendor_id: "V2",
            site_id: S2,
            preferred: true,
            unit_price: 3,
            vendor_part_no: null,
            min_order_qty: null,
          },
        ],
      }),
    );
    expect(out).toEqual([
      // P1: 0 on hand + 10 on order is above its minimum of 5 → nothing
      // P2: org-wide, 0.5 ≤ 1 → 1.75 m; its part's vendor V2 is site 2's → no vendor
      {
        site_id: S1,
        part_id: "P2",
        storeroom_id: "R9",
        vendor_id: null,
        qty: 1.75,
        unit_price: null,
        vendor_part_no: null,
      },
      // P3: 0 ≤ 1 → 1.5 rounded up to 2 pc
      {
        site_id: S1,
        part_id: "P3",
        storeroom_id: "R9",
        vendor_id: null,
        qty: 2,
        unit_price: null,
        vendor_part_no: null,
      },
    ]);
    const short = reorderProposals(
      base({
        parts: [part("P1", { vendor_id: "V1" })],
        onOrder: [{ part_id: "P1", storeroom_id: "R1", remaining: 1 }],
        offers: [
          {
            part_id: "P1",
            vendor_id: "VO",
            site_id: null,
            preferred: true,
            unit_price: 1.9,
            vendor_part_no: "VO-1",
            min_order_qty: 25,
          },
        ],
      }),
    );
    expect(short).toEqual([
      {
        site_id: S1,
        part_id: "P1",
        storeroom_id: "R9",
        vendor_id: "VO",
        qty: 25,
        unit_price: 1.9,
        vendor_part_no: "VO-1",
      },
    ]);
  });

  it("property: the proposal brings stock + on order exactly back to max, never above it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: -10, max: 40 }),
        fc.integer({ min: 0, max: 30 }),
        (min, extra, stock, onOrder) => {
          const max = min + extra;
          const out = reorderProposals(
            base({
              parts: [part("P1", { min_qty: min, max_qty: max })],
              stock: stockOf([["P1", "R1", stock]]),
              onOrder: [{ part_id: "P1", storeroom_id: "R9", remaining: onOrder }],
            }),
          );
          const position = stock + onOrder;
          const q = out.reduce((s, p) => s + p.qty, 0);
          if (position > min) return out.length === 0;
          return max - position > 0 ? q === max - position : out.length === 0;
        },
      ),
      { numRuns: 2000 },
    );
  });

  const heldOf = (entries: Array<[string, string, number]>): HeldByPart => {
    const out: HeldByPart = new Map();
    for (const [p, r, q] of entries) {
      const rooms = out.get(p) ?? new Map<string, number>();
      rooms.set(r, q);
      out.set(p, rooms);
    }
    return out;
  };

  it("§109.1: what open work orders hold lowers available — a room's row and the site", () => {
    // P1: 10 on hand in R1 (its own row 2..8) and 9 in R9 (the site 5..20 over the site total)
    const input = base({
      parts: [part("P1", { vendor_id: "V1" })],
      stock: stockOf([
        ["P1", "R1", 10],
        ["P1", "R9", 9],
      ]),
      roomLimits: [{ part_id: "P1", storeroom_id: "R1", min_qty: 2, max_qty: 8 }],
    });
    // nothing held: R1 10 > 2; the site 19 > 5 → nothing
    expect(reorderProposals(input)).toEqual([]);
    // R1 holds 9 (available 1 ≤ 2 → 7), R9 holds 9 and a removed room's hold counts at the site
    const out = reorderProposals({
      ...input,
      held: heldOf([
        ["P1", "R1", 9],
        ["P1", "R9", 9],
        ["P1", "R5", 30],
      ]),
    });
    // the site: 19 − 18 + 7 just ordered = 8 > 5 → nothing more; another site's hold is not ours
    expect(out.map((p) => [p.storeroom_id, p.qty])).toEqual([["R1", 7]]);
    const site = reorderProposals({
      ...input,
      roomLimits: [],
      held: heldOf([["P1", "R1", 16]]),
    });
    // the site: 19 − 16 = 3 ≤ 5 → 17 into the default
    expect(site.map((p) => [p.storeroom_id, p.qty])).toEqual([["R9", 17]]);
  });

  it("property (§109.1): proposed ≤ max − (available + on order); when proposed, exactly back to max", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: -10, max: 40 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 30 }),
        fc.boolean(),
        (min, extra, stock, held, onOrder, inDefault) => {
          const max = min + extra;
          const room = inDefault ? "R9" : "R1";
          const out = reorderProposals(
            base({
              parts: [part("P1", { min_qty: min, max_qty: max })],
              stock: stockOf([["P1", room, stock]]),
              held: heldOf([["P1", room, held]]),
              onOrder: [{ part_id: "P1", storeroom_id: "R9", remaining: onOrder }],
            }),
          );
          const without = reorderProposals(
            base({
              parts: [part("P1", { min_qty: min, max_qty: max })],
              stock: stockOf([["P1", room, stock - held]]),
              onOrder: [{ part_id: "P1", storeroom_id: "R9", remaining: onOrder }],
            }),
          );
          const available = stock - held;
          const q = out.reduce((s, p) => s + p.qty, 0);
          // a hold is exactly on-hand that is not there
          if (JSON.stringify(out) !== JSON.stringify(without)) return false;
          if (q > Math.max(0, max - (available + onOrder))) return false;
          if (available + onOrder > min) return out.length === 0;
          return out.length === 0
            ? max - (available + onOrder) <= 0
            : available + onOrder + q === max;
        },
      ),
      { numRuns: 2000 },
    );
  });
});

describe("the ETA of a waiting reservation (contracts §109.2)", () => {
  const line = (extra: Partial<EtaLine>): EtaLine => ({
    po_id: "PO1",
    number: "PO-1",
    status: "sent",
    expected_on: null,
    part_id: "P1",
    storeroom_id: "R1",
    remaining: 5,
    ...extra,
  });

  it("the earliest dated ordered line; undated after; a draft only without one; nothing received in full", () => {
    expect(poEtaFor("P1", "R1", [])).toBeNull();
    const lines = [
      line({ po_id: "A", number: "PO-10", expected_on: null }),
      line({ po_id: "B", number: "PO-9", expected_on: "2026-10-20" }),
      line({ po_id: "C", number: "PO-11", expected_on: "2026-10-12" }),
      line({ po_id: "D", number: "PO-2", expected_on: "2026-10-01", remaining: 0 }),
      line({ po_id: "E", number: "PO-3", expected_on: "2026-10-02", storeroom_id: "R2" }),
      line({ po_id: "F", number: "PO-4", expected_on: "2026-10-02", status: "draft" }),
      line({ po_id: "G", number: "PO-5", expected_on: "2026-10-02", status: "cancelled" }),
    ];
    expect(poEtaFor("P1", "R1", lines)).toEqual({
      kind: "ordered",
      po_id: "C",
      number: "PO-11",
      expected_on: "2026-10-12",
    });
    expect(
      poEtaFor("P1", "R1", [lines[0] as EtaLine, line({ po_id: "H", number: "PO-8" })]),
    ).toEqual({
      kind: "ordered",
      po_id: "H",
      number: "PO-8",
      expected_on: null,
    });
    expect(poEtaFor("P1", "R1", lines.slice(3))).toEqual({
      kind: "draft",
      po_id: "F",
      number: "PO-4",
      expected_on: "2026-10-02",
    });
  });

  it("property: an ordered pick is the earliest dated open ordered line; never a draft when one is ordered", () => {
    const arb = fc.record({
      po_id: fc.constantFrom("A", "B", "C", "D", "E"),
      number: fc.option(
        fc.integer({ min: 1, max: 99 }).map((n) => `PO-${n}`),
        { nil: null },
      ),
      status: fc.constantFrom(...PO_STATUSES),
      expected_on: fc.option(
        fc.integer({ min: 1, max: 28 }).map((d) => `2026-10-${String(d).padStart(2, "0")}`),
        { nil: null },
      ),
      part_id: fc.constantFrom("P1", "P2"),
      storeroom_id: fc.constantFrom("R1", "R2"),
      remaining: fc.integer({ min: 0, max: 3 }),
    });
    fc.assert(
      fc.property(fc.array(arb, { maxLength: 12 }), (lines) => {
        const open = lines.filter(
          (l) => l.part_id === "P1" && l.storeroom_id === "R1" && l.remaining > 0,
        );
        const ordered = open.filter((l) => PO_ORDERED_STATUSES.has(l.status));
        const eta = poEtaFor("P1", "R1", lines);
        if (ordered.length > 0) {
          if (eta?.kind !== "ordered") return false;
          const dated = ordered
            .filter((l) => l.expected_on !== null)
            .map((l) => l.expected_on as string);
          const earliest = dated.sort()[0] ?? null;
          return eta.expected_on === earliest;
        }
        if (open.some((l) => l.status === "draft")) return eta?.kind === "draft";
        return eta === null;
      }),
      { numRuns: 1000 },
    );
  });
});
