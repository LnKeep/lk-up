// Property test of the keyed stock replay (contracts §116.7, review M2): for random movement
// histories — site parts and org-wide parts with per-site limits, receipts, consumptions,
// transfer halves, retracts, deleted and merged parts, removed limits rows — the cases
// `sweepCasesOf` gives for a set of (part, site) pairs are exactly the full `sweepCases` cases of
// those pairs, in the same order; and the webhooks' batch context answers every movement op with
// the full sweep's case, whichever pairs its batch holds.

import type { AcceptedOp, AppendRow, EditableState, EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PmStateView } from "./pm.ts";
import { stockKeyOf, sweepCases, sweepCasesOf } from "./stock-alerts.ts";
import { eventContext } from "./webhook-events.ts";

const SITES = ["S1", "S2", "S3"] as const;
const STOREROOMS = ["R1", "R2"] as const;
const REASONS = ["receipt", "consumption", "adjustment", "transfer", "return"] as const;

interface PartPlan {
  /** null = org-wide (limits per site), else the site. */
  site: (typeof SITES)[number] | null;
  min: number | null;
  deleted: boolean;
  merged: boolean;
  /** Per site: the limits row's minimum (null = no row), and whether the row is removed. */
  limits: Array<{ min: number | null; removed: boolean }>;
}

interface MovePlan {
  part: number;
  site: (typeof SITES)[number];
  storeroom: (typeof STOREROOMS)[number];
  delta: number;
  reason: (typeof REASONS)[number];
  /** A retract of the n-th earlier movement (modulo), when the history has one. */
  retractOf: number | null;
  /** Very old rows have no site of their own: the part's counts. */
  noSite: boolean;
}

/** True about one time in `n`. */
const oneIn = (n: number): fc.Arbitrary<boolean> =>
  fc.integer({ min: 0, max: n - 1 }).map((k) => k === 0);

const partPlan = fc.record<PartPlan>({
  site: fc.constantFrom(null, null, ...SITES),
  min: fc.option(fc.integer({ min: -2, max: 8 }), { nil: null }),
  deleted: oneIn(10),
  merged: oneIn(10),
  limits: fc.array(
    fc.record({
      min: fc.option(fc.integer({ min: -2, max: 8 }), { nil: null }),
      removed: oneIn(5),
    }),
    { minLength: SITES.length, maxLength: SITES.length },
  ),
});

const movePlan = fc.record<MovePlan>({
  part: fc.nat(100),
  site: fc.constantFrom(...SITES),
  storeroom: fc.constantFrom(...STOREROOMS),
  delta: fc.oneof(
    fc.integer({ min: -6, max: 10 }),
    fc.integer({ min: -3000, max: 3000 }).map((n) => n / 1000),
  ),
  reason: fc.constantFrom(...REASONS),
  retractOf: fc.option(fc.nat(100), { nil: null }),
  noSite: oneIn(10),
});

interface Built {
  view: PmStateView;
  ops: AcceptedOp[];
  rows: AppendRow[];
  pairs: string[];
}

function build(parts: readonly PartPlan[], moves: readonly MovePlan[]): Built {
  const states: EntityState[] = [];
  const editable = (
    entity: string,
    id: string,
    fields: Record<string, unknown>,
  ): EditableState => ({ cls: "editable", entity, entity_id: id, fields, _clocks: {} });
  parts.forEach((p, i) => {
    states.push(
      editable("part", `P${i}`, {
        site_id: p.site,
        code: `C${i}`,
        name: `Part ${i}`,
        min_qty: p.min,
        max_qty: null,
        deleted_at: p.deleted ? 1 : null,
        merged_into_id: p.merged ? "P0" : null,
      }),
    );
    if (p.site === null) {
      p.limits.forEach((l, s) => {
        if (l.min === null) return;
        states.push(
          editable("part_site_limits", `L${i}-${s}`, {
            part_id: `P${i}`,
            site_id: SITES[s],
            min_qty: l.min,
            max_qty: null,
            deleted_at: l.removed ? 1 : null,
          }),
        );
      });
    }
  });
  const rows: AppendRow[] = [];
  const ops: AcceptedOp[] = [];
  moves.forEach((m, n) => {
    const part = m.part % parts.length;
    const target = m.retractOf !== null && rows.length > 0 ? rows[m.retractOf % rows.length] : null;
    const row: AppendRow = {
      cls: "row",
      entity: "inventory_movement",
      entity_id: `M${n}`,
      op_id: `O${n}`,
      hlc: "",
      actor_id: "A",
      fields: {
        part_id: target ? (target.fields.part_id as string) : `P${part}`,
        site_id: target ? target.fields.site_id : m.noSite ? null : m.site,
        storeroom_id: target ? (target.fields.storeroom_id as string) : m.storeroom,
        delta: target ? target.fields.delta : m.delta,
        reason: target ? target.fields.reason : m.reason,
        ...(target ? { retracts: target.entity_id } : {}),
      },
      retracted_by: null,
    };
    if (target) target.retracted_by = row.entity_id;
    rows.push(row);
    states.push(row);
    ops.push({
      op_id: row.op_id,
      entity: "inventory_movement",
      entity_id: row.entity_id,
      kind: target ? "retract" : "append",
      server_seq: n + 1,
      result: { status: "accepted" },
    } as unknown as AcceptedOp);
  });
  const byKey = new Map(states.map((s) => [`${s.entity}|${s.entity_id}`, s] as const));
  const view: PmStateView = {
    get: (entity, id) => byKey.get(`${entity}|${id}`),
    scan: (entity) => states.filter((s) => s.entity === entity),
  };
  const pairs = [...new Set(rows.map((r) => stockKeyOf(view, r)).filter((k): k is string => !!k))];
  return { view, ops, rows, pairs };
}

