// Contracts §104: count sessions — the payloads, the scope, the close and its flags. The property:
// whatever moved before or after whichever count, after the close a counted part's on-hand in the
// storeroom is its latest count plus every movement made after that count (none lost), and a part
// nobody counted is untouched.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { stockByPart, stockIn } from "../src/stock.ts";
import {
  binMatches,
  type CountLine,
  type CountMovement,
  closeMovements,
  countResult,
  countScope,
  differenceValue,
  latestLines,
  planCountClose,
  seesExpected,
  stockAtCount,
} from "../src/stock-count.ts";
import {
  InventoryMovementAppendSchema,
  StockCountInsertSchema,
  StockCountLineAppendSchema,
  StockCountUpdateSchema,
} from "../src/zod/index.ts";
import { IDS, ROWS } from "./helpers.ts";

const ROOM = "R1";
const OTHER_ROOM = "R2";
const COUNT = "C1";

function mv(
  id: string,
  part: string,
  delta: number,
  at: number,
  extra: Partial<CountMovement> = {},
): CountMovement {
  return { id, part_id: part, storeroom_id: ROOM, delta, reason: "receipt", at, ...extra };
}

function line(id: string, part: string, qty: number, at: number, by = "U1"): CountLine {
  return { id, count_id: COUNT, part_id: part, qty, by, at };
}

describe("payloads (contracts §104.1–104.2, 104.5)", () => {
  const { _clocks, deleted_at, deleted_by, ...countA } = ROWS.countA;

  it("a session starts open; an update closes or cancels it and never reopens it", () => {
    expect(StockCountInsertSchema.safeParse(countA).success).toBe(true);
    expect(StockCountInsertSchema.safeParse({ ...countA, status: "closed" }).success).toBe(false);
    expect(StockCountInsertSchema.safeParse({ ...countA, closed_at: 5 }).success).toBe(false);
    expect(
      StockCountInsertSchema.safeParse({ ...countA, bin_prefix: "x".repeat(41) }).success,
    ).toBe(false);
    const close = { status: "closed", closed_at: 10, closed_by: IDS.manager, updated_at: 10 };
    expect(StockCountUpdateSchema.safeParse(close).success).toBe(true);
    expect(StockCountUpdateSchema.safeParse({ status: "open", updated_at: 10 }).success).toBe(
      false,
    );
    expect(
      StockCountUpdateSchema.safeParse({ storeroom_id: IDS.storeroomB, updated_at: 10 }).success,
    ).toBe(false);
  });

  it("a line counts zero or more; a count movement names its session, no other reason does", () => {
    expect(StockCountLineAppendSchema.safeParse({ ...ROWS.countLineTech, qty: 0 }).success).toBe(
      true,
    );
    expect(StockCountLineAppendSchema.safeParse({ ...ROWS.countLineTech, qty: 2.5 }).success).toBe(
      true,
    );
    expect(StockCountLineAppendSchema.safeParse({ ...ROWS.countLineTech, qty: -1 }).success).toBe(
      false,
    );
    expect(InventoryMovementAppendSchema.safeParse(ROWS.countMovement).success).toBe(true);
    expect(
      InventoryMovementAppendSchema.safeParse({ ...ROWS.countMovement, count_id: null }).success,
    ).toBe(false);
    expect(
      InventoryMovementAppendSchema.safeParse({ ...ROWS.adjustmentByManager, count_id: IDS.countA })
        .success,
    ).toBe(false);
  });
});

