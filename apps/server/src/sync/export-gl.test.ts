// `costs-by-gl` and the `gl_code` column (contracts §122.13): one row per spend line — labour on the
// day worked, other costs on the day recorded, parts when RECEIVED — by GL code (none last), date,
// id; the day and the fiscal year on the site's calendar; amounts empty when unknown; nothing for a
// retracted row or for the five other movement reasons; `gl_code` closes work-orders, labor, costs,
// movements, parts and the purchase order CSV, resolved when read. A cross-check property: per site
// and range, the file adds up to labour cost + other costs + the value received of the other files.

import { lineCost, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { CSV_COLUMNS } from "./export.ts";
import { PO_CSV_HEADER } from "./po-export.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
import { storeroomIdOf } from "./storerooms.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 2026-10-02 10:00 in Los Angeles (PDT, UTC-7). */
const T0 = Date.UTC(2026, 9, 2, 17, 0, 0);
const BOM = String.fromCharCode(0xfeff);

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function server(): Promise<TestServer> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  return s;
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

function create(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "create",
    payload: { created_at: at, updated_at: at, ...payload },
  };
}

function append(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "append",
    payload: { by: SYSTEM_ACTOR_ID, at, ...payload },
  };
}

function update(entity: string, id: string, payload: Record<string, unknown>, at: number) {
  return {
    entity,
    entity_id: id,
    kind: "update",
    payload: { ...payload, updated_at: at },
  } satisfies InstanceWrite;
}

/** The retract of an appended row: its fields again, naming it (the shape the client writes). */
function retractOf(row: InstanceWrite, at: number): InstanceWrite {
  return {
    entity: row.entity,
    entity_id: ulid(at),
    kind: "retract",
    payload: { ...row.payload, at, retracts: row.entity_id },
  };
}

function records(text: string): string[] {
  expect(text.startsWith(BOM)).toBe(true);
  expect(text.endsWith("\r\n")).toBe(true);
  return text.slice(1, -2).split("\r\n");
}

async function text(res: Response): Promise<string> {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
}

const csv = async (c: TestClient, path: string) => records(await text(await c.fetch(path)));

/** A CSV record as cells; the plants below write no commas inside a cell. */
const cells = (line: string) => line.split(",");

interface Plant {
  s: TestServer;
  admin: TestClient;
  manager: TestClient;
  technician: TestClient;
  operator: TestClient;
  site: string;
  other: string;
  /** The ids a test refers to. */
  ids: {
    wo: string;
    woPlain: string;
    gl6100: string;
    gl6200: string;
    gl6300: string;
    bearing: string;
    filter: string;
    po: string;
    lineBearing: string;
    lineFilter: string;
  };
  room: string;
}

/**
 * Main site (Los Angeles, USD) and a second one (Chicago, EUR). Org-wide GL codes 6100 «Maintenance
 * and repairs» and 6200 «Spare parts» and 6300 «Contractors» of the main site; the work-order
 * category «Mechanical» → 6100, the part category «Bearings» → 6200; a bearing in it and a filter in
 * none; a work order «Mechanical» and one with no category; an approved purchase order of 10 bearings
 * at 5.00 and of 3 filters at 7.00 whose line is coded 6300.
 */
