// «Same as last time» on the device (contracts §154): the replica's work orders moved to their
// machine for the rule, what the earlier work order used (net of returns, only what the new work
// order's site can reserve), what the button copies, and the rows that ride with the new work
// order — the `related` link first, then the reservations.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import type { MovementRow } from "./parts.tsx";
import {
  deviceRepeats,
  machineHistory,
  machineOfAsset,
  repeatCopyOf,
  repeatPartLines,
  repeatPayload,
  repeatRiders,
} from "./repeat.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 21, 12);
const SITE = "01JSITE0000000000000000001";
const OTHER_SITE = "01JSITE0000000000000000002";

function state(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

const asset = (id: string, kind: string, parent: string | null = null) =>
  state("asset", id, { kind, parent_id: parent, site_id: SITE });

function done(id: string, assetId: string, daysAgo: number, code: string | null = null) {
  return state("work_order", id, {
    asset_id: assetId,
    type: "corrective",
    status: "done",
    site_id: SITE,
    closed_at: NOW - daysAgo * DAY,
    problem_code_id: code,
  });
}

function movement(partial: Partial<MovementRow> & { id: string }): MovementRow {
  return {
    site_id: SITE,
    part_id: "P1",
    storeroom_id: "R1",
    delta: -1,
    reason: "consumption",
    work_order_id: "WO-OLD",
    note: null,
    unit_cost_at: null,
    by: "x",
    at: NOW,
    retracts: null,
    retracted_by: null,
    ...partial,
  };
}

const SCOPE = {
  siteId: SITE,
  parts: [
    { id: "P1", site_id: SITE },
    { id: "P2", site_id: null },
    { id: "P3", site_id: OTHER_SITE },
  ],
  storerooms: [
    { id: "R1", site_id: SITE },
    { id: "R2", site_id: OTHER_SITE },
    { id: "R3", site_id: SITE },
  ],
};

describe("machine history (contracts §154.1)", () => {
  const tree = [
    asset("M", "machine"),
    asset("G", "sub_assembly", "M"),
    asset("POS", "position", "G"),
    asset("N", "machine"),
  ];

  it("moves a part's work order to its machine, so a gearbox fix answers for the machine", () => {
    const history = machineHistory([done("a", "POS", 3), done("b", "N", 3)], tree, null);
    expect(history.map((w) => [w.id, w.asset_id])).toEqual([
      ["a", "M"],
      ["b", "N"],
    ]);
    expect(machineOfAsset("POS", tree)).toBe("M");
    expect(machineOfAsset("N", tree)).toBe("N");
    expect(machineOfAsset("unknown", tree)).toBe("unknown");
  });

  it("counts repeats of a machine card with its parts, and of a part card on its own", () => {
    const wos = [
      done("a", "M", 80, "BRD"),
      done("b", "POS", 40, "BRD"),
      done("c", "G", 10, "BRD"),
      done("d", "N", 10, "BRD"),
    ];
    const period = { from: NOW - 90 * DAY, to: NOW + DAY };
    expect(deviceRepeats(wos, tree, "M", period, NOW)).toBe(2);
    expect(deviceRepeats(wos, tree, "POS", period, NOW)).toBe(0);
    expect(deviceRepeats(wos, tree, null, period, NOW)).toBe(2);
  });
});

describe("the parts of the earlier work order (contracts §154.2)", () => {
  it("is the net issued per part and storeroom: returns come off, retracted rows do not count", () => {
    const rows = [
      movement({ id: "1", part_id: "P1", delta: -3 }),
      movement({ id: "2", part_id: "P1", delta: 1, reason: "return" }),
      movement({ id: "3", part_id: "P1", delta: -5, retracted_by: "x" }),
      movement({ id: "4", part_id: "P1", delta: 5, retracts: "3" }),
      movement({ id: "5", part_id: "P2", storeroom_id: "R3", delta: -0.5 }),
      movement({ id: "6", part_id: "P2", storeroom_id: "R3", delta: -0.25 }),
    ];
    expect(repeatPartLines("WO-OLD", rows, SCOPE)).toEqual([
      { part_id: "P1", storeroom_id: "R1", qty: 2 },
      { part_id: "P2", storeroom_id: "R3", qty: 0.75 },
    ]);
  });

  it("leaves out other work orders, receipts, fully returned lines and what the site cannot reserve", () => {
    const rows = [
      movement({ id: "1", work_order_id: "WO-OTHER", delta: -2 }),
      movement({ id: "2", reason: "receipt", delta: 4 }),
      movement({ id: "3", part_id: "P2", delta: -1 }),
      movement({ id: "4", part_id: "P2", delta: 1, reason: "return" }),
      movement({ id: "5", part_id: "P3", delta: -1 }), // a part of another site
      movement({ id: "6", part_id: "P1", storeroom_id: "R2", delta: -1 }), // a storeroom of another site
      movement({ id: "7", part_id: "GONE", delta: -1 }),
      movement({ id: "8", part_id: "P1", storeroom_id: "R1", delta: -4 }),
    ];
    expect(repeatPartLines("WO-OLD", rows, SCOPE)).toEqual([
      { part_id: "P1", storeroom_id: "R1", qty: 4 },
    ]);
    expect(repeatPartLines("WO-NONE", rows, SCOPE)).toEqual([]);
  });
});

describe("the copy and what rides with the new work order (contracts §154.2)", () => {
  const earlier = state("work_order", "WO-OLD", {
    number: "WO-12",
    problem_code_id: "C-BRD",
    cause_code_id: "C-WEA",
    action_code_id: "C-REP",
    cause: "Belt worn",
    action: "Replaced the belt",
    estimate_min: 90,
    title: "Belt slipping",
    description: "Slips under load",
  });

  it("takes codes, cause, estimate and parts, and neither title, description nor action", () => {
    const copy = repeatCopyOf(earlier, "M", [{ part_id: "P1", storeroom_id: "R1", qty: 2 }]);
    expect(copy).toEqual({
      earlier_id: "WO-OLD",
      number: "WO-12",
      asset_id: "M",
      problem_code_id: "C-BRD",
      cause_code_id: "C-WEA",
      cause: "Belt worn",
      estimate_min: 90,
      parts: [{ part_id: "P1", storeroom_id: "R1", qty: 2 }],
    });
    expect(repeatPayload(copy)).toEqual({
      problem_code_id: "C-BRD",
      cause_code_id: "C-WEA",
      cause: "Belt worn",
    });
  });

  it("copies only what the earlier work order had", () => {
    const bare = state("work_order", "WO-B", { title: "x" });
    const copy = repeatCopyOf(bare, "M", []);
    expect(copy).toMatchObject({
      number: null,
      problem_code_id: null,
      cause_code_id: null,
      cause: null,
      estimate_min: null,
      parts: [],
    });
    expect(repeatPayload(copy)).toEqual({});
  });

  it("rides as the related link from the new work order, then one reservation per part line", () => {
    const copy = repeatCopyOf(earlier, "M", [
      { part_id: "P1", storeroom_id: "R1", qty: 2 },
      { part_id: "P2", storeroom_id: "R3", qty: 0.75 },
    ]);
    expect(repeatRiders({ newId: "NEW", siteId: SITE, copy })).toEqual([
      {
        entity: "wo_link",
        kind: "append",
        payload: { from_id: "NEW", to_id: "WO-OLD", kind: "related", site_id: SITE },
      },
      {
        entity: "part_reservation",
        kind: "create",
        payload: {
          site_id: SITE,
          work_order_id: "NEW",
          part_id: "P1",
          storeroom_id: "R1",
          qty: 2,
        },
      },
      {
        entity: "part_reservation",
        kind: "create",
        payload: {
          site_id: SITE,
          work_order_id: "NEW",
          part_id: "P2",
          storeroom_id: "R3",
          qty: 0.75,
        },
      },
    ]);
  });
});
