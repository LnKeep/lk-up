// PM that caught nothing on the device (contracts §157): the replica turned into the rule's runs —
// what each kind of finding is (a Fail, a reading out of limits, a work order made from the run in
// each of its three ways, parts issued or reserved), what is not (a retracted answer, a return that
// cancels an issue, a deleted work order, an unrelated link), a sub-assembly's run read on its
// machine, the Done time from the history else `closed_at` — and the table the block exports.

import type { AppendRow, EditableState, WoLinkLine } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import type { DowntimeEvent } from "./downtime.ts";
import {
  type PmQuietSources,
  pmCaughtNothingBlock,
  pmCaughtNothingTable,
  pmRunsOf,
} from "./pm-caught-nothing.ts";
import type { MovementInput } from "./reports.ts";

const DAY = 86_400_000;
const SITE = "SITE1";
const FROM = Date.UTC(2026, 9, 1);
const TO = Date.UTC(2026, 10, 1);
const NOW = Date.UTC(2026, 9, 21, 12);
const PERIOD = { from: FROM, to: TO };
const day = (n: number) => FROM + n * DAY;

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

let seq = 0;
function row(
  entity: string,
  fields: Record<string, unknown>,
  retractedBy: string | null = null,
): AppendRow {
  seq += 1;
  return {
    cls: "row",
    entity,
    entity_id: `row${seq}`,
    op_id: `op${seq}`,
    hlc: `hlc${seq}`,
    actor_id: "a",
    fields,
    retracted_by: retractedBy,
  };
}

const CHECKLIST = {
  version: 1,
  items: [
    { id: "i1", label: "Guards closed", kind: "pass_fail" },
    { id: "t", label: "Temperature", kind: "number", unit: "°C", min: 150, max: 180 },
    { id: "free", label: "Reading", kind: "number", unit: "bar" },
  ],
};

function pmWo(id: string, over: Record<string, unknown> = {}): EditableState {
  return editable("work_order", id, {
    site_id: SITE,
    type: "preventive",
    status: "done",
    title: "Weekly check",
    asset_id: "M1",
    source_pm_id: "S1",
    due_at: day(6),
    closed_at: day(5),
    checklist_snapshot: CHECKLIST,
    ...over,
  });
}

const answer = (wo: string, fields: Record<string, unknown>, retractedBy: string | null = null) =>
  row("checklist_result", { work_order_id: wo, item_id: "i1", ...fields }, retractedBy);

function movement(over: Partial<MovementInput> & { work_order_id: string }): MovementInput {
  seq += 1;
  return {
    id: `mv${seq}`,
    site_id: SITE,
    part_id: "P1",
    delta: -1,
    reason: "consumption",
    unit_cost_at: null,
    at: day(5),
    live: true,
    ...over,
  };
}

function sources(over: Partial<PmQuietSources> = {}): PmQuietSources {
  return {
    workOrders: [],
    transitions: [],
    answers: [],
    links: [],
    movements: [],
    reservations: [],
    assets: [editable("asset", "M1", { kind: "machine", site_id: SITE })],
    events: [],
    site: "",
    ...over,
  };
}

/** The one run `wo1` of a plant with `over`; its facts. */
function factsOf(over: Partial<PmQuietSources>) {
  const wo1 = pmWo("wo1");
  const run = pmRunsOf(sources({ workOrders: [wo1], ...over })).find((r) => r.id === "wo1");
  if (!run) throw new Error("no run");
  return run;
}