async function plant(opts: { lineQty?: number } = {}): Promise<Plant> {
  const s = await server();
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const tech = await inviteFor(admin, "Tom Technician", "technician");
  const technician = await pairClient(s, tech.code, "phone", "tech phone");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  await s.runtime.storerooms.settled();
  const room = storeroomIdOf(site);

  const t = s.clock.now();
  const other = create(
    "site",
    { org_id: org, name: "Chicago", timezone: "America/Chicago", locale: "en-US", currency: "EUR" },
    t,
  );
  const gl6100 = create(
    "gl_code",
    { site_id: null, code: "6100", name: "Maintenance and repairs" },
    t,
  );
  const gl6200 = create("gl_code", { site_id: null, code: "6200", name: "Spare parts" }, t + 1);
  const gl6300 = create("gl_code", { site_id: site, code: "6300", name: "Contractors" }, t + 2);
  await seed(s, [other, gl6100, gl6200, gl6300]);
  const woCategory = create(
    "category",
    { name: "Mechanical", applies_to: "work_order", gl_code_id: gl6100.entity_id },
    s.clock.now(),
  );
  const partCategory = create(
    "category",
    { name: "Bearings", applies_to: "part", gl_code_id: gl6200.entity_id },
    s.clock.now() + 1,
  );
  await seed(s, [woCategory, partCategory]);
  const bearing = create(
    "part",
    {
      site_id: site,
      name: "Bearing 6205",
      code: "B-6205",
      unit: "pc",
      category_id: partCategory.entity_id,
    },
    s.clock.now(),
  );
  const filter = create(
    "part",
    { site_id: site, name: "Oil filter", code: "F-1", unit: "pc" },
    s.clock.now() + 1,
  );
  const vendor = create("vendor", { site_id: site, name: "Valley Supply" }, s.clock.now() + 2);
  const wo = create(
    "work_order",
    { site_id: site, title: "Free the cups", status: "open", category_id: woCategory.entity_id },
    s.clock.now() + 3,
  );
  const woPlain = create(
    "work_order",
    { site_id: site, title: "Check guards", status: "open" },
    s.clock.now() + 4,
  );
  await seed(s, [bearing, filter, vendor, wo, woPlain]);
  const po = create(
    "purchase_order",
    { site_id: site, vendor_id: vendor.entity_id, status: "draft" },
    s.clock.now(),
  );
  const lineBearing = create(
    "purchase_order_line",
    {
      site_id: site,
      purchase_order_id: po.entity_id,
      part_id: bearing.entity_id,
      storeroom_id: room,
      qty: opts.lineQty ?? 10,
      unit_price: 5,
    },
    s.clock.now() + 1,
  );
  const lineFilter = create(
    "purchase_order_line",
    {
      site_id: site,
      purchase_order_id: po.entity_id,
      part_id: filter.entity_id,
      storeroom_id: room,
      qty: opts.lineQty ?? 3,
      unit_price: 7,
      gl_code_id: gl6300.entity_id,
    },
    s.clock.now() + 2,
  );
  await seed(s, [po, lineBearing, lineFilter]);
  await seed(s, [update("purchase_order", po.entity_id, { status: "approved" }, s.clock.now())]);
  return {
    s,
    admin,
    manager,
    technician,
    operator,
    site,
    other: other.entity_id,
    ids: {
      wo: wo.entity_id,
      woPlain: woPlain.entity_id,
      gl6100: gl6100.entity_id,
      gl6200: gl6200.entity_id,
      gl6300: gl6300.entity_id,
      bearing: bearing.entity_id,
      filter: filter.entity_id,
      po: po.entity_id,
      lineBearing: lineBearing.entity_id,
      lineFilter: lineFilter.entity_id,
    },
    room,
  };
}

const receipt = (p: Plant, partId: string, delta: number, at: number, extra = {}) =>
  append(
    "inventory_movement",
    {
      site_id: p.site,
      part_id: partId,
      storeroom_id: p.room,
      delta,
      reason: "receipt",
      ...extra,
    },
    at,
  );

const labour = (p: Plant, woId: string, minutes: number, workedOn: number, extra = {}) =>
  append(
    "labor_entry",
    {
      site_id: p.site,
      work_order_id: woId,
      person_id: p.admin.person_id,
      minutes,
      worked_on: workedOn,
      ...extra,
    },
    workedOn,
  );

const cost = (p: Plant, woId: string, amount: number, at: number, extra = {}) =>
  append(
    "additional_cost",
    { site_id: p.site, work_order_id: woId, amount, label: "Crane hire", ...extra },
    at,
  );

