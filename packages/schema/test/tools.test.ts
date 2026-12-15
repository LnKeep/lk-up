// Contracts §106: the payloads of tools, checkouts and check-ins, and how a tool stands
// (`toolStates`): open = live checkouts without a live check-in, in / out / out twice, overdue,
// the second checkouts by op clock and the people a Needs attention card is for.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareToolFacts,
  defaultDueBack,
  secondCheckouts,
  type ToolFactRow,
  toolConflictsFor,
  toolStates,
} from "../src/tools.ts";
import { parsePayload } from "../src/zod/index.ts";
import { IDS, ROWS, T0 } from "./helpers.ts";

describe("tool payloads (contracts §106.1–106.2)", () => {
  it("a tool: a loan of 1–8760 whole hours or none; an update keeps its asset and site", () => {
    const create = (p: Record<string, unknown>) =>
      parsePayload("tool", "create", { id: IDS.toolA, ...p }).ok;
    const base = {
      site_id: IDS.siteA,
      asset_id: IDS.assetA,
      created_at: T0,
      updated_at: T0,
    };
    expect(create(base)).toBe(true);
    expect(create({ ...base, loan_hours: null })).toBe(true);
    expect(create({ ...base, loan_hours: 8_760 })).toBe(true);
    expect(create({ ...base, loan_hours: 8_761 })).toBe(false);
    expect(create({ ...base, loan_hours: 1.5 })).toBe(false);
    expect(create({ ...base, asset_id: undefined })).toBe(false);
    const update = (p: Record<string, unknown>) =>
      parsePayload("tool", "update", { updated_at: T0, ...p }).ok;
    expect(update({ loan_hours: 4 })).toBe(true);
    expect(update({ asset_id: IDS.assetB })).toBe(false);
    expect(update({ site_id: IDS.siteB })).toBe(false);
  });

  it("a checkout and a check-in: append and retract, notes up to 200, a due-back in unix ms", () => {
    const append = (entity: "tool_checkout" | "tool_checkin", p: Record<string, unknown>) =>
      parsePayload(entity, "append", p).ok;
    expect(append("tool_checkout", ROWS.checkoutOperator)).toBe(true);
    expect(append("tool_checkout", { ...ROWS.checkoutOperator, due_back_at: -1 })).toBe(false);
    expect(append("tool_checkout", { ...ROWS.checkoutOperator, person_id: undefined })).toBe(false);
    expect(append("tool_checkout", { ...ROWS.checkoutOperator, note: "   " })).toBe(false);
    expect(append("tool_checkout", { ...ROWS.checkoutOperator, retracts: IDS.toolA })).toBe(false);
    expect(
      parsePayload("tool_checkout", "retract", { ...ROWS.checkoutOperator, retracts: IDS.toolA })
        .ok,
    ).toBe(true);
    expect(append("tool_checkin", ROWS.checkinOperator)).toBe(true);
    expect(append("tool_checkin", { ...ROWS.checkinOperator, note: "x".repeat(200) })).toBe(true);
    expect(append("tool_checkin", { ...ROWS.checkinOperator, note: "x".repeat(201) })).toBe(false);
    expect(parsePayload("tool_checkin", "create", ROWS.checkinOperator).ok).toBe(false);
  });

  it("the default due-back: now + the loan, none without one", () => {
    expect(defaultDueBack(T0, 8)).toBe(T0 + 8 * 3_600_000);
    expect(defaultDueBack(T0, null)).toBeNull();
    expect(defaultDueBack(T0, 0)).toBeNull();
    expect(defaultDueBack(T0, "8")).toBeNull();
  });
});

const ASSETS = ["01TOOLASSET000000000000001", "01TOOLASSET000000000000002"];
const PEOPLE = [
  "01PERSON000000000000000001",
  "01PERSON000000000000000002",
  "01PERSON000000000000000003",
];

function checkoutRow(
  i: number,
  asset: string,
  person: string,
  by: string,
  hlc: string,
  live: boolean,
  due: number | null,
): ToolFactRow {
  return {
    id: `co${i}`,
    hlc,
    op_id: `op-co${i}`,
    live,
    fields: { asset_id: asset, person_id: person, by, at: T0 + i, due_back_at: due, site_id: "s" },
  };
}