const history = fc
  .tuple(
    fc.array(partPlan, { minLength: 2, maxLength: 6 }),
    fc.array(movePlan, { minLength: 10, maxLength: 70 }),
  )
  .map(([parts, moves]) => build(parts, moves));

const flags = fc.array(fc.boolean(), { minLength: 70, maxLength: 70 });

const keyOfCase = (c: { part: EditableState; siteId: string }): string =>
  `${c.part.entity_id}|${c.siteId}`;

describe("the keyed stock replay equals the full sweep for its pairs (review M2)", () => {
  it("sweepCasesOf(keys) = the full sweep's cases of those pairs, in order", () => {
    fc.assert(
      fc.property(history, flags, (h, coin) => {
        // A random subset of the pairs the history holds, and a pair it never saw.
        const keys = new Set(h.pairs.filter((_, i) => coin[i]));
        keys.add("NOPART|S1");
        const full = sweepCases(h.view);
        const expected = full.filter((c) => keys.has(keyOfCase(c)));
        expect(sweepCasesOf(h.view, keys)).toEqual(expected);
        // Every pair together is the whole sweep.
        expect(sweepCasesOf(h.view, new Set(h.pairs))).toEqual(full);
        expect(sweepCasesOf(h.view, new Set())).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });

  it("a batch context answers every movement op with the full sweep's case, whatever its batch holds", () => {
    fc.assert(
      fc.property(history, flags, (h, coin) => {
        const batch = h.ops.filter((_, i) => coin[i]);
        const full = new Map(sweepCases(h.view).map((c) => [c.row.op_id, c] as const));
        const ctx = eventContext({ store: h.view, log: [], epoch: "E" }, null, batch);
        // Ops in the batch, ops out of it, in any order, asked twice: always the full sweep's.
        for (const op of [...h.ops].reverse().concat(h.ops)) {
          expect(ctx.cases?.(op)).toEqual(full.get(op.op_id));
        }
      }),
      { numRuns: 200 },
    );
  });

  it("the histories reach the interesting cases: crossings, retracts, several pairs", () => {
    const sample = fc.sample(history, { numRuns: 300, seed: 1 });
    const crossing = sample.filter((h) => sweepCases(h.view).length > 0).length;
    const retracts = sample.filter((h) => h.rows.some((r) => r.fields.retracts != null)).length;
    const manyPairs = sample.filter((h) => h.pairs.length >= 3).length;
    expect(crossing).toBeGreaterThan(100);
    expect(retracts).toBeGreaterThan(100);
    expect(manyPairs).toBeGreaterThan(100);
  });

  it("the limits of a pair are looked up once in a call, however many movements it has", () => {
    const h = build(
      [
        {
          site: null,
          min: 5,
          deleted: false,
          merged: false,
          limits: SITES.map(() => ({ min: 4, removed: false })),
        },
        {
          site: null,
          min: 5,
          deleted: false,
          merged: false,
          limits: SITES.map(() => ({ min: 2, removed: false })),
        },
      ],
      Array.from({ length: 30 }, (_, n) => ({
        part: n % 2,
        site: SITES[n % 3] as (typeof SITES)[number],
        storeroom: "R1" as const,
        delta: n < 6 ? 10 : -1,
        reason: "consumption" as const,
        retractOf: null,
        noSite: false,
      })),
    );
    let limitScans = 0;
    const counting: PmStateView = {
      get: h.view.get.bind(h.view),
      scan: (entity) => {
        if (entity === "part_site_limits") limitScans += 1;
        return h.view.scan(entity);
      },
    };
    const full = sweepCases(counting);
    // 2 org-wide parts x 3 sites touched = at most 6 pairs; 30 movements did not make 30 scans.
    expect(limitScans).toBeLessThanOrEqual(6);
    limitScans = 0;
    expect(sweepCasesOf(counting, new Set(["P0|S1"]))).toEqual(
      full.filter((c) => c.part.entity_id === "P0" && c.siteId === "S1"),
    );
    expect(limitScans).toBeLessThanOrEqual(1);
  });

  it("a replay over the pairs of one batch scans the movements once, whatever the number of ops", () => {
    const h = build(
      [
        {
          site: null,
          min: 5,
          deleted: false,
          merged: false,
          limits: SITES.map(() => ({ min: 4, removed: false })),
        },
        {
          site: "S1",
          min: 3,
          deleted: false,
          merged: false,
          limits: SITES.map(() => ({ min: null, removed: false })),
        },
      ],
      [0, 1, 0, 1, 0, 1].map((part, n) => ({
        part,
        site: "S1" as const,
        storeroom: "R1" as const,
        delta: n === 0 ? 10 : -3,
        reason: "consumption" as const,
        retractOf: null,
        noSite: false,
      })),
    );
    let scans = 0;
    const counting: PmStateView = {
      get: h.view.get.bind(h.view),
      scan: (entity) => {
        if (entity === "inventory_movement") scans += 1;
        return h.view.scan(entity);
      },
    };
    const ctx = eventContext({ store: counting, log: [], epoch: "E" }, null, h.ops);
    for (const op of h.ops) ctx.cases?.(op);
    for (const op of h.ops) ctx.cases?.(op);
    expect(scans).toBe(1);
  });
});