describe("costs-by-gl.csv (contracts §122.13)", () => {
  it("the header is exactly the section's; a row per kind, the day on the site's calendar", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 7, 0, 0); // 2026-10-02 00:00 in Los Angeles
    const w = labour(p, ids.wo, 120, day, { rate_at: 40 });
    const c = cost(p, ids.wo, 300, day + HOUR, { gl_code_id: ids.gl6300 });
    const r1 = receipt(p, ids.bearing, 6, day + 2 * HOUR, {
      unit_cost_at: 5,
      po_line_id: ids.lineBearing,
    });
    await seed(s, [w, c, r1]);
    const res = await p.manager.fetch("/api/export/costs-by-gl.csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="lkup-costs-by-gl-2026-10-02.csv"',
    );
    const lines = records(await text(res));
    expect(lines[0]).toBe(
      "date,fiscal_year,site,currency,gl_code,gl_name,kind,amount,work_order,purchase_order,vendor,item,quantity,unit,source,id",
    );
    expect(CSV_COLUMNS["costs-by-gl"].join(",")).toBe(lines[0]);
    const wo = String(s.runtime.authority.store.get("work_order", ids.wo)?.fields.number);
    const po = String(s.runtime.authority.store.get("purchase_order", ids.po)?.fields.number);
    const who = String(s.runtime.authority.store.get("person", p.admin.person_id)?.fields.name);
    // by GL code: 6100 (labour), 6200 (the bearings), 6300 (the crane); the name of the site, its
    // currency, the person, the cost's label, the part's code
    expect(lines.slice(1)).toEqual([
      `2026-10-02,2026,Main site,USD,6100,Maintenance and repairs,labour,80.00,${wo},,,${who},2,h,labor_entry,${w.entity_id}`,
      `2026-10-02,2026,Main site,USD,6200,Spare parts,parts,30.00,,${po},Valley Supply,B-6205,6,pc,inventory_movement,${r1.entity_id}`,
      `2026-10-02,2026,Main site,USD,6300,Contractors,other,300.00,${wo},,,Crane hire,,,additional_cost,${c.entity_id}`,
    ]);
  });

  it("the fiscal year follows the start month an administrator picked; the date is on the site's calendar", async () => {
    const p = await plant();
    const { s, ids } = p;
    const org = [...s.runtime.authority.store.scan("org")][0];
    // before the 1st of April in Los Angeles: 31 March 23:30 PDT is 1 April 06:30Z
    const lateMarch = Date.UTC(2026, 3, 1, 6, 30, 0);
    const earlyApril = Date.UTC(2026, 3, 1, 7, 30, 0);
    const w1 = labour(p, ids.wo, 60, lateMarch, { rate_at: 10 });
    const w2 = labour(p, ids.wo, 60, earlyApril, { rate_at: 10 });
    await seed(s, [w1, w2]);
    const years = async () =>
      (await csv(p.manager, "/api/export/costs-by-gl.csv"))
        .slice(1)
        .map((l) => cells(l).slice(0, 2));
    expect(await years()).toEqual([
      ["2026-03-31", "2026"],
      ["2026-04-01", "2026"],
    ]);
    await seed(s, [
      update(
        "org",
        org?.entity_id ?? "",
        { settings: { ...(org?.fields.settings as object), fiscal_year_start_month: 4 } },
        s.clock.now(),
      ),
    ]);
    expect(await years()).toEqual([
      ["2026-03-31", "2025"],
      ["2026-04-01", "2026"],
    ]);
  });

  it("an amount that is not known is empty: a labour entry with no rate, a receipt with no price", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 8, 0, 0);
    const w = labour(p, ids.wo, 90, day); // no rate_at
    const r = receipt(p, ids.bearing, 4, day + HOUR); // no unit_cost_at, no line
    await seed(s, [w, r]);
    const rows = (await csv(p.manager, "/api/export/costs-by-gl.csv")).slice(1).map(cells);
    expect(rows).toHaveLength(2);
    const [labourRow, partsRow] = [
      rows.find((c) => c[6] === "labour") ?? [],
      rows.find((c) => c[6] === "parts") ?? [],
    ];
    expect(labourRow[7]).toBe("");
    expect(labourRow[12]).toBe("1.5");
    expect(partsRow[7]).toBe("");
    expect(partsRow[12]).toBe("4");
    // the part's category's code, no purchase order
    expect(partsRow[4]).toBe("6200");
    expect(partsRow.slice(9, 11)).toEqual(["", ""]);
    const json = (await (await p.manager.fetch("/api/export/costs-by-gl.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.map((r) => r.amount)).toEqual([null, null]);
  });

  it("the five other reasons give no row; a retracted row and its retract give none, with or without ?deleted=1", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 8, 0, 0);
    const keep = receipt(p, ids.bearing, 5, day, { unit_cost_at: 5 });
    const undone = receipt(p, ids.bearing, 7, day + 1, { unit_cost_at: 5 });
    const struckLabour = labour(p, ids.wo, 60, day + 2, { rate_at: 20 });
    const struckCost = cost(p, ids.wo, 99, day + 3);
    await seed(s, [keep, undone, struckLabour, struckCost]);
    await seed(s, [
      retractOf(undone, s.clock.now()),
      retractOf(struckLabour, s.clock.now() + 1),
      retractOf(struckCost, s.clock.now() + 2),
    ]);
    const noise = [
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: ids.bearing,
          storeroom_id: p.room,
          delta: -2,
          reason: "consumption",
          work_order_id: ids.wo,
          unit_cost_at: 5,
        },
        s.clock.now() + 10,
      ),
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: ids.bearing,
          storeroom_id: p.room,
          delta: 1,
          reason: "return",
          work_order_id: ids.wo,
          unit_cost_at: 5,
        },
        s.clock.now() + 11,
      ),
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: ids.bearing,
          storeroom_id: p.room,
          delta: 3,
          reason: "adjustment",
          unit_cost_at: 5,
        },
        s.clock.now() + 12,
      ),
    ];
    await seed(s, noise);
    for (const path of ["costs-by-gl.csv", "costs-by-gl.csv?deleted=1"]) {
      const rows = (await csv(p.manager, `/api/export/${path}`)).slice(1).map(cells);
      expect(
        rows.map((c) => [c[6], c[7], c[15]]),
        path,
      ).toEqual([["parts", "25.00", keep.entity_id]]);
    }
  });

  it("by GL code (none last), then by date, then by id; the range is on the day worked and the day recorded", async () => {
    const p = await plant();
    const { s, ids } = p;
    const d = (n: number) => Date.UTC(2026, 9, 1, 12, 0, 0) + n * DAY;
    const rows = [
      cost(p, ids.woPlain, 10, d(3)), // no code (the work order has no category)
      cost(p, ids.wo, 11, d(2)), // 6100
      cost(p, ids.wo, 12, d(1)), // 6100, earlier
      cost(p, ids.wo, 13, d(1) + HOUR, { gl_code_id: ids.gl6300 }), // 6300
      receipt(p, ids.bearing, 1, d(4), { unit_cost_at: 5 }), // 6200
    ];
    await seed(s, rows);
    const all = (await csv(p.manager, "/api/export/costs-by-gl.csv")).slice(1).map(cells);
    expect(all.map((c) => [c[4], c[0], c[7]])).toEqual([
      ["6100", "2026-10-02", "12.00"],
      ["6100", "2026-10-03", "11.00"],
      ["6200", "2026-10-05", "5.00"],
      ["6300", "2026-10-02", "13.00"],
      ["", "2026-10-04", "10.00"],
    ]);
    // from is inclusive, to is exclusive
    const some = (await csv(p.manager, `/api/export/costs-by-gl.csv?from=${d(2)}&to=${d(4)}`))
      .slice(1)
      .map(cells);
    expect(some.map((c) => c[7])).toEqual(["11.00", "10.00"]);
    expect((await csv(p.manager, `/api/export/costs-by-gl.csv?from=${d(5)}`)).slice(1)).toEqual([]);
    // an unknown site is refused, a known one narrows
    expect((await p.manager.fetch(`/api/export/costs-by-gl.csv?site=${p.other}`)).status).toBe(403);
  });

  it("JSON carries the section's keys; xlsx writes fiscal_year, amount and quantity as numbers; managers only; audited", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 8, 0, 0);
    const r = receipt(p, ids.bearing, 6, day, { unit_cost_at: 5, po_line_id: ids.lineBearing });
    await seed(s, [labour(p, ids.wo, 120, day, { rate_at: 40 }), r]);
    const json = (await (await p.manager.fetch("/api/export/costs-by-gl.json")).json()) as {
      dataset: string;
      rows: Array<Record<string, unknown>>;
    };
    expect(json.dataset).toBe("costs-by-gl");
    expect(Object.keys(json.rows[0] ?? {})).toEqual([
      "date",
      "fiscal_year",
      "site_id",
      "currency",
      "gl_code_id",
      "gl_code",
      "kind",
      "amount",
      "work_order_id",
      "po_line_id",
      "part_id",
      "quantity",
      "source",
      "id",
    ]);
    const parts = json.rows.find((x) => x.kind === "parts");
    expect(parts).toMatchObject({
      date: "2026-10-02",
      fiscal_year: 2026,
      site_id: p.site,
      currency: "USD",
      gl_code_id: ids.gl6200,
      gl_code: "6200",
      amount: 30,
      work_order_id: null,
      po_line_id: ids.lineBearing,
      part_id: ids.bearing,
      quantity: 6,
      source: "inventory_movement",
      id: r.entity_id,
    });
    expect(json.rows.find((x) => x.kind === "labour")).toMatchObject({ amount: 80, quantity: 2 });

    const xlsx = await p.manager.fetch("/api/export/costs-by-gl.xlsx");
    expect(xlsx.status).toBe(200);
    const sheet = strFromU8(
      unzipSync(new Uint8Array(await xlsx.arrayBuffer()))["xl/worksheets/sheet1.xml"] ??
        new Uint8Array(),
    );
    // A..P, sorted by code: row 2 is the labour (6100), row 3 the bearings (6200); fiscal_year (B),
    // amount (H) and quantity (M) are number cells, the code (E) is text
    expect(sheet).toContain('<c r="B2"><v>2026</v></c>');
    expect(sheet).toContain('<c r="H2" s="2"><v>80.00</v></c>');
    expect(sheet).toContain('<c r="M2"><v>2</v></c>');
    expect(sheet).toContain(
      '<c r="E2" t="inlineStr"><is><t xml:space="preserve">6100</t></is></c>',
    );
    expect(sheet).toContain('<c r="H3" s="2"><v>30.00</v></c>');
    expect(sheet).toContain('<c r="M3"><v>6</v></c>');

    expect((await p.technician.fetch("/api/export/costs-by-gl.csv")).status).toBe(403);
    expect((await p.operator.fetch("/api/export/costs-by-gl.csv")).status).toBe(403);
    expect((await p.operator.fetch("/api/export/costs-by-gl.json")).status).toBe(403);
    expect((await p.technician.fetch("/api/export/costs-by-gl.xlsx")).status).toBe(403);
    const audit = s.runtime
      .listAudit(40)
      .filter((e) => e.what === "export")
      .map((e) => (e.detail as { dataset?: string } | null)?.dataset);
    expect(audit).toContain("costs-by-gl");
  });

  it("a code re-mapped later moves the cost already recorded: it is resolved when read", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 8, 0, 0);
    await seed(s, [labour(p, ids.wo, 60, day, { rate_at: 40 })]);
    expect((await csv(p.manager, "/api/export/costs-by-gl.csv"))[1]).toContain(",6100,");
    const category = [...s.runtime.authority.store.scan("category")].find(
      (c) => c.fields.name === "Mechanical",
    );
    await seed(s, [
      update("category", category?.entity_id ?? "", { gl_code_id: ids.gl6200 }, s.clock.now()),
    ]);
    expect((await csv(p.manager, "/api/export/costs-by-gl.csv"))[1]).toContain(
      ",6200,Spare parts,",
    );
  });
});

