// Each list's filter and sort functions (contracts §56): work orders (status, priority, type,
// assignee with me / unassigned, asset with its children, location subtree, category, due
// buckets, created in a period, from a PM schedule, search), requests, assets, parts and PM
// schedules; the default orders stay those of contracts §19, §22 and §24.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import type { AssetRow, LocationRow } from "../asset-tree.ts";
import {
  EMPTY_QUERY,
  type ListQuery,
  parseListQuery,
  type QuerySpec,
  serializeListQuery,
} from "../list-query.ts";
import type { PartRow } from "../parts.tsx";
import { endOfDayMs } from "../wo-form.ts";
import { ASSET_LIST_SPEC, filterAssets, sortAssets } from "./assets.tsx";
import { addDays, DAY_MS, dayBounds, parsePeriod, weekdayOf } from "./dates.ts";
import {
  filterParts,
  PART_LIST_SPEC,
  type PartFilterInputs,
  sortParts,
  staleDaysOf,
} from "./parts.tsx";
import { assetOptions, locationOptions, placeIndex } from "./places.ts";
import { filterSchedules, PM_LIST_SPEC, type PmListRow, sortSchedules } from "./pm.tsx";
import {
  filterRequests,
  REQUEST_LIST_SPEC,
  type RequestListRow,
  sortRequests,
} from "./requests.tsx";
import {
  filterWorkOrders,
  naturalKey,
  sortWorkOrders,
  WO_LIST_SPEC,
  type WoListRow,
  woListRow,
} from "./work-orders.tsx";

const SITE = "S1";
const ZONE = "America/Los_Angeles";
// Wednesday 2026-09-30, 10:00 in Los Angeles.
const NOW = Date.parse("2026-09-30T17:00:00Z");
const ME = "P-ME";

function asset(id: string, extra: Partial<AssetRow> = {}): AssetRow {
  return {
    id,
    site_id: SITE,
    location_id: null,
    parent_id: null,
    name: id,
    code: null,
    kind: "machine",
    status: "operational",
    criticality: null,
    manufacturer: null,
    model: null,
    serial: null,
    photo_blob_sha: null,
    category_id: null,
    ...extra,
  };
}

function location(id: string, name: string, parent_id: string | null = null): LocationRow {
  return { id, site_id: SITE, parent_id, name, code: null };
}

// Hall → Line 2 → Cell A; Press (in Line 2) → Motor → Bearing; Wrapper (in the hall); Loose.
const LOCATIONS = [
  location("Hall", "Hall 1"),
  location("Line2", "Line 2", "Hall"),
  location("CellA", "Cell A", "Line2"),
];
const ASSETS = [
  asset("Press", { location_id: "Line2", code: "A-2" }),
  asset("Motor", { parent_id: "Press", code: "A-10" }),
  asset("Bearing", { parent_id: "Motor", code: "A-3", status: "down" }),
  asset("Wrapper", { location_id: "Hall", code: "B-1", category_id: "C-PACK", serial: "SN-44" }),
  asset("Loose", { status: "down" }),
];
const places = placeIndex(ASSETS, LOCATIONS);

function q(spec: QuerySpec, search: string): ListQuery {
  return parseListQuery(search, spec);
}

function wo(id: string, extra: Partial<WoListRow> = {}): WoListRow {
  return {
    id,
    number: `WO-${id}`,
    numberKey: naturalKey(`WO-${id}`),
    title: `Job ${id}`,
    status: "open",
    priority: "medium",
    type: "corrective",
    siteId: SITE,
    assetId: null,
    assetLabel: "",
    assigneeId: null,
    assigneeName: "",
    categoryId: null,
    teamId: null,
    teamName: "",
    pmId: null,
    due: null,
    created: NOW - DAY_MS,
    updated: NOW - DAY_MS,
    ...extra,
  };
}

const woCtx = { personId: ME, now: NOW, zoneOf: () => ZONE, places };
const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);

