// Rounds in the forms (contracts §62.5): the list a form keeps (distinct, never the main asset, on
// the site, at most 50), Up / Down, the writes an edit of a work order's list makes (a delete per
// asset taken off, before the work order's own update; a create per new one and a position update
// per moved one, after), and a schedule's `asset_ids` in its create and its patch.

import type { EditableState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createPmPayload, emptyPmForm, formFromSchedule, pmPatchFor } from "./pm.ts";
import {
  cleanRound,
  listedAssetIds,
  moveInRound,
  roundsByWorkOrder,
  roundWrites,
} from "./rounds.ts";

const SITE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const WO = "01JDDDDDDDDDDDDDDDDDDDDDDD";
const A = [
  "01JA0000000000000000000001",
  "01JA0000000000000000000002",
  "01JA0000000000000000000003",
];

function row(id: string, asset: string, position: number, deleted = false): EditableState {
  return {
    cls: "editable",
    entity: "work_order_asset",
    entity_id: id,
    fields: {
      site_id: SITE,
      work_order_id: WO,
      asset_id: asset,
      position,
      deleted_at: deleted ? 1 : null,
    },
    _clocks: {},
  };
}

describe("a round's list in the forms (contracts §62.5)", () => {
  it("clean: distinct, never the main asset, only the site's, at most 50", () => {
    expect(cleanRound(["x", "m", "y", "x", ""], "m")).toEqual(["x", "y"]);
    expect(cleanRound(["x", "y"], "", (id) => id === "y")).toEqual(["y"]);
    const many = Array.from({ length: 60 }, (_, i) => `a${i}`);
    expect(cleanRound(many, "m")).toHaveLength(50);
  });

  it("property: Up and Down keep the same assets and move one place", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string(), { maxLength: 8 }),
        fc.nat({ max: 9 }),
        fc.constantFrom<-1 | 1>(-1, 1),
        (ids, i, by) => {
          const moved = moveInRound(ids, i, by);
          expect([...moved].sort()).toEqual([...ids].sort());
          if (i + by >= 0 && i + by < ids.length && i < ids.length) {
            expect(moved[i + by]).toBe(ids[i]);
          } else {
            expect(moved).toEqual(ids);
          }
        },
      ),
    );
  });

  it("an edit writes a delete per asset taken off (first), a create per new one and a position per moved one", () => {
    const rows = [
      row("r1", A[0] as string, 1),
      row("r2", A[1] as string, 2),
      row("r0", "gone", 1, true),
    ];
    expect(listedAssetIds(rows, WO)).toEqual([A[0], A[1]]);
    expect(roundsByWorkOrder(rows)).toEqual(new Map([[WO, [A[0], A[1]]]]));
    const { before, after } = roundWrites(rows, { id: WO, site_id: SITE }, [
      A[1],
      A[2],
    ] as string[]);
    expect(before).toEqual([
      { entity: "work_order_asset", entity_id: "r1", kind: "delete", payload: {} },
    ]);
    expect(after).toEqual([
      { entity: "work_order_asset", entity_id: "r2", kind: "update", payload: { position: 1 } },
      {
        entity: "work_order_asset",
        kind: "create",
        payload: { site_id: SITE, work_order_id: WO, asset_id: A[2], position: 2 },
      },
    ]);
    // nothing changed: nothing written
    expect(roundWrites(rows, { id: WO, site_id: SITE }, [A[0], A[1]] as string[])).toEqual({
      before: [],
      after: [],
    });
  });

  it("a schedule's asset_ids: in the create when set, in the patch only when the list changed, never without a main asset", () => {
    const base = {
      ...emptyPmForm(SITE),
      title: "Round",
      asset_id: A[0] as string,
      start_date: "2027-03-05",
    };
    expect(createPmPayload(base, "UTC").asset_ids).toBeUndefined();
    const round = { ...base, asset_ids: [A[1], A[2], A[0]] as string[] };
    expect(createPmPayload(round, "UTC").asset_ids).toEqual([A[1], A[2]]);
    expect(createPmPayload({ ...round, asset_id: "" }, "UTC").asset_ids).toBeUndefined();
    expect(pmPatchFor(round, { ...round }, "UTC", 1)).toEqual({});
    expect(pmPatchFor(round, { ...round, asset_ids: [A[2], A[1]] as string[] }, "UTC", 1)).toEqual({
      asset_ids: [A[2], A[1]],
    });
    expect(pmPatchFor(round, { ...round, asset_ids: [] }, "UTC", 1)).toEqual({ asset_ids: null });
    const read = formFromSchedule(
      { asset_id: A[0], asset_ids: [A[1]], site_id: SITE },
      null,
      "UTC",
    );
    expect(read.asset_ids).toEqual([A[1]]);
  });
});