function checkinRow(
  i: number,
  checkout: ToolFactRow,
  live: boolean,
  otherAsset: boolean,
): ToolFactRow {
  const asset = String(checkout.fields.asset_id);
  return {
    id: `ci${i}`,
    hlc: `9-${i}`,
    op_id: `op-ci${i}`,
    live,
    fields: {
      asset_id: otherAsset ? ASSETS.find((a) => a !== asset) : asset,
      checkout_id: checkout.id,
      by: PEOPLE[0],
      at: T0 + 100 + i,
    },
  };
}

const arbWorld = fc
  .record({
    checkouts: fc.array(
      fc.record({
        asset: fc.constantFrom(...ASSETS),
        person: fc.constantFrom(...PEOPLE),
        by: fc.constantFrom(...PEOPLE),
        hlc: fc.integer({ min: 0, max: 50 }),
        live: fc.boolean(),
        due: fc.option(fc.integer({ min: T0 - 10, max: T0 + 10 }), { nil: null }),
      }),
      { maxLength: 8 },
    ),
    checkins: fc.array(
      fc.record({ pick: fc.nat(), live: fc.boolean(), otherAsset: fc.boolean() }),
      { maxLength: 8 },
    ),
  })
  .map(({ checkouts, checkins }) => {
    const cos = checkouts.map((c, i) =>
      checkoutRow(i, c.asset, c.person, c.by, `${String(c.hlc).padStart(3, "0")}`, c.live, c.due),
    );
    const cis =
      cos.length === 0
        ? []
        : checkins.map((c, i) =>
            checkinRow(i, cos[c.pick % cos.length] as ToolFactRow, c.live, c.otherAsset),
          );
    return { cos, cis };
  });

describe("how a tool stands (contracts §106.2, §106.4)", () => {
  it("property: open = live checkouts without a live check-in of the same asset; in / out / twice by their count; the second ones by op clock", () => {
    fc.assert(
      fc.property(arbWorld, ({ cos, cis }) => {
        const now = T0;
        const states = toolStates(cos, cis, now, ASSETS);
        for (const asset of ASSETS) {
          const state = states.get(asset);
          expect(state).toBeDefined();
          if (!state) continue;
          const expectedOpen = cos
            .filter((c) => c.live && c.fields.asset_id === asset)
            .filter(
              (c) =>
                !cis.some(
                  (i) => i.live && i.fields.checkout_id === c.id && i.fields.asset_id === asset,
                ),
            )
            .sort(compareToolFacts)
            .map((c) => c.id);
          expect(state.open.map((c) => c.id)).toEqual(expectedOpen);
          expect(state.kind).toBe(
            expectedOpen.length === 0 ? "in" : expectedOpen.length === 1 ? "out" : "twice",
          );
          expect(secondCheckouts(state).map((c) => c.id)).toEqual(
            expectedOpen.length >= 2 ? expectedOpen.slice(1) : [],
          );
          expect(state.overdue).toBe(
            state.open.some((c) => c.due_back_at !== null && c.due_back_at < now),
          );
          expect(state.history.length).toBe(
            cos.filter((c) => c.live && c.fields.asset_id === asset).length,
          );
          for (const person of PEOPLE) {
            const has = toolConflictsFor([state], person).length === 1;
            expect(has).toBe(
              secondCheckouts(state).some((c) => c.person_id === person || c.by === person),
            );
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it("the order does not depend on the order rows arrive in", () => {
    fc.assert(
      fc.property(arbWorld, fc.integer(), ({ cos, cis }, seed) => {
        const shuffled = [...cos].sort(
          (a, b) => ((a.id.charCodeAt(2) * seed) % 7) - ((b.id.charCodeAt(2) * seed) % 7),
        );
        const a = toolStates(cos, cis, T0, ASSETS);
        const b = toolStates(shuffled, [...cis].reverse(), T0, ASSETS);
        for (const asset of ASSETS) {
          expect(b.get(asset)?.open.map((c) => c.id)).toEqual(a.get(asset)?.open.map((c) => c.id));
          expect(b.get(asset)?.history.map((c) => c.id)).toEqual(
            a.get(asset)?.history.map((c) => c.id),
          );
        }
      }),
      { numRuns: 200 },
    );
  });
});
