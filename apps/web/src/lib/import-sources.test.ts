// Contracts §82.3: the importers of other CMMS exports. Each fixture is written from the
// vendor's public documentation (the URLs in `SOURCE_MAPS[...].docs`), not from a real export:
// the headers as the docs spell them, values as the docs list them. The tests check the mapping,
// the value conversions and that the mapped rows plan as the imports read them.

import { describe, expect, it } from "vitest";
import { type autoMapAssetColumns, planAssetImport } from "./asset-import.ts";
import { formatCsv, parseCsv } from "./csv.ts";
import {
  applySource,
  IMPORT_SOURCES,
  minutesToHours,
  monthNameDate,
  notImported,
  SOURCE_MAPS,
  sourcesFor,
  usDate,
} from "./import-sources.ts";
import { planPartImport } from "./part-import.ts";
import { planPmImport } from "./pm-import.ts";
import { planWoImport, type WoColumnMapping, type WoImportContext } from "./wo-import.ts";

const SITE = "01J9Z3M4Q8R2T6V0W5X7Y9ZS01";
const ZONE = "America/Chicago";
const TOM = "01J9Z3M4Q8R2T6V0W5X7Y9ZP01";
const PRESS = "01J9Z3M4Q8R2T6V0W5X7Y9ZA01";
const NOW = Date.UTC(2026, 9, 2, 17, 0, 0);

const woCtx: WoImportContext = {
  sites: [{ id: SITE, name: "Main plant", code: null }],
  defaultSiteId: SITE,
  assets: [{ id: PRESS, site_id: SITE, code: "A-0012", name: "Sealer press" }],
  people: [
    { id: TOM, name: "Tom Tech", email: "tom@plant.example", site_ids: [SITE], hourly_rate: 30 },
  ],
  zoneOf: () => ZONE,
  now: NOW,
};

/** A fixture as a file would arrive: CSV text parsed back. */
function file(rows: string[][]): string[][] {
  return parseCsv(formatCsv(rows)).rows;
}

function woPlan(source: (typeof IMPORT_SOURCES)[number], rows: string[][]) {
  const applied = applySource(source, "work_order", rows);
  if (!applied) throw new Error("no map");
  return {
    applied,
    plan: planWoImport(applied.rows, applied.mapping as WoColumnMapping, woCtx),
  };
}