describe("what a run found (contracts §157.1)", () => {
  it("a run with nothing on it found nothing", () => {
    expect(factsOf({})).toMatchObject({
      schedule_id: "S1",
      machine_id: "M1",
      due_at: day(6),
      done_at: day(5),
      failed_items: 0,
      made_orders: 0,
      parts: 0,
    });
    // a Pass, a text, a reading inside the limits and one on an item with no limits
    const calm = [
      answer("wo1", { pass: true }),
      answer("wo1", { item_id: "t", value: 160 }),
      answer("wo1", { item_id: "t", value: 150 }),
      answer("wo1", { item_id: "t", value: 180 }),
      answer("wo1", { item_id: "free", value: 9999 }),
    ];
    expect(factsOf({ answers: calm }).failed_items).toBe(0);
  });

  it("a Fail, and a reading outside its item's limits, are failed items; every live row counts", () => {
    const answers = [
      answer("wo1", { pass: false }),
      answer("wo1", { item_id: "t", value: 181 }),
      answer("wo1", { item_id: "t", value: 149.9 }),
      answer("wo1", { item_id: "i1", pass: true }),
    ];
    expect(factsOf({ answers }).failed_items).toBe(3);
  });

  it("a retracted answer, a retract row and another work order's answer are not failed items", () => {
    const answers = [
      answer("wo1", { pass: false }, "retract1"),
      answer("wo1", { retracts: "x", pass: false }),
      answer("other", { pass: false }),
    ];
    expect(factsOf({ answers }).failed_items).toBe(0);
  });

  it("a reading on an item the snapshot does not know is not out of limits", () => {
    expect(
      factsOf({ answers: [answer("wo1", { item_id: "gone", value: 1e9 })] }).failed_items,
    ).toBe(0);
  });

  it("a work order made from the run by source_work_order_id counts, whatever its type; itself and a deleted one do not", () => {
    const made = (id: string, over: Record<string, unknown> = {}) =>
      editable("work_order", id, {
        site_id: SITE,
        type: "corrective",
        status: "open",
        source_work_order_id: "wo1",
        ...over,
      });
    const workOrders = [pmWo("wo1"), made("c1"), made("c2", { type: "preventive" })];
    const run = pmRunsOf(sources({ workOrders })).find((r) => r.id === "wo1");
    expect(run?.made_orders).toBe(2);
    // a work order that points at itself is no child; a deleted one is not in the live list at all
    const odd = pmRunsOf(
      sources({ workOrders: [pmWo("wo1", { source_work_order_id: "wo1" })] }),
    ).find((r) => r.id === "wo1");
    expect(odd?.made_orders).toBe(0);
  });

  it("a parent_of child counts whatever its type; a related link counts only to a corrective, either way round", () => {
    const wo = (id: string, type: string) => editable("work_order", id, { site_id: SITE, type });
    const workOrders = [
      pmWo("wo1"),
      wo("child", "preventive"),
      wo("fix", "corrective"),
      wo("plain", "preventive"),
      wo("fix2", "corrective"),
    ];
    const link = (from: string, to: string, kind: WoLinkLine["kind"]): WoLinkLine => ({
      id: `${from}-${to}`,
      from,
      to,
      kind,
      by: null,
      at: 0,
    });
    const links = [
      link("wo1", "child", "parent_of"),
      link("wo1", "fix", "related"),
      link("fix2", "wo1", "related"),
      link("wo1", "plain", "related"),
      link("plain", "wo1", "duplicate_of"),
      link("wo1", "gone", "parent_of"),
    ];
    const run = pmRunsOf(sources({ workOrders, links })).find((r) => r.id === "wo1");
    // child, fix and fix2; `plain` is not corrective, a duplicate link is not a child, `gone` is not live
    expect(run?.made_orders).toBe(3);
    // as the child of a parent: the run is not the parent, so nothing was made from it
    const asChild = pmRunsOf(
      sources({
        workOrders: [pmWo("wo1"), wo("up", "corrective")],
        links: [link("up", "wo1", "parent_of")],
      }),
    ).find((r) => r.id === "wo1");
    expect(asChild?.made_orders).toBe(0);
  });

  it("parts: an issue counts per part; a full return cancels it; a retracted movement and a receipt do not; a reservation counts", () => {
    expect(factsOf({ movements: [movement({ work_order_id: "wo1" })] }).parts).toBe(1);
    expect(
      factsOf({
        movements: [
          movement({ work_order_id: "wo1", part_id: "P1", delta: -2 }),
          movement({ work_order_id: "wo1", part_id: "P1", delta: -1 }),
          movement({ work_order_id: "wo1", part_id: "P2" }),
        ],
      }).parts,
    ).toBe(2);
    expect(
      factsOf({
        movements: [
          movement({ work_order_id: "wo1", delta: -2 }),
          movement({ work_order_id: "wo1", delta: 2, reason: "return" }),
        ],
      }).parts,
    ).toBe(0);
    expect(
      factsOf({
        movements: [
          movement({ work_order_id: "wo1", live: false }),
          movement({ work_order_id: "wo1", delta: 5, reason: "receipt" }),
          movement({ work_order_id: "other" }),
        ],
      }).parts,
    ).toBe(0);
    const reserved = editable("part_reservation", "res1", {
      work_order_id: "wo1",
      part_id: "P3",
      qty: 1,
    });
    // a reserved and an issued part are counted once each, the same part once
    expect(factsOf({ reservations: [reserved] }).parts).toBe(1);
    expect(
      factsOf({
        reservations: [reserved],
        movements: [movement({ work_order_id: "wo1", part_id: "P3" })],
      }).parts,
    ).toBe(1);
  });
});