describe("the count of a part and the close (contracts §104.2, 104.5)", () => {
  it("the latest live line is the count; retracted lines never count", () => {
    const lines: CountLine[] = [
      line("L1", "P1", 5, 10, "A"),
      line("L2", "P1", 6, 20, "B"),
      { ...line("L3", "P1", 9, 30, "A"), retracted_by: "L4" },
      { ...line("L4", "P1", 9, 31, "A"), retracts: "L3" },
      line("L5", "P2", 1, 5),
      { ...line("L6", "P2", 2, 5), count_id: "C9" },
    ];
    const latest = latestLines(lines, COUNT);
    expect(latest.get("P1")?.id).toBe("L2");
    expect(latest.get("P2")?.qty).toBe(1);
  });

  it("the difference is against the stock at the count; a later movement is kept and flagged", () => {
    const movements = [
      mv("M1", "P1", 10, 1),
      mv("M2", "P1", -2, 15, { reason: "consumption" }),
      mv("M3", "P1", 5, 40),
      mv("M4", "P1", 100, 2, { storeroom_id: OTHER_ROOM }),
    ];
    const plan = planCountClose({
      session: { id: COUNT, storeroom_id: ROOM },
      lines: [line("L1", "P1", 7, 20)],
      movements,
    });
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ counted: 7, at_count: 8, difference: -1 });
    expect(plan[0]?.moved_after).toEqual({ qty: 5, movements: 1, latest_at: 40 });
    expect(closeMovements({ id: COUNT, storeroom_id: ROOM }, plan)).toEqual([
      { part_id: "P1", storeroom_id: ROOM, delta: -1, count_id: COUNT },
    ]);
  });

  it("counts by two people that disagree are flagged; the latest is used", () => {
    const plan = planCountClose({
      session: { id: COUNT, storeroom_id: ROOM },
      lines: [line("L1", "P1", 4, 10, "A"), line("L2", "P1", 5, 11, "B")],
      movements: [mv("M1", "P1", 5, 1)],
    });
    expect(plan[0]?.difference).toBe(0);
    expect(plan[0]?.differing.map((l) => l.id)).toEqual(["L1", "L2"]);
    expect(closeMovements({ id: COUNT, storeroom_id: ROOM }, plan)).toEqual([]);
  });

  it("after the close the result shows no gap; a movement made before the count that arrives later shows one", () => {
    const lines = [line("L1", "P1", 3, 20)];
    const movements = [mv("M1", "P1", 5, 1)];
    const session = { id: COUNT, storeroom_id: ROOM };
    const plan = planCountClose({ session, lines, movements });
    const written = closeMovements(session, plan).map((m, i) =>
      mv(`X${i}`, m.part_id, m.delta, 50, { reason: "count", count_id: COUNT }),
    );
    const after = [...movements, ...written];
    expect(countResult({ session, lines, movements: after })[0]).toMatchObject({
      applied: -2,
      gap: 0,
    });
    const late = [...after, mv("M9", "P1", -1, 10, { reason: "consumption" })];
    expect(countResult({ session, lines, movements: late })[0]).toMatchObject({ gap: 1 });
    expect(stockAtCount(late, "P1", ROOM, 20, COUNT)).toBe(4);
  });

  it("property: after the close, every counted part = its latest count + the movements after it; the others are untouched", () => {
    const PARTS = ["P1", "P2", "P3", "P4"];
    const arbMovement = fc.record({
      part: fc.constantFrom(...PARTS),
      room: fc.constantFrom(ROOM, OTHER_ROOM),
      delta: fc.integer({ min: -20, max: 20 }).filter((d) => d !== 0),
      at: fc.integer({ min: 0, max: 100 }),
      retracted: fc.boolean(),
      reason: fc.constantFrom("receipt", "consumption", "adjustment", "transfer", "return"),
    });
    const arbLine = fc.record({
      part: fc.constantFrom(...PARTS.slice(0, 3)),
      qty: fc.integer({ min: 0, max: 30 }),
      at: fc.integer({ min: 0, max: 100 }),
      by: fc.constantFrom("A", "B", "C"),
      retracted: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(arbMovement, { maxLength: 40 }),
        fc.array(arbLine, { maxLength: 12 }),
        (ms, ls) => {
          const movements: CountMovement[] = ms.map((m, i) =>
            mv(`M${i}`, m.part, m.delta, m.at, {
              storeroom_id: m.room,
              reason: m.reason,
              retracted_by: m.retracted ? `R${i}` : null,
            }),
          );
          const lines: CountLine[] = ls.map((l, i) => ({
            ...line(`L${String(i).padStart(3, "0")}`, l.part, l.qty, l.at, l.by),
            retracted_by: l.retracted ? `RL${i}` : null,
          }));
          const session = { id: COUNT, storeroom_id: ROOM };
          const before = stockByPart(movements);
          const plan = planCountClose({ session, lines, movements });
          const written = closeMovements(session, plan);
          expect(written.every((w) => w.delta !== 0)).toBe(true);
          const closeAt = 1_000;
          const after = [
            ...movements,
            ...written.map((w, i) =>
              mv(`W${i}`, w.part_id, w.delta, closeAt, { reason: "count", count_id: COUNT }),
            ),
          ];
          const stock = stockByPart(after);
          const latest = latestLines(lines, COUNT);
          for (const part of PARTS) {
            const counted = latest.get(part);
            const onHand = stockIn(stock, part, ROOM);
            if (!counted) {
              expect(onHand).toBe(stockIn(before, part, ROOM));
              continue;
            }
            let later = 0;
            for (const m of movements) {
              if (m.part_id !== part || m.storeroom_id !== ROOM || m.retracted_by) continue;
              if (m.at > counted.at) later += m.delta;
            }
            expect(onHand).toBeCloseTo(counted.qty + later, 6);
          }
          // Other storerooms never move.
          for (const part of PARTS) {
            expect(stockIn(stock, part, OTHER_ROOM)).toBe(stockIn(before, part, OTHER_ROOM));
          }
          // Right after the close nothing reads as a gap.
          for (const r of countResult({ session, lines, movements: after })) {
            expect(r.gap).toBe(0);
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("the parts of a session (contracts §104.4)", () => {
  const parts = [
    { id: "P1", site_id: "S1", bin: "A-01", category_id: "K1" },
    { id: "P2", site_id: "S1", bin: "b-02", category_id: "K2" },
    { id: "P3", site_id: null, bin: "A-03", category_id: "K1" },
    { id: "P4", site_id: "S2", bin: "A-04", category_id: "K1" },
    { id: "P5", site_id: "S1", bin: "A-05", category_id: "K1", merged_into_id: "P1" },
    { id: "P6", site_id: null, bin: null, category_id: null },
  ];
  const session = {
    id: COUNT,
    site_id: "S1",
    storeroom_id: ROOM,
    category_id: null,
    bin_prefix: null,
  };

  it("the default storeroom lists every part of the site; another one only the parts that were there", () => {
    const ids = (input: Partial<Parameters<typeof countScope>[0]>) =>
      countScope({
        session,
        parts,
        movements: [],
        limitedParts: new Set(),
        isDefault: true,
        lines: [],
        ...input,
      }).map((p) => p.id);
    expect(ids({})).toEqual(["P1", "P2"]);
    expect(ids({ movements: [mv("M1", "P3", 1, 1)] })).toEqual(["P1", "P2", "P3"]);
    expect(ids({ isDefault: false })).toEqual([]);
    expect(ids({ isDefault: false, limitedParts: new Set(["P2"]) })).toEqual(["P2"]);
    expect(ids({ session: { ...session, bin_prefix: " a-" } })).toEqual(["P1"]);
    expect(ids({ session: { ...session, category_id: "K2" } })).toEqual(["P2"]);
    // A part counted though it was not listed (found on the shelf) is in; another site's never.
    expect(
      ids({ isDefault: false, lines: [line("L1", "P6", 1, 1), line("L2", "P4", 1, 1)] }),
    ).toEqual(["P6"]);
  });

  it("bins, blind counts and the value of differences", () => {
    expect(binMatches("A-01", null)).toBe(true);
    expect(binMatches("a-01", "A-")).toBe(true);
    expect(binMatches(null, "A")).toBe(false);
    expect(seesExpected({ blind: true }, false)).toBe(false);
    expect(seesExpected({ blind: true }, true)).toBe(true);
    expect(seesExpected({ blind: false }, false)).toBe(true);
    const cost = (id: string) => (id === "P1" ? 2.5 : id === "P2" ? 0.333 : null);
    expect(
      differenceValue(
        [
          { part_id: "P1", difference: -2 },
          { part_id: "P2", difference: 3 },
          { part_id: "P3", difference: 9 },
        ],
        cost,
      ),
    ).toBe(-4);
  });
});