describe("the sources each import offers", () => {
  it("LineKeeper everywhere; MaintainX has no PM export; every map names its documentation", () => {
    expect(sourcesFor("work_order")).toEqual([...IMPORT_SOURCES]);
    expect(sourcesFor("asset")).toEqual([...IMPORT_SOURCES]);
    expect(sourcesFor("part")).toEqual([...IMPORT_SOURCES]);
    expect(sourcesFor("pm")).toEqual(["linekeeper", "upkeep", "limble", "fiix"]);
    for (const vendor of Object.values(SOURCE_MAPS)) {
      for (const map of Object.values(vendor)) {
        expect(map?.docs.length).toBeGreaterThan(0);
        for (const url of map?.docs ?? []) expect(url).toMatch(/^https:\/\//);
      }
    }
    expect(applySource("linekeeper", "work_order", [["title"], ["x"]])).toBeNull();
    expect(applySource("maintainx", "pm", [["title"], ["x"]])).toBeNull();
  });

  it("conversions: US dates (with a 12-hour time), Fiix's month names, minutes", () => {
    expect(usDate("03/04/2026")).toBe("2026-03-04");
    expect(usDate("3/4/26")).toBe("2026-03-04");
    expect(usDate("03/04/2026 2:30 PM")).toBe("2026-03-04 14:30:00");
    expect(usDate("03/04/2026 12:05 AM")).toBe("2026-03-04 00:05:00");
    expect(usDate("2026-03-04")).toBe("2026-03-04");
    expect(monthNameDate("Oct 05, 2026")).toBe("2026-10-05");
    expect(monthNameDate("10/05/2026")).toBe("2026-10-05");
    expect(minutesToHours("90")).toBe("1.5");
    expect(minutesToHours("n/a")).toBe("n/a");
    expect(notImported(["A", "B", " "], ["title", null, null])).toEqual(["B"]);
  });
});

describe("MaintainX work orders (help.getmaintainx.com/export-work-order-data)", () => {
  const rows = file([
    [
      "ID",
      "Title",
      "Status",
      "Priority",
      "Work Type",
      "Description",
      "URL",
      "Assigned to",
      "Created on",
      "Due Date",
      "Completed on",
      "Location",
      "Asset",
      "Asset ID",
      "Categories",
      "Additional Costs",
      "Total Parts Cost",
      "Total Reported Time",
    ],
    [
      "1042",
      "Replace sealer belt",
      "Done",
      "None",
      "Reactive",
      "Belt torn",
      "https://app.getmaintainx.com/workorders/1042",
      "Tom Tech",
      "03/04/2026",
      "03/05/2026",
      "03/04/2026",
      "Hall 1",
      "Sealer press",
      "A-0012",
      "Mechanical",
      "0",
      "84.20",
      "1.5",
    ],
    [
      "1043",
      "Grease bearings",
      "In Progress",
      "High",
      "Preventive",
      "",
      "",
      "",
      "03/06/2026",
      "",
      "",
      "",
      "Sealer press",
      "",
      "",
      "",
      "",
      "",
    ],
  ]);

  it("maps the documented columns, lists the rest, and reads Done / In Progress, None, Reactive", () => {
    const { applied, plan } = woPlan("maintainx", rows);
    const header = rows[0] ?? [];
    const at = (h: string) => applied.mapping[header.indexOf(h)];
    expect(at("ID")).toBe("external_ref");
    expect(at("Asset ID")).toBe("asset_code");
    expect(at("Asset")).toBeNull();
    expect(notImported(header, applied.mapping)).toEqual(["URL", "Location", "Asset"]);
    expect(plan.rows.map((r) => r.problems)).toEqual([[], []]);
    const [done, open] = plan.rows;
    expect(done?.values).toMatchObject({
      external_ref: "1042",
      status: "done",
      priority: "low",
      type: "corrective",
      asset_id: PRESS,
      assignee_id: TOM,
      labour_minutes: 90,
      parts_cost: 84.2,
      other_cost: 0,
    });
    expect(open?.values).toMatchObject({ status: "open", priority: "high", type: "preventive" });
  });

  it("the import template's spellings read too", () => {
    const { applied } = woPlan(
      "maintainx",
      file([
        ["Title", "Status", "Creation date", "Completion date", "Users", "Type", "Asset Name"],
        ["Fix", "DONE", "03/04/2026", "03/05/2026", "Tom Tech", "PM", "Sealer press"],
      ]),
    );
    expect(applied.mapping).toEqual([
      "title",
      "status",
      "reported_at",
      "closed_at",
      "assignee",
      "type",
      "asset_code",
    ]);
    expect(applied.rows[1]).toEqual([
      "Fix",
      "done",
      "2026-03-04",
      "2026-03-05",
      "Tom Tech",
      "preventive",
      "Sealer press",
    ]);
  });
});

describe("UpKeep work orders (onupkeep.com/support/how-to-import-work-order-history)", () => {
  it("maps the template's columns: mm/dd/yy dates, Complete, the assignee's email, hours", () => {
    const rows = file([
      [
        "Work Order ID",
        "Work Order Title",
        "Work Order Description",
        "Work Order #",
        "Due Date (Time)",
        "Due Date (Date)",
        "Completed On (Time)",
        "Completed On (Date)",
        "Work Order Status",
        "Priority",
        "Category",
        "Assigned To Email",
        "Asset Name",
        "Additional Cost",
        "Time (Hours)",
      ],
      [
        "uk-77",
        "Replace belt",
        "",
        "77",
        "10:00",
        "03/05/26",
        "16:40",
        "03/04/26",
        "Complete",
        "Medium",
        "",
        "tom@plant.example",
        "Sealer press",
        "12.50",
        "2",
      ],
    ]);
    const { applied, plan } = woPlan("upkeep", rows);
    expect(notImported(rows[0] ?? [], applied.mapping)).toEqual([
      "Work Order #",
      "Due Date (Time)",
      "Completed On (Time)",
    ]);
    expect(plan.rows[0]?.problems).toEqual([]);
    expect(plan.rows[0]?.values).toMatchObject({
      external_ref: "uk-77",
      status: "done",
      priority: "medium",
      assignee_id: TOM,
      asset_id: PRESS,
      other_cost: 12.5,
      labour_minutes: 120,
    });
  });
});

describe("Limble tasks (help.limblecmms.com completed / open tasks)", () => {
  it("maps the quoted headers; the task name is mapped by hand; minutes become hours; a completed task without an id needs one", () => {
    const rows = file([
      [
        "Task Name",
        "Instruction 1",
        "Completed On (date format)",
        "Completed By (user login)",
        "Created On (MM/DD/YYYY)",
        "Task Type (unplanned WO, planned WO or PM)",
        "Asset ID",
        "Completion Time (in minutes)",
        "Completion Notes",
        "Priority Level",
      ],
      [
        "Replace belt",
        "Check tension",
        "03/04/2026",
        "tom@plant.example",
        "03/03/2026",
        "Unplanned WO",
        "A-0012",
        "45",
        "Replaced",
        "1 - High",
      ],
    ]);
    const { applied, plan } = woPlan("limble", rows);
    expect(applied.mapping[0]).toBeNull();
    expect(notImported(rows[0] ?? [], applied.mapping)).toEqual(["Task Name", "Instruction 1"]);
    // the person maps the name column by hand
    const mapping = [...applied.mapping] as WoColumnMapping;
    mapping[0] = "title";
    const p = planWoImport(applied.rows, mapping, woCtx);
    expect(p.rows[0]?.values).toMatchObject({
      title: "Replace belt",
      status: "closed",
      type: "corrective",
      priority: "high",
      labour_minutes: 45,
      action: "Replaced",
      asset_id: PRESS,
    });
    // Limble's template carries no task id: closed history needs an External ref column
    expect(p.rows[0]?.problems.map((x) => x.kind)).toEqual(["status_needs_ref"]);
    expect(plan.rows[0]?.problems.map((x) => x.kind)).toContain("title_missing");
  });
});

describe("Fiix work orders (helpdesk.fiixsoftware.com)", () => {
  it("the confirmed Work Order Code and the screens' field names; Closed, Complete and Highest", () => {
    const rows = file([
      [
        "Work Order Code",
        "Summary of Issue",
        "Work Order Status",
        "Priority",
        "Asset",
        "Suggested Completion Date",
        "Assigned To User",
        "Completion Notes",
        "Root cause",
      ],
      [
        "WO-0099",
        "Hydraulic leak",
        "Closed, Complete",
        "Highest",
        "A-0012",
        "Mar 05, 2026",
        "Tom Tech",
        "Seal replaced",
        "Worn seal",
      ],
    ]);
    const { applied, plan } = woPlan("fiix", rows);
    expect(applied.rows[1]?.[2]).toBe("closed");
    expect(applied.rows[1]?.[5]).toBe("2026-03-05");
    // closed history needs its closed date: Fiix's screens name none we could confirm
    expect(plan.rows[0]?.problems.map((x) => x.kind)).toEqual(["closed_at_missing"]);
    expect(plan.rows[0]?.values).toMatchObject({
      external_ref: "WO-0099",
      title: "Hydraulic leak",
      priority: "critical",
      cause: "Worn seal",
      action: "Seal replaced",
    });
  });
});

describe("assets, parts and PM through the maps", () => {
  it("MaintainX assets: Online / Offline / Do Not Track, Critical / Important / Normal", () => {
    const rows = file([
      ["Name", "ID", "Status", "Parent", "Location", "Types", "Criticality", "Serial Number"],
      ["Sealer press", "MX-A1", "Online", "", "Hall 1", "Packaging", "Critical", "SN-1"],
      ["Band saw", "MX-A2", "Do Not Track", "Sealer press", "", "", "Normal", ""],
    ]);
    const applied = applySource("maintainx", "asset", rows);
    expect(applied?.mapping).toEqual([
      "name",
      "code",
      "status",
      null,
      "location",
      "category",
      "criticality",
      "serial",
    ]);
    const plan = planAssetImport(
      applied?.rows ?? [],
      (applied?.mapping ?? []) as ReturnType<typeof autoMapAssetColumns>,
      { sites: woCtx.sites, defaultSiteId: SITE, locations: [], assets: [] },
    );
    expect(plan.rows.map((r) => r.problems)).toEqual([[], []]);
    expect(plan.assets.map((a) => [a.payload.status, a.payload.criticality])).toEqual([
      ["operational", "high"],
      ["operational", "low"],
    ]);
  });

  it("Limble parts: -1 thresholds are none; UpKeep parts: cost per unit", () => {
    const limble = applySource(
      "limble",
      "part",
      file([
        ["Part Name", "Part Number", "Quantity", "Price", "Minimum Part Qty Threshold"],
        ["V-belt", "SPA-1250", "4", "12.5", "-1"],
      ]),
    );
    expect(limble?.mapping).toEqual(["name", "part_no", "stock", "unit_cost", "min_qty"]);
    expect(limble?.rows[1]?.[4]).toBe("");
    const upkeep = applySource(
      "upkeep",
      "part",
      file([
        ["ID", "Name", "Part Number", "Cost per Unit", "Minimum Quantity", "Location Name"],
        ["UK-P1", "V-belt", "SPA-1250", "12.5", "2", "Store"],
      ]),
    );
    expect(upkeep?.mapping).toEqual(["code", "name", "part_no", "unit_cost", "min_qty", null]);
    const plan = planPartImport(upkeep?.rows ?? [], upkeep?.mapping as never, {
      sites: woCtx.sites,
      defaultSiteId: SITE,
      parts: [],
      assets: [],
      storerooms: new Map(),
    });
    expect(plan.rows[0]?.problems).toEqual([]);
  });

  it("UpKeep PM: the schedule, its unit and floating mode; Fiix SM: daily and a month-name start", () => {
    const upkeep = applySource(
      "upkeep",
      "pm",
      file([
        [
          "PM Name",
          "Work Order Priority",
          "Starts on Date",
          "This Reoccurs Every (Number)",
          "This Reoccurs Every (Days/Weeks/Months/Years)",
          "Is Next Occurrence Based on Completion",
          "Asset ID",
        ],
        ["Grease bearings", "-None-", "10/05/2026", "2", "Week(s)", "TRUE", "A-0012"],
      ]),
    );
    expect(upkeep?.rows[1]).toEqual([
      "Grease bearings",
      "low",
      "2026-10-05",
      "2",
      "week",
      "floating",
      "A-0012",
    ]);
    const plan = planPmImport(upkeep?.rows ?? [], upkeep?.mapping as never, {
      sites: woCtx.sites,
      defaultSiteId: SITE,
      assets: [{ id: PRESS, site_id: SITE, code: "A-0012", name: "Sealer press" }],
      people: [],
      zoneOf: () => ZONE,
    });
    expect(plan.rows[0]?.problems).toEqual([]);
    expect(plan.rows[0]?.values).toMatchObject({
      interval_count: 2,
      interval_unit: "week",
      mode: "floating",
      priority: "low",
      first_due: "2026-10-05",
    });
    const fiix = applySource(
      "fiix",
      "pm",
      file([
        [
          "SM Code",
          "SM Description",
          "Asset Code",
          "Trigger Schedule Type",
          "Trigger Schedule Interval",
          "Trigger Schedule Start Date",
        ],
        ["SM-1", "Lube chain", "A-0012", "daily", "3", "Oct 05, 2026"],
      ]),
    );
    expect(fiix?.mapping).toEqual([null, "title", "asset", "unit", "every", "first_due"]);
    expect(fiix?.rows[1]).toEqual(["SM-1", "Lube chain", "A-0012", "day", "3", "2026-10-05"]);
  });
});
