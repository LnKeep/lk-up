// Contracts §91.1: the report builder's filters commute. Every dataset filters with one function
// over its rows (the list's own for work orders, PM, requests and assets; `filters.ts` for stops,
// movements and labour) and every filter key is one more condition: the whole query lets through
// exactly what the keys let through one at a time, in any order. A property over random rows and
// queries of each spec (closed sets, `me`, subtrees, periods, `none`).

import {
  ASSET_STATUSES,
  MOVEMENT_REASONS,
  PRIORITIES,
  REQUEST_STATUSES,
  WO_STATUSES,
  WO_TYPES,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AssetRow, LocationRow } from "../asset-tree.ts";
import { type ListQuery, normalizeQuery, type QuerySpec } from "../list-query.ts";
import { ASSET_LIST_SPEC, filterAssets } from "../lists/assets.tsx";
import { placeIndex } from "../lists/places.ts";
import { filterSchedules, PM_LIST_SPEC, type PmListRow } from "../lists/pm.tsx";
import { filterRequests, REQUEST_LIST_SPEC, type RequestListRow } from "../lists/requests.tsx";
import { filterWorkOrders, WO_LIST_SPEC, type WoListRow } from "../lists/work-orders.tsx";
import {
  DOWNTIME_REPORT_SPEC,
  type DowntimeReportRow,
  filterDowntimeRows,
  filterLabourRows,
  filterMovementRows,
  LABOUR_REPORT_SPEC,
  type LabourReportRow,
  MOVEMENT_REPORT_SPEC,
  type MovementReportRow,
} from "./filters.ts";

const NOW = Date.UTC(2026, 8, 27, 17);
const DAY = 86_400_000;
const SITES = ["S1", "S2"];
const ME = "PME";
const PEOPLE = [ME, "P2", "P3"];

// a small plant: a line with a machine and its parts, a second hall
const LOCATIONS: LocationRow[] = [
  { id: "L1", site_id: "S1", parent_id: null, name: "Hall 1", code: null },
  { id: "L2", site_id: "S1", parent_id: "L1", name: "Line 2", code: null },
  { id: "L3", site_id: "S2", parent_id: null, name: "Hall 3", code: null },
];
const asset = (
  id: string,
  site: string,
  location: string | null,
  parent: string | null,
): AssetRow => ({
  id,
  site_id: site,
  location_id: location,
  parent_id: parent,
  name: id,
  code: null,
  kind: parent ? "sub_assembly" : "machine",
  status: "operational",
  criticality: null,
  manufacturer: null,
  model: null,
  serial: null,
  photo_blob_sha: null,
  category_id: null,
});
const ASSETS: AssetRow[] = [
  asset("A1", "S1", "L2", null),
  asset("A2", "S1", null, "A1"),
  asset("A3", "S1", "L1", null),
  asset("A4", "S2", "L3", null),
];
const PLACES = placeIndex(ASSETS, LOCATIONS);
const ASSET_IDS = ASSETS.map((a) => a.id);

const arbSite = fc.constantFrom(...SITES);
const arbAsset = fc.option(fc.constantFrom(...ASSET_IDS), { nil: null });
const arbPerson = fc.option(fc.constantFrom(...PEOPLE), { nil: null });
const arbTime = fc.integer({ min: NOW - 400 * DAY, max: NOW + 60 * DAY });
const arbCat = fc.option(fc.constantFrom("C1", "C2"), { nil: null });
const arbTeam = fc.option(fc.constantFrom("T1", "T2"), { nil: null });

/** A query of the spec: for each filter maybe some values (free ones from `pool`), normalized. */
function arbQuery(
  spec: QuerySpec,
  pool: Record<string, readonly string[]>,
): fc.Arbitrary<ListQuery> {
  const parts = spec.filters.map((f) => {
    const values = f.values ?? pool[f.key] ?? ["x"];
    return fc.option(fc.subarray([...values], { minLength: 1 }), { nil: undefined });
  });
  return fc.tuple(...parts).map((chosen) => {
    const filters: Record<string, string[]> = {};
    spec.filters.forEach((f, i) => {
      const v = chosen[i];
      if (v) filters[f.key] = v;
    });
    return normalizeQuery({ filters, sort: null, q: "" }, spec);
  });
}

/**
 * `filter(rows, query)` equals filtering by one key at a time in the permuted order — and by
 * every key in reverse — the same rows in the same order.
 */