describe("the runs of the replica (contracts §157.2)", () => {
  it("only work orders with a schedule are runs; an unfinished one has no Done time", () => {
    const runs = pmRunsOf(
      sources({
        workOrders: [
          pmWo("a"),
          pmWo("b", { status: "in_progress", closed_at: undefined }),
          pmWo("manual", { source_pm_id: undefined }),
        ],
      }),
    );
    expect(runs.map((r) => [r.id, r.done_at])).toEqual([
      ["a", day(5)],
      ["b", null],
    ]);
  });

  it("the Done time is the history's, else closed_at; a finished run with neither is left out", () => {
    const runs = pmRunsOf(
      sources({
        workOrders: [pmWo("a"), pmWo("b"), pmWo("c", { closed_at: undefined })],
        transitions: [
          { work_order_id: "a", to_status: "done", at: day(3) },
          { work_order_id: "a", to_status: "done", at: day(4) },
        ],
      }),
    );
    expect(runs.map((r) => [r.id, r.done_at])).toEqual([
      ["a", day(4)],
      ["b", day(5)],
    ]);
  });

  it("a run on a sub-assembly is its machine's; one without an asset has no machine; the site filter applies", () => {
    const assets = [
      editable("asset", "M1", { kind: "machine", site_id: SITE }),
      editable("asset", "G1", { kind: "sub_assembly", parent_id: "M1", site_id: SITE }),
    ];
    const workOrders = [
      pmWo("a", { asset_id: "G1" }),
      pmWo("b", { asset_id: undefined }),
      pmWo("c", { site_id: "SITE2" }),
    ];
    expect(pmRunsOf(sources({ assets, workOrders })).map((r) => [r.id, r.machine_id])).toEqual([
      ["a", "M1"],
      ["b", null],
      ["c", "M1"],
    ]);
    expect(pmRunsOf(sources({ assets, workOrders, site: SITE })).map((r) => r.id)).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("the block (contracts §157.2–157.4)", () => {
  function plant(over: Partial<PmQuietSources> = {}): PmQuietSources {
    const workOrders = [
      // S1 on M1: three quiet runs; S2 on M2: three runs, one with a Fail
      ...[1, 2, 3].map((n) =>
        pmWo(`s1-${n}`, { source_pm_id: "S1", closed_at: day(n), due_at: day(n + 1) }),
      ),
      ...[1, 2, 3].map((n) =>
        pmWo(`s2-${n}`, {
          source_pm_id: "S2",
          asset_id: "M2",
          closed_at: day(n),
          due_at: day(n + 1),
        }),
      ),
      // S3 on M1: two quiet runs, too few to judge
      ...[4, 5].map((n) =>
        pmWo(`s3-${n}`, { source_pm_id: "S3", closed_at: day(n), due_at: day(n + 1) }),
      ),
    ];
    return sources({
      workOrders,
      answers: [answer("s2-2", { pass: false })],
      assets: [
        editable("asset", "M1", { kind: "machine", site_id: SITE }),
        editable("asset", "M2", { kind: "machine", site_id: SITE }),
      ],
      ...over,
    });
  }
  const stop = (asset: string, n: number, over: Partial<DowntimeEvent> = {}): DowntimeEvent => ({
    id: `d${asset}${n}`,
    site_id: SITE,
    asset_id: asset,
    started_at: day(n),
    ended_at: day(n) + 3_600_000,
    reason: "breakdown",
    reason_def_id: null,
    note: null,
    request_id: null,
    work_order_id: null,
    reported_by: null,
    source: null,
    deleted: false,
    ...over,
  });

  it("lists S1 (quiet), not S2 (a Fail) and counts S3 as not judged; based on the finished runs", () => {
    const block = pmCaughtNothingBlock(plant(), PERIOD, NOW);
    expect(block.schedules.map((s) => [s.schedule_id, s.machine_id, s.runs])).toEqual([
      ["S1", "M1", 3],
    ]);
    expect(block.unjudged).toBe(1);
    expect(block.completeness).toEqual({
      based_on: 8,
      gaps: [{ kind: "not_judged", count: 1 }],
    });
  });

  it("lists a machine with two breakdowns and its PM on time; a stop on its sub-assembly counts with it", () => {
    const assets = [
      editable("asset", "M1", { kind: "machine", site_id: SITE }),
      editable("asset", "M2", { kind: "machine", site_id: SITE }),
      editable("asset", "G2", { kind: "sub_assembly", parent_id: "M2", site_id: SITE }),
    ];
    const events = [
      stop("M2", 8),
      stop("G2", 9),
      stop("M1", 8),
      stop("M2", 10, { reason: "planned" }),
    ];
    const block = pmCaughtNothingBlock(plant({ assets, events }), PERIOD, NOW);
    expect(block.machines).toEqual([{ machine_id: "M2", runs: 3, breakdowns: 2 }]);
    // the quiet schedule on M1 carries M1's own breakdowns
    expect(block.schedules[0]?.breakdowns).toBe(1);
  });

  it("the table: quiet schedules under their machine, then the machines; the words and the numbers", () => {
    const events = [stop("M2", 8), stop("M2", 9)];
    const block = pmCaughtNothingBlock(plant({ events }), PERIOD, NOW);
    const table = pmCaughtNothingTable(
      block,
      (id) => ({ M1: "A-1 · Press", M2: "A-2 · Mixer" })[id] ?? id,
      (id) => ({ S1: "Weekly press check" })[id] ?? id,
      {
        headers: {
          machine: "Machine",
          schedule: "Schedule",
          suggestion: "Suggestion",
          runs: "PM runs",
          breakdowns: "Breakdowns",
        },
        lengthen: "Lengthen it",
        checklist: "Check the checklist",
      },
    );
    expect(table.columns).toEqual(["Machine", "Schedule", "Suggestion", "PM runs", "Breakdowns"]);
    expect(table.rows).toEqual([
      ["A-1 · Press", "Weekly press check", "Lengthen it", "3", "0"],
      ["A-2 · Mixer", "", "Check the checklist", "3", "2"],
    ]);
  });

  it("nothing at all: an empty table and an empty note", () => {
    const block = pmCaughtNothingBlock(sources(), PERIOD, NOW);
    expect(block.schedules).toEqual([]);
    expect(block.machines).toEqual([]);
    expect(block.completeness).toEqual({ based_on: 0, gaps: [] });
  });
});