describe("gl_code closes six files (contracts §122.13)", () => {
  it("work-orders, labor, costs, movements, parts and the purchase order CSV end with the code of the row", async () => {
    const p = await plant();
    const { s, ids } = p;
    const day = Date.UTC(2026, 9, 2, 8, 0, 0);
    const w = labour(p, ids.wo, 60, day, { rate_at: 20 });
    const c1 = cost(p, ids.wo, 10, day + 1);
    const c2 = cost(p, ids.wo, 20, day + 2, { gl_code_id: ids.gl6300 });
    const c3 = cost(p, ids.woPlain, 30, day + 3);
    const rLine = receipt(p, ids.bearing, 2, day + 4, {
      unit_cost_at: 5,
      po_line_id: ids.lineBearing,
    });
    const rOver = receipt(p, ids.filter, 1, day + 5, {
      unit_cost_at: 7,
      po_line_id: ids.lineFilter,
    });
    const rOpen = receipt(p, ids.filter, 4, day + 6, { unit_cost_at: 7 });
    const used = append(
      "inventory_movement",
      {
        site_id: p.site,
        part_id: ids.filter,
        storeroom_id: p.room,
        delta: -1,
        reason: "consumption",
        work_order_id: ids.wo,
        unit_cost_at: 7,
      },
      day + 7,
    );
    const adjust = append(
      "inventory_movement",
      {
        site_id: p.site,
        part_id: ids.bearing,
        storeroom_id: p.room,
        delta: 1,
        reason: "adjustment",
      },
      day + 8,
    );
    await seed(s, [w, c1, c2, c3, rLine, rOver, rOpen, used, adjust]);

    const last = (line: string | undefined) => cells(line ?? "").at(-1);
    const find = (lines: string[], id: string) => lines.find((l) => l.includes(id));

    const orders = await csv(p.manager, "/api/export/work-orders.csv");
    // contracts §169.5: `quick_fix` is the last column of the work orders, after `gl_code`
    expect(cells(orders[0] ?? "").at(-1)).toBe("quick_fix");
    expect(cells(orders[0] ?? "").at(-2)).toBe("gl_code");
    expect(cells(orders[0] ?? "").at(-3)).toBe("id");
    const glOf = (line: string | undefined) => cells(line ?? "").at(-2);
    expect(glOf(find(orders, ids.wo))).toBe("6100");
    expect(glOf(find(orders, ids.woPlain))).toBe("");

    const labor = await csv(p.manager, "/api/export/labor.csv");
    expect(cells(labor[0] ?? "").at(-1)).toBe("gl_code");
    expect(last(find(labor, w.entity_id))).toBe("6100");

    const costs = await csv(p.manager, "/api/export/costs.csv");
    expect(cells(costs[0] ?? "").at(-1)).toBe("gl_code");
    expect(last(find(costs, c1.entity_id))).toBe("6100"); // the work order's
    expect(last(find(costs, c2.entity_id))).toBe("6300"); // its own override
    expect(last(find(costs, c3.entity_id))).toBe(""); // none

    const moves = await csv(p.manager, "/api/export/movements.csv");
    expect(cells(moves[0] ?? "").at(-1)).toBe("gl_code");
    expect(cells(moves[0] ?? "").at(-2)).toBe("count_id");
    expect(last(find(moves, rLine.entity_id))).toBe("6200"); // the line has none: the part's
    expect(last(find(moves, rOver.entity_id))).toBe("6300"); // the line's override
    expect(last(find(moves, rOpen.entity_id))).toBe(""); // the filter has no category
    expect(last(find(moves, used.entity_id))).toBe("6100"); // consumption: the work order's
    expect(last(find(moves, adjust.entity_id))).toBe("6200"); // any other reason: the part's

    const parts = await csv(p.manager, "/api/export/parts.csv");
    expect(cells(parts[0] ?? "").at(-1)).toBe("gl_code");
    expect(cells(parts[0] ?? "").at(-2)).toBe("available");
    expect(last(find(parts, ids.bearing))).toBe("6200");
    expect(last(find(parts, ids.filter))).toBe("");

    // the purchase order CSV: the line's override, else the part's category's
    const po = await p.manager.fetch(`/api/purchase-orders/${ids.po}/csv`);
    expect(po.status).toBe(200);
    const poRows = records(await text(po));
    expect(poRows[0]).toBe(PO_CSV_HEADER.join(","));
    expect(PO_CSV_HEADER.at(-1)).toBe("gl_code");
    const byPart = (code: string) => cells(poRows.find((l) => l.includes(`,${code},`)) ?? "");
    expect(byPart("B-6205").at(-1)).toBe("6200");
    expect(byPart("F-1").at(-1)).toBe("6300");
  });

  it("with custom fields the work orders' gl_code still follows id; the custom columns stay before it", async () => {
    const p = await plant();
    const { s } = p;
    const def = create(
      "custom_field_def",
      { entity: "work_order", key: "permit", label: "Safety permit", kind: "text", position: 1 },
      s.clock.now(),
    );
    await seed(s, [def]);
    const header = cells((await csv(p.manager, "/api/export/work-orders.csv"))[0] ?? "");
    expect(header.slice(-4)).toEqual(["Safety permit", "id", "gl_code", "quick_fix"]);
  });
});