function commutes<Row>(
  rows: readonly Row[],
  query: ListQuery,
  filter: (rows: readonly Row[], query: ListQuery) => Row[],
  order: readonly number[],
): void {
  const keys = Object.keys(query.filters);
  const all = filter(rows, query);
  const one = (rs: readonly Row[], key: string) =>
    filter(rs, { ...query, filters: { [key]: query.filters[key] ?? [] } });
  const permuted = order.map((i) => keys[i % Math.max(1, keys.length)]).filter(Boolean) as string[];
  const seq = [...new Set([...permuted, ...keys])];
  const stepwise = seq.reduce<readonly Row[]>((rs, key) => one(rs, key), rows);
  const reversed = [...keys].reverse().reduce<readonly Row[]>((rs, key) => one(rs, key), rows);
  expect(stepwise).toEqual(all);
  expect(reversed).toEqual(all);
}

const arbOrder = fc.array(fc.nat({ max: 20 }), { maxLength: 12 });
const RUNS = { numRuns: 300 };

describe("the builder's filters commute (contracts §91.1)", () => {
  it("work orders: the list's own filters", () => {
    const arbRow: fc.Arbitrary<WoListRow> = fc
      .record({
        id: fc.uuid(),
        status: fc.constantFrom(...WO_STATUSES),
        priority: fc.constantFrom(...PRIORITIES),
        type: fc.constantFrom(...WO_TYPES),
        siteId: arbSite,
        assetId: arbAsset,
        assigneeId: arbPerson,
        categoryId: arbCat,
        teamId: arbTeam,
        templateId: fc.option(fc.constantFrom("TP1"), { nil: null }),
        waitingApproval: fc.boolean(),
        pmId: fc.option(fc.constantFrom("PM1", "PM2"), { nil: null }),
        due: fc.option(arbTime, { nil: null }),
        created: arbTime,
        title: fc.constantFrom("Pump leak", "Belt"),
      })
      .map((r) => ({
        ...r,
        number: null,
        numberKey: "",
        assetLabel: r.assetId ?? "",
        assigneeName: "",
        teamName: "",
        holdLabel: "",
        updated: r.created,
      }));
    const pool = {
      assignee: ["me", "unassigned", ...PEOPLE],
      asset: ASSET_IDS,
      location: ["L1", "L2", "L3"],
      category: ["C1", "C2", "none"],
      team: ["mine", "none", "T1", "T2"],
      template: ["none", "TP1"],
      created: ["7d", "30d", "365d", "2026-01-01..2026-06-30"],
      pm: ["any", "none", "PM1"],
    };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(WO_LIST_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = {
            personId: ME,
            now: NOW,
            zoneOf: () => "America/Los_Angeles",
            places: PLACES,
            myTeams: new Set(["T1"]),
          };
          commutes(rows, q, (rs, qq) => filterWorkOrders(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("PM schedules: the list's own filters", () => {
    const arbRow: fc.Arbitrary<PmListRow> = fc
      .record({
        id: fc.uuid(),
        siteId: arbSite,
        assetId: arbAsset,
        assigneeId: arbPerson,
        due: fc.option(arbTime, { nil: null }),
        active: fc.boolean(),
        mode: fc.constantFrom("fixed", "floating", "meter"),
      })
      .map((r) => ({
        ...r,
        title: "PM",
        asset: null,
        count: 1,
        unit: "month" as const,
        mode: r.mode as PmListRow["mode"],
        zone: "UTC",
        assignee: null,
        meter: null,
      }));
    const pool = { asset: ASSET_IDS, assignee: ["me", "unassigned", ...PEOPLE] };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(PM_LIST_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = { personId: ME, now: NOW, places: PLACES };
          commutes(rows, q, (rs, qq) => filterSchedules(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("requests: the list's own filters", () => {
    const arbRow: fc.Arbitrary<RequestListRow> = fc
      .record({
        id: fc.uuid(),
        status: fc.constantFrom(...REQUEST_STATUSES),
        priority: fc.constantFrom(...PRIORITIES),
        siteId: arbSite,
        assetId: arbAsset,
        locationId: fc.option(fc.constantFrom("L1", "L2", "L3"), { nil: null }),
        reporterId: arbPerson,
        created: arbTime,
      })
      .map((r) => ({ ...r, number: null, numberKey: "", title: "", where: "", reporterName: "" }));
    const pool = {
      asset: ASSET_IDS,
      location: ["L1", "L2", "L3"],
      reporter: ["me", "anonymous", ...PEOPLE],
      created: ["7d", "90d", "2026-03-01..2026-09-30"],
    };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(REQUEST_LIST_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = { personId: ME, now: NOW, zoneOf: () => "UTC", places: PLACES };
          commutes(rows, q, (rs, qq) => filterRequests(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("assets: the list's own filters", () => {
    const arbRow: fc.Arbitrary<AssetRow> = fc
      .record({
        base: fc.constantFrom(...ASSETS),
        status: fc.constantFrom(...ASSET_STATUSES),
        category_id: arbCat,
        warranty_until: fc.option(arbTime, { nil: null }),
      })
      .map(({ base, ...r }) => ({ ...base, ...r }));
    const pool = { category: ["C1", "C2", "none"], location: ["L1", "L2", "L3"] };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(ASSET_LIST_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          commutes(rows, q, (rs, qq) => filterAssets(rs, qq, PLACES, NOW), order);
        },
      ),
      RUNS,
    );
  });

  it("stops: asset, location, reason, state, reporter", () => {
    const arbRow: fc.Arbitrary<DowntimeReportRow> = fc.record({
      id: fc.uuid(),
      siteId: arbSite,
      assetId: fc.constantFrom(...ASSET_IDS),
      reasonKey: fc.constantFrom("breakdown", "planned", "other", "01DEFMOULD0000000000000000"),
      ongoing: fc.boolean(),
      reporterId: arbPerson,
    });
    const pool = {
      asset: ASSET_IDS,
      location: ["L1", "L2", "L3"],
      reason: ["breakdown", "planned", "01DEFMOULD0000000000000000"],
      reporter: ["me", "anonymous", ...PEOPLE],
    };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(DOWNTIME_REPORT_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = { personId: ME, places: PLACES };
          commutes(rows, q, (rs, qq) => filterDowntimeRows(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("movements: part, reason, the work order's asset, who recorded it", () => {
    const arbRow: fc.Arbitrary<MovementReportRow> = fc.record({
      id: fc.uuid(),
      siteId: arbSite,
      partId: fc.constantFrom("PA", "PB"),
      reason: fc.constantFrom(...MOVEMENT_REASONS),
      assetId: arbAsset,
      by: arbPerson,
    });
    const pool = { part: ["PA", "PB"], asset: ASSET_IDS, person: ["me", ...PEOPLE] };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(MOVEMENT_REPORT_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = { personId: ME, places: PLACES };
          commutes(rows, q, (rs, qq) => filterMovementRows(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("labour: person, the work order's asset, type, team", () => {
    const arbRow: fc.Arbitrary<LabourReportRow> = fc.record({
      id: fc.uuid(),
      siteId: arbSite,
      personId: fc.constantFrom(...PEOPLE),
      assetId: arbAsset,
      type: fc.constantFrom(...WO_TYPES),
      teamId: arbTeam,
    });
    const pool = { person: ["me", ...PEOPLE], asset: ASSET_IDS, team: ["none", "T1", "T2"] };
    fc.assert(
      fc.property(
        fc.array(arbRow, { maxLength: 30 }),
        arbQuery(LABOUR_REPORT_SPEC, pool),
        arbOrder,
        (rows, q, order) => {
          const ctx = { personId: ME, places: PLACES };
          commutes(rows, q, (rs, qq) => filterLabourRows(rs, qq, ctx), order);
        },
      ),
      RUNS,
    );
  });

  it("fixtures: a subtree, me, none and a state", () => {
    const rows: DowntimeReportRow[] = [
      {
        id: "d1",
        siteId: "S1",
        assetId: "A2",
        reasonKey: "breakdown",
        ongoing: true,
        reporterId: ME,
      },
      {
        id: "d2",
        siteId: "S1",
        assetId: "A3",
        reasonKey: "planned",
        ongoing: false,
        reporterId: "P2",
      },
      {
        id: "d3",
        siteId: "S2",
        assetId: "A4",
        reasonKey: "breakdown",
        ongoing: false,
        reporterId: null,
      },
    ];
    const q = (filters: Record<string, string[]>) =>
      normalizeQuery({ filters, sort: null, q: "" }, DOWNTIME_REPORT_SPEC);
    const ids = (filters: Record<string, string[]>) =>
      filterDowntimeRows(rows, q(filters), { personId: ME, places: PLACES }).map((r) => r.id);
    // A1 and its parts (A2); the line L2 holds A1 and A2; Hall 1 holds the line
    expect(ids({ asset: ["A1"] })).toEqual(["d1"]);
    expect(ids({ location: ["L1"] })).toEqual(["d1", "d2"]);
    expect(ids({ reporter: ["me"] })).toEqual(["d1"]);
    expect(ids({ reporter: ["anonymous"] })).toEqual(["d3"]);
    expect(ids({ state: ["ended"], reason: ["breakdown"] })).toEqual(["d3"]);
    const labour: LabourReportRow[] = [
      { id: "l1", siteId: "S1", personId: ME, assetId: "A1", type: "corrective", teamId: null },
      { id: "l2", siteId: "S1", personId: "P2", assetId: null, type: "preventive", teamId: "T1" },
    ];
    const lq = normalizeQuery(
      { filters: { team: ["none"] }, sort: null, q: "" },
      LABOUR_REPORT_SPEC,
    );
    expect(filterLabourRows(labour, lq, { personId: ME, places: PLACES }).map((r) => r.id)).toEqual(
      ["l1"],
    );
  });
});