describe("dates (contracts §56)", () => {
  it("days, weekdays, periods and the buckets of today and this week on the site's calendar", () => {
    expect(addDays("2026-09-30", 1)).toBe("2026-10-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(weekdayOf("2026-09-28")).toBe(0); // Monday
    expect(weekdayOf("2026-10-04")).toBe(6); // Sunday
    expect(parsePeriod("30d")).toEqual({ kind: "last", days: 30 });
    expect(parsePeriod("0d")).toBeNull();
    expect(parsePeriod("2026-09-01..")).toEqual({ kind: "range", from: "2026-09-01", to: null });
    expect(parsePeriod("..")).toBeNull();
    expect(parsePeriod("soon")).toBeNull();
    const b = dayBounds(NOW, ZONE);
    expect(b.todayEnd).toBe(endOfDayMs("2026-09-30", ZONE));
    expect(b.todayStart).toBe((endOfDayMs("2026-09-29", ZONE) ?? 0) + 1);
    expect(b.weekStart).toBe((endOfDayMs("2026-09-27", ZONE) ?? 0) + 1);
    expect(b.weekEnd).toBe(endOfDayMs("2026-10-04", ZONE));
    expect(b.next7End).toBe(endOfDayMs("2026-10-07", ZONE));
  });
});

describe("places (contracts §56)", () => {
  it("an asset's subtree, a location's subtree and where an asset stands", () => {
    expect([...places.assetSet(["Press"])].sort()).toEqual(["Bearing", "Motor", "Press"]);
    expect([...places.assetSet(["Motor", "Wrapper"])].sort()).toEqual([
      "Bearing",
      "Motor",
      "Wrapper",
    ]);
    expect([...places.locationSet(["Line2"])].sort()).toEqual(["CellA", "Line2"]);
    expect(places.locationOfAsset("Bearing")).toBe("Line2"); // up the chain to the Press
    expect(places.locationName("Line2")).toBe("Line 2");
    expect(places.locationOfAsset("Loose")).toBeNull();
    expect(places.assetLabel("Press")).toBe("A-2 · Press");
    expect(places.assetLabel("gone")).toBe("");
  });

  it("pick lists in tree order with their depth", () => {
    const sites = [{ id: SITE, name: "Plant", code: null }];
    expect(assetOptions(sites, ASSETS).map((o) => [o.value, o.depth])).toEqual([
      ["Press", 0],
      ["Motor", 1],
      ["Bearing", 2],
      ["Wrapper", 0],
      ["Loose", 0],
    ]);
    expect(locationOptions(sites, LOCATIONS).map((o) => [o.value, o.depth])).toEqual([
      ["Hall", 0],
      ["Line2", 1],
      ["CellA", 2],
    ]);
  });
});

describe("work orders (contracts §56)", () => {
  const today = endOfDayMs("2026-09-30", ZONE) ?? 0;
  const rows = [
    wo("1", { status: "open", priority: "high", assetId: "Bearing", assigneeId: ME, due: today }),
    wo("2", {
      status: "in_progress",
      priority: "critical",
      assetId: "Press",
      due: NOW - DAY_MS,
      type: "preventive",
      pmId: "PM-1",
    }),
    wo("3", { status: "done", priority: "high", assetId: "Wrapper", due: NOW - DAY_MS }),
    wo("4", { status: "on_hold", priority: "low", assigneeId: "P-OTHER", categoryId: "C-EL" }),
    wo("10", {
      status: "closed",
      priority: "critical",
      created: NOW - 40 * DAY_MS,
      due: endOfDayMs("2026-10-03", ZONE),
      title: "Replace belt",
      assetLabel: "A-2 · Press",
    }),
  ];

  it("filters by status, priority and type (several values each)", () => {
    const f = (s: string) => ids(filterWorkOrders(rows, q(WO_LIST_SPEC, s), woCtx));
    expect(f("status=open,in_progress")).toEqual(["1", "2"]);
    expect(f("status=open,in_progress&priority=high")).toEqual(["1"]);
    expect(f("type=preventive")).toEqual(["2"]);
    expect(f("")).toEqual(["1", "2", "3", "4", "10"]);
  });

  it("assignee: me resolves to the signed-in person, unassigned is no assignee", () => {
    const f = (s: string) => ids(filterWorkOrders(rows, q(WO_LIST_SPEC, s), woCtx));
    expect(f("assignee=me")).toEqual(["1"]);
    expect(f("assignee=unassigned")).toEqual(["2", "3", "10"]);
    expect(f("assignee=P-OTHER,me")).toEqual(["1", "4"]);
  });

  it("asset takes its children; location takes its subtree through where the asset stands", () => {
    const f = (s: string) => ids(filterWorkOrders(rows, q(WO_LIST_SPEC, s), woCtx));
    expect(f("asset=Press")).toEqual(["1", "2"]); // the bearing sits in the press
    expect(f("asset=Motor")).toEqual(["1"]);
    expect(f("location=Line2")).toEqual(["1", "2"]);
    expect(f("location=Hall")).toEqual(["1", "2", "3"]);
    expect(f("location=CellA")).toEqual([]);
  });

  it("category, due buckets, created in a period, from a PM schedule, search", () => {
    const f = (s: string) => ids(filterWorkOrders(rows, q(WO_LIST_SPEC, s), woCtx));
    expect(f("category=C-EL")).toEqual(["4"]);
    // Overdue counts open work only: the done one past its date is not overdue.
    expect(f("due=overdue")).toEqual(["2"]);
    expect(f("due=today")).toEqual(["1"]);
    expect(f("due=week")).toEqual(["1", "2", "3", "10"]); // Monday 28.09 to Sunday 04.10
    expect(f("due=none")).toEqual(["4"]);
    expect(f("created=30d")).toEqual(["1", "2", "3", "4"]);
    expect(f("created=..2026-08-31")).toEqual(["10"]);
    expect(f("created=2026-09-29..2026-09-29")).toEqual(["1", "2", "3", "4"]);
    expect(f("pm=any")).toEqual(["2"]);
    expect(f("pm=none")).toEqual(["1", "3", "4", "10"]);
    expect(f("pm=PM-1")).toEqual(["2"]);
    expect(f("q=belt")).toEqual(["10"]);
    expect(f("q=wo-10")).toEqual(["10"]);
    expect(f("q=a-2%20press")).toEqual(["10"]); // the asset label, every word
  });

  it("team (contracts §69.4): a team, no team, my teams — saved in the query like any filter", () => {
    const teamed = [
      ...rows.slice(0, 2).map((r) => ({ ...r, teamId: "T-MECH", teamName: "Mechanics" })),
      ...rows.slice(2, 3).map((r) => ({ ...r, teamId: "T-ELEC", teamName: "Electricians" })),
      ...rows.slice(3),
    ];
    const f = (s: string, myTeams: ReadonlySet<string> = new Set(["T-ELEC"])) =>
      ids(filterWorkOrders(teamed, q(WO_LIST_SPEC, s), { ...woCtx, myTeams }));
    expect(f("team=T-MECH")).toEqual(["1", "2"]);
    expect(f("team=none")).toEqual(["4", "10"]);
    expect(f("team=mine")).toEqual(["3"]);
    expect(f("team=mine", new Set())).toEqual([]);
    expect(f("team=mine,none")).toEqual(["3", "4", "10"]);
    expect(f("team=T-MECH&status=open")).toEqual(["1"]);
    // the query round-trips through a saved view's text
    const query = q(WO_LIST_SPEC, "team=T-ELEC,mine&sort=due");
    expect(serializeListQuery(query, WO_LIST_SPEC)).toBe("team=T-ELEC,mine&sort=due");
  });

  it("fix (contracts §169.5): quick fixes only — the mark of the row, saved in the query", () => {
    const marked = rows.map((r) => (["3", "10"].includes(r.id) ? { ...r, quickFix: true } : r));
    const f = (s: string) => ids(filterWorkOrders(marked, q(WO_LIST_SPEC, s), woCtx));
    expect(f("fix=quick")).toEqual(["3", "10"]);
    expect(f("fix=quick&status=done")).toEqual(["3"]);
    expect(f("")).toEqual(["1", "2", "3", "4", "10"]);
    // a row from the state reads the stored mark (true, or 1 from the database)
    const state = (fields: Record<string, unknown>) =>
      ({
        cls: "editable",
        entity: "work_order",
        entity_id: "W",
        fields,
      }) as unknown as EditableState;
    const lookups = { assetLabel: () => "", personName: () => "" };
    expect(woListRow(state({ quick_fix: true }), lookups).quickFix).toBe(true);
    expect(woListRow(state({ quick_fix: 1 }), lookups).quickFix).toBe(true);
    expect(woListRow(state({}), lookups).quickFix).toBe(false);
    const query = q(WO_LIST_SPEC, "fix=quick&sort=due");
    expect(serializeListQuery(query, WO_LIST_SPEC)).toBe("fix=quick&sort=due");
  });

  it("template (contracts §77.4): a template or none — saved in the query like any filter", () => {
    const made = [
      ...rows.slice(0, 2).map((r) => ({ ...r, templateId: "TPL-BELT" })),
      ...rows.slice(2, 3).map((r) => ({ ...r, templateId: "TPL-LUBE" })),
      ...rows.slice(3),
    ];
    const f = (s: string) => ids(filterWorkOrders(made, q(WO_LIST_SPEC, s), woCtx));
    expect(f("template=TPL-BELT")).toEqual(["1", "2"]);
    expect(f("template=none")).toEqual(["4", "10"]);
    expect(f("template=TPL-LUBE,none")).toEqual(["3", "4", "10"]);
    expect(f("template=TPL-BELT&status=open")).toEqual(["1"]);
    const query = q(WO_LIST_SPEC, "template=TPL-LUBE&sort=due");
    expect(serializeListQuery(query, WO_LIST_SPEC)).toBe("template=TPL-LUBE&sort=due");
  });

  it("sorts: the status-group order by default, then due, priority, created, updated, number", () => {
    expect(ids(sortWorkOrders(rows, null))).toEqual(["2", "1", "4", "3", "10"]);
    expect(ids(sortWorkOrders(rows, { key: "due", dir: "asc" }))).toEqual([
      "2",
      "3",
      "1",
      "10",
      "4", // no date: last whatever the direction
    ]);
    expect(ids(sortWorkOrders(rows, { key: "due", dir: "desc" }))).toEqual([
      "10",
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(ids(sortWorkOrders(rows, { key: "priority", dir: "desc" }))).toEqual([
      "2",
      "10",
      "1",
      "3",
      "4",
    ]);
    expect(ids(sortWorkOrders(rows, { key: "created", dir: "asc" }))[0]).toBe("10");
    expect(ids(sortWorkOrders(rows, { key: "number", dir: "asc" }))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "10", // natural order: WO-10 after WO-4
    ]);
  });

  it("a row from a replica state reads unknown values as the defaults", () => {
    const state: EditableState = {
      cls: "editable",
      entity: "work_order",
      entity_id: "W1",
      fields: { title: "Pump", status: "exploded", priority: 7, site_id: SITE, asset_id: "Press" },
      _clocks: {},
    };
    const row = woListRow(state, { assetLabel: places.assetLabel, personName: (id) => id });
    expect(row).toMatchObject({
      status: "open",
      priority: "medium",
      type: "corrective",
      assetLabel: "A-2 · Press",
      due: null,
      number: null,
    });
  });
});

describe("requests (contracts §56)", () => {
  const req = (id: string, extra: Partial<RequestListRow> = {}): RequestListRow => ({
    id,
    number: `REQ-${id}`,
    numberKey: naturalKey(`REQ-${id}`),
    title: id,
    status: "new",
    priority: "medium",
    siteId: SITE,
    assetId: null,
    locationId: null,
    where: "—",
    reporterId: null,
    reporterName: "Anonymous",
    created: NOW - DAY_MS,
    ...extra,
  });
  const rows = [
    req("1", { priority: "high", assetId: "Motor", reporterId: ME }),
    req("2", { status: "accepted", locationId: "CellA", created: NOW - 2 * DAY_MS }),
    req("3", { priority: "critical", status: "rejected", created: NOW - 60 * DAY_MS }),
  ];
  const ctx = { personId: ME, now: NOW, zoneOf: () => ZONE, places };
  const f = (s: string, ignore: string[] = []) =>
    ids(filterRequests(rows, q(REQUEST_LIST_SPEC, s), ctx, ignore));

  it("filters by status, priority, asset subtree, location, reporter and when reported", () => {
    expect(f("status=new")).toEqual(["1"]);
    expect(f("priority=high,critical")).toEqual(["1", "3"]);
    expect(f("asset=Press")).toEqual(["1"]);
    // The place the report names, or where its machine stands.
    expect(f("location=Line2")).toEqual(["1", "2"]);
    expect(f("reporter=me")).toEqual(["1"]);
    expect(f("reporter=anonymous")).toEqual(["2", "3"]);
    expect(f("created=30d")).toEqual(["1", "2"]);
    // The triage tabs count every status under the other filters.
    expect(f("status=new&priority=critical", ["status"])).toEqual(["3"]);
  });

  it("sorts: the most urgent then the newest by default; by created or priority", () => {
    expect(ids(sortRequests(rows, null))).toEqual(["3", "1", "2"]);
    expect(ids(sortRequests(rows, { key: "created", dir: "desc" }))).toEqual(["1", "2", "3"]);
    expect(ids(sortRequests(rows, { key: "priority", dir: "asc" }))).toEqual(["2", "1", "3"]);
  });
});

describe("assets (contracts §56)", () => {
  it("status, category, location subtree and the search; sort by code, name or status", () => {
    const f = (s: string) => ids(filterAssets(ASSETS, q(ASSET_LIST_SPEC, s), places));
    expect(f("status=down")).toEqual(["Bearing", "Loose"]);
    expect(f("category=C-PACK")).toEqual(["Wrapper"]);
    expect(f("location=Line2")).toEqual(["Press", "Motor", "Bearing"]);
    expect(f("q=sn-44")).toEqual(["Wrapper"]);
    expect(ids(sortAssets(ASSETS, null))).toEqual([
      "Press",
      "Bearing",
      "Motor",
      "Wrapper",
      "Loose",
    ]);
    expect(ids(sortAssets(ASSETS, { key: "code", dir: "desc" }))).toEqual([
      "Wrapper",
      "Motor",
      "Bearing",
      "Press",
      "Loose", // no code: after the coded ones
    ]);
    expect(ids(sortAssets(ASSETS, { key: "name", dir: "asc" }))).toEqual([
      "Bearing",
      "Loose",
      "Motor",
      "Press",
      "Wrapper",
    ]);
    expect(ids(sortAssets(ASSETS, { key: "status", dir: "desc" })).slice(0, 2)).toEqual([
      "Bearing",
      "Loose",
    ]);
  });
});

describe("parts (contracts §56)", () => {
  const part = (id: string, extra: Partial<PartRow> = {}): PartRow => ({
    id,
    site_id: SITE,
    code: null,
    name: id,
    description: null,
    manufacturer: null,
    manufacturer_part_no: null,
    unit: "pc",
    unit_cost: null,
    min_qty: null,
    max_qty: null,
    bin: null,
    category_id: null,
    photo_blob_sha: null,
    ...extra,
  });
  const parts = [
    part("Bearing", { code: "P-0002", category_id: "C-B" }),
    part("Belt", { code: "P-0010", bin: "A-05" }),
    part("Grease", { code: "P-0001" }),
  ];
  const stock = new Map([
    ["Bearing", 5],
    ["Belt", 0],
    ["Grease", 12],
  ]);
  const stockOf = (id: string) => stock.get(id) ?? 0;
  const inputs = (extra: Partial<PartFilterInputs> = {}): PartFilterInputs => ({
    below: new Set(["Belt"]),
    stockOf,
    lastMovementOf: () => null,
    staleCutoff: () => 0,
    ...extra,
  });

  it("search, below minimum and category as before; sort by code, name or stock", () => {
    const below = inputs();
    const f = (s: string) => ids(filterParts(parts, q(PART_LIST_SPEC, s), below));
    expect(f("")).toEqual(["Grease", "Bearing", "Belt"]);
    expect(f("q=a-05")).toEqual(["Belt"]);
    expect(f("stock=below")).toEqual(["Belt"]);
    expect(f("category=C-B")).toEqual(["Bearing"]);
    const all = filterParts(parts, EMPTY_QUERY, below);
    expect(ids(sortParts(all, { key: "stock", dir: "desc" }, stockOf))).toEqual([
      "Grease",
      "Bearing",
      "Belt",
    ]);
    expect(ids(sortParts(all, { key: "code", dir: "desc" }, stockOf))).toEqual([
      "Belt",
      "Bearing",
      "Grease",
    ]);
    expect(ids(sortParts(all, { key: "name", dir: "asc" }, stockOf))).toEqual([
      "Bearing",
      "Belt",
      "Grease",
    ]);
  });

  it("contracts §72: over maximum, not moved for N days on the site's calendar, the search's fuzzy fallback", () => {
    const NOW = Date.UTC(2026, 9, 1, 12);
    const DAY = 86_400_000;
    const list = [
      part("Bearing", { code: "P-0002", max_qty: 4, name: "Ball bearing 6204-2RS" }),
      part("Belt", { code: "P-0010", max_qty: 10 }),
      part("Grease", { code: "P-0001" }),
    ];
    const last = new Map([
      ["Bearing", NOW - 200 * DAY],
      ["Grease", NOW - 10 * DAY],
    ]);
    const seen: Array<[string | null, number]> = [];
    const f = (s: string) =>
      filterParts(
        list,
        q(PART_LIST_SPEC, s),
        inputs({
          lastMovementOf: (id) => last.get(id) ?? null,
          staleCutoff: (site, days) => {
            seen.push([site, days]);
            return NOW - (days - 1) * DAY;
          },
        }),
      ).map((p) => p.id);
    // Bearing 5 on hand over its maximum 4; Belt at 0 under its 10
    expect(f("stock=over")).toEqual(["Bearing"]);
    // stock on hand, last moved 200 days ago: stale at 90 and 180, not at 365; Belt has no stock
    expect(f("stock=stale-180")).toEqual(["Bearing"]);
    expect(f("stock=stale-90")).toEqual(["Bearing"]);
    expect(f("stock=stale-365")).toEqual([]);
    expect(seen).toContainEqual([SITE, 180]);
    // an unknown number of days is not a filter value
    expect(f("stock=stale-7")).toEqual(["Grease", "Bearing", "Belt"]);
    expect(staleDaysOf("stale-180")).toBe(180);
    expect(staleDaysOf("stale-7")).toBeNull();
    // the fuzzy search (§72.4): a typo and a code without its dash
    expect(f("q=berring")).toEqual(["Bearing"]);
    expect(f("q=6204 2rs")).toEqual(["Bearing"]);
    expect(f("q=p0010")).toEqual(["Belt"]);
  });
});

describe("PM schedules (contracts §56)", () => {
  const pm = (id: string, extra: Partial<PmListRow> = {}): PmListRow => ({
    id,
    title: id,
    siteId: SITE,
    assetId: null,
    asset: null,
    count: 1,
    unit: "week",
    mode: "fixed",
    due: null,
    zone: ZONE,
    assigneeId: null,
    assignee: null,
    active: true,
    meter: null,
    ...extra,
  });
  const rows = [
    pm("Lube", { due: NOW - DAY_MS, assetId: "Motor", assigneeId: ME }),
    pm("Filters", { due: NOW + 5 * DAY_MS, mode: "floating" }),
    pm("Belts", { due: NOW + 20 * DAY_MS }),
    pm("Paused", { active: false, due: NOW + DAY_MS }),
    pm("Someday", { due: NOW + 90 * DAY_MS }),
  ];
  const ctx = { personId: ME, now: NOW, places };
  const f = (s: string) => ids(filterSchedules(rows, q(PM_LIST_SPEC, s), ctx));

  it("active, asset subtree, assignee, next due and mode", () => {
    expect(f("active=paused")).toEqual(["Paused"]);
    expect(f("asset=Press")).toEqual(["Lube"]);
    expect(f("assignee=me")).toEqual(["Lube"]);
    expect(f("assignee=unassigned")).toEqual(["Filters", "Belts", "Paused", "Someday"]);
    expect(f("due=overdue")).toEqual(["Lube"]);
    expect(f("due=next7")).toEqual(["Lube", "Filters", "Paused"]);
    expect(f("due=next30")).toEqual(["Lube", "Filters", "Belts", "Paused"]);
    expect(f("mode=floating")).toEqual(["Filters"]);
  });

  it("sorts: active and soonest first by default; by due or title", () => {
    expect(ids(sortSchedules(rows, null))).toEqual([
      "Lube",
      "Filters",
      "Belts",
      "Someday",
      "Paused",
    ]);
    expect(ids(sortSchedules(rows, { key: "due", dir: "desc" }))[0]).toBe("Someday");
    expect(ids(sortSchedules(rows, { key: "title", dir: "asc" }))).toEqual([
      "Belts",
      "Filters",
      "Lube",
      "Paused",
      "Someday",
    ]);
  });
});