describe("costs-by-gl.csv adds up to the other files (contracts §122.13, cross-check)", () => {
  interface Spec {
    labour: Array<{ minutes: number; rate: number | null; day: number; plain: boolean }>;
    costs: Array<{ cents: number; day: number; override: boolean; plain: boolean }>;
    receipts: Array<{
      qty: number;
      priceCents: number | null;
      day: number;
      part: "bearing" | "filter";
      line: boolean;
    }>;
    noise: Array<{ reason: "consumption" | "return" | "adjustment"; qty: number; day: number }>;
    struck: number[];
    from: number;
    to: number;
  }

  const arbSpec: fc.Arbitrary<Spec> = fc.record({
    labour: fc.array(
      fc.record({
        minutes: fc.integer({ min: 1, max: 480 }),
        rate: fc.option(
          fc.integer({ min: 0, max: 9000 }).map((c) => c / 100),
          { nil: null },
        ),
        day: fc.integer({ min: 0, max: 9 }),
        plain: fc.boolean(),
      }),
      { maxLength: 4 },
    ),
    costs: fc.array(
      fc.record({
        cents: fc.integer({ min: 0, max: 300_000 }),
        day: fc.integer({ min: 0, max: 9 }),
        override: fc.boolean(),
        plain: fc.boolean(),
      }),
      { maxLength: 4 },
    ),
    receipts: fc.array(
      fc.record({
        qty: fc.integer({ min: 1, max: 30 }),
        priceCents: fc.option(fc.integer({ min: 0, max: 20_000 }), { nil: null }),
        day: fc.integer({ min: 0, max: 9 }),
        part: fc.constantFrom("bearing" as const, "filter" as const),
        line: fc.boolean(),
      }),
      { maxLength: 4 },
    ),
    noise: fc.array(
      fc.record({
        reason: fc.constantFrom("consumption" as const, "return" as const, "adjustment" as const),
        qty: fc.integer({ min: 1, max: 9 }),
        day: fc.integer({ min: 0, max: 9 }),
      }),
      { maxLength: 3 },
    ),
    struck: fc.array(fc.nat(11), { maxLength: 3 }),
    from: fc.integer({ min: 0, max: 5 }),
    // always after `from` (a range that ends before it starts is refused 400)
    to: fc.integer({ min: 6, max: 11 }),
  });

  it("per site and range: Σ amount of costs-by-gl = Σ labor.cost + Σ costs.amount + Σ delta × unit_cost_at of the receipts", async () => {
    await fc.assert(
      fc.asyncProperty(arbSpec, async (spec) => {
        // lines too large to be received in full: the order stays receivable for any run
        const p = await plant({ lineQty: 100_000 });
        const { s, ids } = p;
        const at = (day: number) => Date.UTC(2026, 9, 1, 14, 0, 0) + day * DAY;
        const rows: InstanceWrite[] = [];
        spec.labour.forEach((l, i) => {
          rows.push(
            labour(p, l.plain ? ids.woPlain : ids.wo, l.minutes, at(l.day) + i, {
              ...(l.rate === null ? {} : { rate_at: l.rate }),
            }),
          );
        });
        spec.costs.forEach((c, i) => {
          rows.push(
            cost(p, c.plain ? ids.woPlain : ids.wo, c.cents / 100, at(c.day) + i, {
              ...(c.override ? { gl_code_id: ids.gl6300 } : {}),
            }),
          );
        });
        spec.receipts.forEach((r, i) => {
          rows.push(
            receipt(p, r.part === "bearing" ? ids.bearing : ids.filter, r.qty, at(r.day) + i, {
              ...(r.priceCents === null ? {} : { unit_cost_at: r.priceCents / 100 }),
              ...(r.line
                ? { po_line_id: r.part === "bearing" ? ids.lineBearing : ids.lineFilter }
                : {}),
            }),
          );
        });
        spec.noise.forEach((n, i) => {
          rows.push(
            append(
              "inventory_movement",
              {
                site_id: p.site,
                part_id: ids.bearing,
                storeroom_id: p.room,
                delta: n.reason === "consumption" ? -n.qty : n.qty,
                reason: n.reason,
                unit_cost_at: 5,
                ...(n.reason === "adjustment" ? {} : { work_order_id: ids.wo }),
              },
              at(n.day) + 100 + i,
            ),
          );
        });
        // Rows land one by one, in order; a push of the whole batch is one transaction.
        for (const row of rows) await seed(s, [row]);
        // some of them struck out again
        const struck = [...new Set(spec.struck)].filter((i) => i < rows.length);
        for (const i of struck) {
          const row = rows[i];
          if (row) await seed(s, [retractOf(row, s.clock.now())]);
        }

        const range = `from=${at(spec.from) - HOUR}&to=${at(spec.to) - HOUR}`;
        const byGl = await csv(p.manager, `/api/export/costs-by-gl.csv?${range}`);
        const sum = (lines: string[], pick: (c: string[]) => number) =>
          lines.slice(1).reduce((n, l) => n + Math.round(pick(cells(l)) * 100), 0);
        const total = sum(byGl, (c) => Number(c[7] || 0));

        const header = (lines: string[]) => cells(lines[0] ?? "");
        const labor = await csv(p.manager, `/api/export/labor.csv?${range}`);
        const costs = await csv(p.manager, `/api/export/costs.csv?${range}`);
        const moves = await csv(p.manager, `/api/export/movements.csv?${range}`);
        const laborCost = sum(labor, (c) => Number(c[header(labor).indexOf("cost")] || 0));
        const otherCost = sum(costs, (c) => Number(c[header(costs).indexOf("amount")] || 0));
        const h = header(moves);
        const received = moves
          .slice(1)
          .map(cells)
          .filter((c) => c[h.indexOf("reason")] === "receipt")
          .reduce((n, c) => {
            const price = c[h.indexOf("unit_cost_at")] ?? "";
            return price === ""
              ? n
              : n + Math.round(lineCost(Number(c[h.indexOf("delta")]), Number(price)) * 100);
          }, 0);
        expect(total).toBe(laborCost + otherCost + received);
        // and no other kind of movement is in the file
        expect(
          byGl.slice(1).every((l) => ["labour", "other", "parts"].includes(cells(l)[6] ?? "")),
        ).toBe(true);
      }),
      { numRuns: 12 },
    );
  }, 240_000);
});
