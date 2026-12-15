// Contracts §30: `GET /api/export/<dataset>.<format>` and `GET /api/export/everything.json` —
// each dataset in both formats, the human CSV (names resolved, dates in the site's zone, BOM,
// CRLF, quoting), the filters, the matrix (managers and up, only their sites), everything.json for
// administrators with the blob list, the file name and the audit.

import { SYNCED_ENTITIES, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { insertBlobRow } from "./blobs.ts";
import { CSV_COLUMNS, csvValue, downtimeOverlaps, formatExportCsv, isoInZone } from "./export.ts";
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
/** 2026-09-27 10:00 in Los Angeles (PDT, UTC-7). */
const T0 = Date.UTC(2026, 8, 27, 17, 0, 0);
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

/** Instance-signed writes (the admin endpoints' path); every one must be accepted. */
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

function number(s: TestServer, entity: string, id: string, field = "number"): string {
  const state = s.runtime.authority.store.get(entity, id);
  return String(state?.fields[field] ?? "");
}

interface Plant {
  admin: TestClient;
  manager: TestClient;
  technician: TestClient;
  site: string;
  other: string;
  ids: Record<
    | "plant"
    | "hall"
    | "machine"
    | "part"
    | "elsewhere"
    | "request"
    | "wo"
    | "openWo"
    | "stop"
    | "ongoing"
    | "schedule",
    string
  >;
}

/**
 * A plant on the main site (Los Angeles): a location tree, an asset category, a machine and its
 * part, a PM schedule, a request accepted into a work order that is done and closed, an open work
 * order, a stop with its request and work order, one still ongoing; and an asset on a second site
 * (Chicago) nobody of the main site belongs to.
 */
async function plant(s: TestServer): Promise<Plant> {
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const tech = await inviteFor(admin, "Tom Technician", "technician");
  const technician = await pairClient(s, tech.code, "phone", "tech phone");
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id;

  const t = s.clock.now();
  const other = create(
    "site",
    { org_id: org, name: "Chicago", timezone: "America/Chicago", locale: "en-US", currency: "USD" },
    t,
  );
  const plantLoc = create("location", { site_id: site, name: "Plant", code: "P" }, t);
  const hall = create(
    "location",
    { site_id: site, name: "Hall A", parent_id: plantLoc.entity_id },
    t + 1,
  );
  const category = create("category", { name: "Packaging", applies_to: "asset" }, t);
  const woCategory = create("category", { name: "Safety", applies_to: "work_order" }, t);
  // Contracts §69: the closed work order's team.
  const team = create(
    "team",
    { site_id: site, name: "Mechanics", member_ids: [tech.person_id] },
    t,
  );
  // Contracts §77: the template the closed work order was made from.
  const template = create(
    "work_order_template",
    { site_id: site, name: "Belt change", title: "Change the belt" },
    t,
  );
  await seed(s, [other, plantLoc, hall, category, woCategory, team, template]);

  const machine = create(
    "asset",
    {
      site_id: site,
      name: "Filler, rotary",
      kind: "machine",
      location_id: hall.entity_id,
      category_id: category.entity_id,
      manufacturer: 'Acme "Pro"',
      model: "RF-8",
      serial: "SN 1",
      criticality: "high",
    },
    s.clock.now(),
  );
  await seed(s, [machine]);
  const part = create(
    "asset",
    { site_id: site, name: "Sealer", kind: "sub_assembly", parent_id: machine.entity_id },
    s.clock.now(),
  );
  const elsewhere = create(
    "asset",
    { site_id: other.entity_id, name: "Chicago press" },
    s.clock.now(),
  );
  const schedule = create(
    "pm_schedule",
    {
      site_id: site,
      asset_id: machine.entity_id,
      title: "Weekly lubrication",
      interval_count: 1,
      interval_unit: "week",
      start_at: T0 + 365 * DAY,
      active: false,
    },
    s.clock.now(),
  );
  await seed(s, [part, elsewhere, schedule]);

  // A request with the machine stopped, accepted into a work order: done, then closed.
  const reqAt = s.clock.now();
  const request = create(
    "request",
    {
      site_id: site,
      asset_id: machine.entity_id,
      title: "Line stopped, cups stuck",
      status: "new",
      priority: "critical",
      reporter_id: null,
      reporter_name: "Night shift",
    },
    reqAt,
  );
  await seed(s, [request]);
  const woAt = s.clock.now();
  const wo = create(
    "work_order",
    {
      site_id: site,
      asset_id: machine.entity_id,
      title: "Free the cups",
      type: "corrective",
      status: "open",
      priority: "high",
      assignee_id: tech.person_id,
      source_request_id: request.entity_id,
      source_pm_id: schedule.entity_id,
      category_id: woCategory.entity_id,
      due_at: T0 + DAY,
      team_id: team.entity_id,
      template_id: template.entity_id,
    },
    woAt,
  );
  await seed(s, [wo]);
  const now = () => s.clock.now();
  await seed(s, [
    {
      entity: "request",
      entity_id: request.entity_id,
      kind: "update",
      payload: {
        status: "accepted",
        work_order_id: wo.entity_id,
        triaged_at: now(),
        updated_at: now(),
      },
    },
  ]);
  const stop = create(
    "downtime_event",
    {
      site_id: site,
      asset_id: machine.entity_id,
      started_at: reqAt,
      reason: "breakdown",
      request_id: request.entity_id,
      work_order_id: wo.entity_id,
    },
    now(),
  );
  await seed(s, [stop]);
  const writes: InstanceWrite[] = [];
  for (const [from, to] of [
    ["open", "in_progress"],
    ["in_progress", "done"],
  ] as const) {
    const at = now();
    const done = to === "done";
    writes.push({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: done
        ? {
            status: to,
            closed_at: at,
            cause: "Chute blocked",
            action: "Cleared, adjusted guide",
            updated_at: at,
          }
        : { status: to, updated_at: at },
    });
    writes.push(
      append(
        "wo_status_transition",
        { work_order_id: wo.entity_id, from_status: from, to_status: to },
        at,
      ),
    );
    await seed(s, writes.splice(0));
  }
  s.clock.advance(HOUR);
  const doneAt = now();
  await seed(s, [
    {
      entity: "downtime_event",
      entity_id: stop.entity_id,
      kind: "update",
      payload: { ended_at: doneAt, updated_at: doneAt },
    },
    {
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "closed", updated_at: doneAt },
    },
    append(
      "wo_status_transition",
      { work_order_id: wo.entity_id, from_status: "done", to_status: "closed" },
      doneAt,
    ),
  ]);
  const openWo = create(
    "work_order",
    { site_id: site, title: "Check guards", status: "open", priority: "low" },
    now(),
  );
  const ongoing = create(
    "downtime_event",
    { site_id: site, asset_id: part.entity_id, started_at: now(), reason: "no_material" },
    now(),
  );
  await seed(s, [openWo, ongoing]);
  s.clock.advance(30 * 60_000);

  return {
    admin,
    manager,
    technician,
    site,
    other: other.entity_id,
    ids: {
      plant: plantLoc.entity_id,
      hall: hall.entity_id,
      machine: machine.entity_id,
      part: part.entity_id,
      elsewhere: elsewhere.entity_id,
      request: request.entity_id,
      wo: wo.entity_id,
      openWo: openWo.entity_id,
      stop: stop.entity_id,
      ongoing: ongoing.entity_id,
      schedule: schedule.entity_id,
    },
  };
}

/** The CSV as records: BOM and CRLF checked, the final CRLF dropped, split on the simple commas. */
function records(text: string): string[] {
  expect(text.startsWith(BOM)).toBe(true);
  expect(text.endsWith("\r\n")).toBe(true);
  return text.slice(1, -2).split("\r\n");
}

async function get(client: TestClient, path: string): Promise<Response> {
  return await client.fetch(path);
}

/** The body as sent: `Response.text()` would drop the byte order mark. */
async function text(res: Response): Promise<string> {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
}

describe("GET /api/export/<dataset>.csv (contracts §30)", () => {
  it("assets: BOM, CRLF, the English header, names resolved, the importer's columns", async () => {
    const s = await server();
    const p = await plant(s);
    const res = await get(p.manager, "/api/export/assets.csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="lkup-assets-2026-09-27.csv"',
    );
    const lines = records(await text(res));
    expect(lines[0]).toBe(CSV_COLUMNS.assets.join(","));
    const machineCode = number(s, "asset", p.ids.machine, "code");
    const partCode = number(s, "asset", p.ids.part, "code");
    expect(lines.slice(1)).toEqual([
      // Contracts §84.2: the empty vendor and warranty after the site.
      `${machineCode},"Filler, rotary",machine,operational,high,Packaging,Plant / Hall A,,"Acme ""Pro""",RF-8,SN 1,Main site,,,,,,${p.ids.machine}`,
      `${partCode},Sealer,sub_assembly,operational,,,,${machineCode},,,,Main site,,,,,,${p.ids.part}`,
    ]);
  });

  it("vendors (contracts §84): vendors.csv with the org-wide ones first; assets.csv names the vendor and the warranty's last day", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const org = create("vendor", { site_id: null, name: "Global Bearings" }, t);
    const acme = create(
      "vendor",
      {
        site_id: p.site,
        name: "Acme, Inc.",
        contact: "Dana Ruiz",
        phone: "+1 555 0100",
        email: "service@acme.example",
        website: "acme.example",
        note: "Call before 3 pm",
      },
      t + 1,
    );
    const windy = create("vendor", { site_id: p.other, name: "Windy City Service" }, t + 2);
    await seed(s, [org, acme, windy]);
    // 2027-03-12 ends at 23:59:59.999 in Los Angeles (PST, UTC−8)
    const until = Date.UTC(2027, 2, 13, 7, 59, 59, 999);
    await seed(s, [
      {
        entity: "asset",
        entity_id: p.ids.machine,
        kind: "update",
        payload: { vendor_id: acme.entity_id, warranty_until: until, updated_at: t + 3 },
      },
    ]);
    const vendors = records(await text(await get(p.manager, "/api/export/vendors.csv")));
    expect(vendors).toEqual([
      CSV_COLUMNS.vendors.join(","),
      `Global Bearings,All sites,,,,,,${org.entity_id}`,
      // the formula guard (contracts §30) quotes a leading `+`; the vendor import takes it off
      `"Acme, Inc.",Main site,Dana Ruiz,'+1 555 0100,service@acme.example,acme.example,Call before 3 pm,${acme.entity_id}`,
    ]);
    const assets = records(await text(await get(p.manager, "/api/export/assets.csv")));
    // Contracts §102.5: the purchase columns follow the warranty, before `id`.
    expect(assets[0]?.split(",").slice(-6)).toEqual([
      "vendor",
      "warranty_until",
      "purchase_date",
      "purchase_cost",
      "expected_life_months",
      "id",
    ]);
    expect(assets.find((l) => l.endsWith(p.ids.machine))).toContain(
      `,Main site,"Acme, Inc.",2027-03-12,,,,${p.ids.machine}`,
    );
  });

  it("assets.csv writes the purchase day, its cost to the cent and the expected life (contracts §102.5)", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    await seed(s, [
      {
        entity: "asset",
        entity_id: p.ids.machine,
        kind: "update",
        payload: {
          purchase_date: "2024-02-29",
          purchase_cost: 18500.5,
          expected_life_months: 120,
          updated_at: t + 1,
        },
      },
    ]);
    const assets = records(await text(await get(p.manager, "/api/export/assets.csv")));
    expect(assets.find((l) => l.endsWith(p.ids.machine))).toContain(
      `,2024-02-29,18500.50,120,${p.ids.machine}`,
    );
  });

  it("vendor prices (contracts §101.5): vendor-parts.csv with the org-wide offers first, the price to four places, preferred as yes", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const org = create("vendor", { site_id: null, name: "Global Bearings" }, t);
    const acme = create("vendor", { site_id: p.site, name: "Acme, Inc." }, t + 1);
    const belt = create("part", { site_id: p.site, code: "P-0101", name: "Belt" }, t + 2);
    const bearing = create("part", { site_id: null, code: "P-0102", name: "Bearing 6204" }, t + 3);
    const elsewhere = create("part", { site_id: p.other, code: "P-0103", name: "Oil" }, t + 4);
    const windy = create("vendor", { site_id: p.other, name: "Windy City Service" }, t + 5);
    await seed(s, [org, acme, belt, bearing, elsewhere, windy]);
    const o1 = create(
      "vendor_part",
      {
        site_id: p.site,
        part_id: belt.entity_id,
        vendor_id: acme.entity_id,
        vendor_part_no: "AC-77",
        unit_price: 12.5,
        lead_time_days: 5,
        min_order_qty: 10,
        preferred: true,
      },
      t + 6,
    );
    const o2 = create(
      "vendor_part",
      {
        site_id: null,
        part_id: bearing.entity_id,
        vendor_id: org.entity_id,
        unit_price: 0.0351,
        note: "Box of 10",
      },
      t + 7,
    );
    const o3 = create(
      "vendor_part",
      { site_id: p.other, part_id: elsewhere.entity_id, vendor_id: windy.entity_id },
      t + 8,
    );
    await seed(s, [o1, o2, o3]);
    const lines = records(await text(await get(p.manager, "/api/export/vendor-parts.csv")));
    expect(lines).toEqual([
      CSV_COLUMNS["vendor-parts"].join(","),
      `P-0102,Bearing 6204,Global Bearings,All sites,,0.0351,,,,Box of 10,${o2.entity_id}`,
      `P-0101,Belt,"Acme, Inc.",Main site,AC-77,12.50,5,10,yes,,${o1.entity_id}`,
    ]);
  });

  it("work orders: number, assignee, dates in the site's zone, done and closed from the transitions", async () => {
    const s = await server();
    const p = await plant(s);
    const res = await get(p.manager, "/api/export/work-orders.csv");
    expect(res.status).toBe(200);
    const [header, first, second, ...rest] = records(await text(res));
    expect(rest).toEqual([]);
    expect(header).toBe(CSV_COLUMNS["work-orders"].join(","));
    // Dates in the site's zone (Los Angeles, PDT); done_at from the done transition, closed_at
    // an hour later from the closed one.
    const la = (ms: unknown) => isoInZone(Number(ms), "America/Los_Angeles");
    const fields = s.runtime.authority.store.get("work_order", p.ids.wo)?.fields ?? {};
    const transitions = [...s.runtime.authority.store.scan("wo_status_transition")];
    const doneAt = transitions.find((t) => t.fields.to_status === "done")?.fields.at;
    const closedAt = transitions.find((t) => t.fields.to_status === "closed")?.fields.at;
    expect(Number(closedAt) - Number(doneAt)).toBeGreaterThanOrEqual(HOUR);
    expect(first).toBe(
      [
        number(s, "work_order", p.ids.wo),
        "Free the cups,corrective,closed,high,Safety",
        number(s, "asset", p.ids.machine, "code"),
        '"Filler, rotary"',
        // contracts §62.5: every asset of the work order (no round here: the main one)
        number(s, "asset", p.ids.machine, "code"),
        "Tom Technician",
        la(fields.created_at),
        "2026-09-28T10:00:00-07:00",
        la(doneAt),
        la(closedAt),
        // contracts §55: no failure codes on this one
        ',Chute blocked,"Cleared, adjusted guide",,,',
        number(s, "request", p.ids.request),
        "Weekly lubrication",
        // contracts §58.5: no procedure behind its checklist
        "",
        // source_work_order, helpers, the five cost columns (contracts §40) and the estimate
        // (contracts §64): nothing yet
        ",,,,,,,",
        // contracts §69.4: the team's name
        "Mechanics",
        // contracts §77.4: the template's name
        "Belt change",
        // contracts §78.5: no hold
        "",
        // contracts §82: not imported — no external ref, no reported time
        "",
        "",
        // contracts §89.2: it asked for no scan
        "",
        // contracts §97.3: no parent
        "",
        p.ids.wo,
        // contracts §122.13: no GL code mapped, after `id`
        "",
        // contracts §169.5: not a quick fix, the last column
        "",
      ].join(","),
    );
    expect(la(fields.created_at)).toMatch(/^2026-09-27T10:00:\d\d-07:00$/);
    expect(second).toContain(",Check guards,corrective,open,low,");
    expect(second).toMatch(/,open,low,,,,,,2026-09-27T\d\d:\d\d:\d\d-07:00,,,,,,,,,,,,,,,,/);
  });

  it("the requests file names the kind of each row and the work orders file marks a quick fix (contracts §169.5)", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const remark = (title: string, floor: boolean, at: number) =>
      create(
        "request",
        { site_id: p.site, kind: "remark", floor_only: floor, title, status: "new" },
        at,
      );
    const open = remark("Belt squeaks", false, t);
    const floor = remark("Guard is loose", true, t + 1);
    const quick = create(
      "work_order",
      {
        site_id: p.site,
        title: "Quick fix: belt",
        type: "corrective",
        status: "done",
        quick_fix: true,
        closed_at: t,
      },
      t + 2,
    );
    await seed(s, [open, floor, quick]);

    const header = (rows: string[]) => (rows[0] ?? "").replace("\uFEFF", "").split(",");
    // both columns close the row (and no cell after the id holds a comma)
    const cell = (rows: string[], id: string, _column: string) =>
      (rows.find((l) => l.includes(id)) ?? "").split(",").at(-1);

    // an administrator's file carries every remark, a manager's leaves the floor-only one out
    const forAdmin = records(await text(await get(p.admin, "/api/export/requests.csv")));
    const forManager = records(await text(await get(p.manager, "/api/export/requests.csv")));
    expect(header(forAdmin).at(-1)).toBe("kind");
    expect(cell(forAdmin, open.entity_id, "kind")).toBe("remark");
    expect(cell(forAdmin, floor.entity_id, "kind")).toBe("remark");
    expect(cell(forAdmin, p.ids.request, "kind")).toBe("request");
    expect(cell(forManager, open.entity_id, "kind")).toBe("remark");
    expect(forManager.some((l) => l.includes(floor.entity_id))).toBe(false);
    expect(forManager.join("\n")).not.toContain("Guard is loose");

    const orders = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    expect(header(orders).at(-1)).toBe("quick_fix");
    expect(cell(orders, quick.entity_id, "quick_fix")).toBe("yes");
    expect(cell(orders, p.ids.wo, "quick_fix")).toBe("");
    expect(cell(orders, p.ids.openWo, "quick_fix")).toBe("");
  });

  it("work orders: hold_reason_label names a configurable reason, else the built-in code (contracts §78.5)", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const def = create("hold_reason_def", { site_id: p.site, label: "QA hold" }, t);
    await seed(s, [def]);
    const held = create(
      "work_order",
      { site_id: p.site, title: "Held for QA", status: "open" },
      s.clock.now(),
    );
    const parts = create(
      "work_order",
      { site_id: p.site, title: "Held for parts", status: "open" },
      s.clock.now() + 1,
    );
    await seed(s, [held, parts]);
    const update = (id: string, payload: Record<string, unknown>): InstanceWrite => ({
      entity: "work_order",
      entity_id: id,
      kind: "update",
      payload: { ...payload, updated_at: s.clock.now() },
    });
    for (const [id, reason, defId] of [
      [held.entity_id, "other", def.entity_id],
      [parts.entity_id, "waiting_parts", null],
    ] as const) {
      // the status machine: open → in_progress → on_hold
      await seed(s, [update(id, { status: "in_progress" })]);
      await seed(s, [
        update(id, {
          status: "on_hold",
          hold_reason: reason,
          ...(defId ? { hold_reason_def_id: defId } : {}),
        }),
      ]);
    }
    const lines = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    // contracts §122.13: `gl_code` follows `id`, empty here
    const row = (id: string) => lines.find((l) => l.endsWith(`,${id},,`)) ?? "";
    // §82, §89, §97.3: empty external_ref, reported_at, scan and parent before the id (the
    // parent column of §97.3 added one more empty cell to each pattern)
    expect(row(held.entity_id)).toMatch(/,other,.*,QA hold,,,,,[0-9A-Z]{26},,$/);
    expect(row(parts.entity_id)).toMatch(/,waiting_parts,.*,waiting_parts,,,,,[0-9A-Z]{26},,$/);
    expect(row(p.ids.wo)).toMatch(/,Belt change,,,,,,[0-9A-Z]{26},,$/);
  });

  it("downtime: reason_label names a configurable reason, else the built-in code (contracts §86.2)", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const def = create(
      "downtime_reason_def",
      { site_id: null, label: "Mould change", planned: true },
      t,
    );
    await seed(s, [def]);
    const mould = create(
      "downtime_event",
      {
        site_id: p.site,
        asset_id: p.ids.machine,
        started_at: t,
        ended_at: t + 60_000,
        reason: "other",
        reason_def_id: def.entity_id,
      },
      s.clock.now(),
    );
    const plain = create(
      "downtime_event",
      {
        site_id: p.site,
        asset_id: p.ids.machine,
        started_at: t,
        ended_at: t + 60_000,
        reason: "other",
      },
      s.clock.now() + 1,
    );
    await seed(s, [mould, plain]);
    const lines = records(await text(await get(p.manager, "/api/export/downtime.csv")));
    const row = (id: string) => lines.find((l) => l.endsWith(`,${id}`)) ?? "";
    expect(row(mould.entity_id)).toMatch(/,other,.*,Mould change,[0-9A-Z]{26}$/);
    expect(row(plain.entity_id)).toMatch(/,other,.*,other,[0-9A-Z]{26}$/);
  });

  it("meters and readings: the latest reading per meter, readings by read_at, retracted ones left out (contracts §38)", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const hours = create(
      "meter",
      { site_id: p.site, asset_id: p.ids.machine, name: "Run hours", unit: "h" },
      t,
    );
    const temp = create(
      "meter",
      {
        site_id: p.site,
        asset_id: p.ids.part,
        name: "Oil temperature",
        unit: "°C",
        kind: "gauge",
      },
      t,
    );
    await seed(s, [hours, temp]);
    const reading = (meter: InstanceWrite, value: number, readAt: number, extra = {}) =>
      append(
        "meter_reading",
        { site_id: p.site, meter_id: meter.entity_id, value, read_at: readAt, ...extra },
        readAt,
      );
    const r1 = reading(hours, 1200, T0 - 2 * DAY);
    const r2 = reading(hours, 1212.25, T0 - DAY, { work_order_id: p.ids.wo, note: "After the PM" });
    const r3 = reading(hours, 0, T0, { reset: true });
    const gauge = reading(temp, 61.5, T0 - HOUR);
    await seed(s, [r1, r2, r3, gauge]);
    // a retracted reading: the manager corrects the gauge
    await seed(s, [
      {
        entity: "meter_reading",
        entity_id: ulid(T0 + 1),
        kind: "retract",
        payload: {
          by: SYSTEM_ACTOR_ID,
          at: T0 + 1,
          site_id: p.site,
          meter_id: temp.entity_id,
          value: 62,
          read_at: T0 - HOUR,
          retracts: gauge.entity_id,
        },
      },
    ]);
    const machineCode = number(s, "asset", p.ids.machine, "code");
    const partCode = number(s, "asset", p.ids.part, "code");
    const meters = records(await text(await get(p.manager, "/api/export/meters.csv")));
    expect(meters[0]).toBe(CSV_COLUMNS.meters.join(","));
    expect(meters.slice(1)).toEqual([
      `${machineCode},Run hours,h,counter,0,${isoInZone(T0, "America/Los_Angeles")},${hours.entity_id}`,
      `${partCode},Oil temperature,°C,gauge,62,${isoInZone(T0 - HOUR, "America/Los_Angeles")},${temp.entity_id}`,
    ]);
    const readings = records(await text(await get(p.manager, "/api/export/meter-readings.csv")));
    expect(readings[0]).toBe(CSV_COLUMNS["meter-readings"].join(","));
    const la = (ms: number) => isoInZone(ms, "America/Los_Angeles");
    const retraction = [...s.runtime.authority.store.scan("meter_reading")].find(
      (r) => r.fields.value === 62,
    );
    expect(readings.slice(1)).toEqual([
      `${la(T0 - 2 * DAY)},${machineCode},Run hours,1200,h,false,,,,${r1.entity_id}`,
      `${la(T0 - DAY)},${machineCode},Run hours,1212.25,h,false,${number(s, "work_order", p.ids.wo)},,After the PM,${r2.entity_id}`,
      `${la(T0 - HOUR)},${partCode},Oil temperature,62,°C,false,,,,${retraction?.entity_id}`,
      `${la(T0)},${machineCode},Run hours,0,h,true,,,,${r3.entity_id}`,
    ]);
    // the range is by read_at; deleted=1 brings the retracted reading back
    const ids = async (path: string) =>
      (((await (await get(p.manager, path)).json()) as { rows: { id: string }[] }).rows ?? []).map(
        (r) => r.id,
      );
    expect(await ids(`/api/export/meter-readings.json?from=${T0 - DAY}`)).toEqual([
      r2.entity_id,
      retraction?.entity_id,
      r3.entity_id,
    ]);
    expect(await ids(`/api/export/meter-readings.json?to=${T0 - DAY}`)).toEqual([r1.entity_id]);
    expect(await ids("/api/export/meter-readings.json?deleted=1")).toHaveLength(5);
    // a technician is refused like every export
    expect((await get(p.technician, "/api/export/meters.csv")).status).toBe(403);
  });

  it("a stop with no reason exports as unspecified (contracts §144)", async () => {
    const s = await server();
    const p = await plant(s);
    const bare = create(
      "downtime_event",
      {
        site_id: p.site,
        asset_id: p.ids.machine,
        started_at: T0 - 3 * DAY,
        ended_at: T0 - 3 * DAY + HOUR,
      },
      s.clock.now(),
    );
    await seed(s, [bare]);
    const down = records(await text(await get(p.manager, "/api/export/downtime.csv")));
    const row = down.find((r) => r.endsWith(`,${bare.entity_id}`));
    expect(row?.endsWith(`,unspecified,${bare.entity_id}`)).toBe(true);
    expect(row).toContain(",60,unspecified,");
  });

  it("requests and downtime: reporter, triage, linked numbers, durations (ongoing up to now)", async () => {
    const s = await server();
    const p = await plant(s);
    const req = records(await text(await get(p.manager, "/api/export/requests.csv")));
    expect(req[0]).toBe(CSV_COLUMNS.requests.join(","));
    expect(req).toHaveLength(2);
    expect(req[1]).toMatch(
      new RegExp(
        `^${number(s, "request", p.ids.request)},"Line stopped, cups stuck",accepted,critical,` +
          `${number(s, "asset", p.ids.machine, "code")},Night shift,2026-09-27T10:00:\\d\\d-07:00,` +
          `2026-09-27T10:00:\\d\\d-07:00,${number(s, "work_order", p.ids.wo)},,${p.ids.request},request$`,
      ),
    );

    const down = records(await text(await get(p.manager, "/api/export/downtime.csv")));
    expect(down[0]).toBe(CSV_COLUMNS.downtime.join(","));
    expect(down).toHaveLength(3);
    const ended = (down[1] ?? "").split(",");
    expect(ended[0]).toBe(number(s, "asset", p.ids.machine, "code"));
    expect(Number(ended[5])).toBeGreaterThanOrEqual(60);
    expect(down[1]).toContain(`,breakdown,,${number(s, "request", p.ids.request)},`);
    // Contracts §86.2: `reason_label` before `id` (the built-in code without a def of our own).
    expect(down[1]?.endsWith(`,${number(s, "work_order", p.ids.wo)},breakdown,${p.ids.stop}`)).toBe(
      true,
    );
    // The ongoing stop has no end and counts up to now (30 minutes).
    expect(down[2]).toMatch(/^[^,]*,Sealer,2026-09-27T\S+-07:00,,30,no_material,,,,/);
  });

  it("procedures (contracts §58.5): the ones for all sites and the site's, items without sections, the work order's copy by title", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const lockout = create(
      "procedure",
      {
        site_id: null,
        title: "Lockout, tagout",
        checklist: {
          version: 2,
          items: [
            { id: "s", label: "Before work", kind: "section" },
            { id: "a", label: "Energy isolated", kind: "pass_fail" },
            { id: "b", label: "Tag hung", kind: "pass_fail" },
            { id: "sig", label: "Technician", kind: "signature", required: true },
          ],
        },
      },
      t,
    );
    const guard = create(
      "procedure",
      {
        site_id: p.site,
        title: "Guard check",
        active: false,
        checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      },
      t + 1,
    );
    const chicago = create(
      "procedure",
      {
        site_id: p.other,
        title: "Chicago only",
        checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      },
      t + 2,
    );
    const wo = create(
      "work_order",
      {
        site_id: p.site,
        title: "Isolate the filler",
        procedure_id: lockout.entity_id,
        checklist_snapshot: {
          version: 2,
          items: [{ id: "a", label: "Energy isolated", kind: "pass_fail" }],
          procedure_id: lockout.entity_id,
          procedure_title: "Lockout, tagout",
        },
      },
      t + 3,
    );
    await seed(s, [lockout, guard, chicago, wo]);
    // renamed afterwards: the work order keeps the title of its copy
    await seed(s, [
      {
        entity: "procedure",
        entity_id: lockout.entity_id,
        kind: "update",
        payload: { title: "Lockout (2026)", updated_at: t + 10 },
      },
    ]);

    const lines = records(await text(await get(p.manager, "/api/export/procedures.csv")));
    expect(lines[0]).toBe(CSV_COLUMNS.procedures.join(","));
    const la = (ms: number) => isoInZone(ms, "America/Los_Angeles");
    expect(lines.slice(1)).toEqual([
      `Lockout (2026),All sites,3,true,${la(t + 10)},${lockout.entity_id}`,
      `Guard check,Main site,1,false,${la(t + 1)},${guard.entity_id}`,
    ]);
    // one site: its own and the ones for all sites
    const one = records(
      await text(await get(p.manager, `/api/export/procedures.csv?site=${p.site}`)),
    );
    expect(one).toHaveLength(3);
    const json = (await (await get(p.manager, "/api/export/procedures.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.map((r) => r.id)).toEqual([lockout.entity_id, guard.entity_id]);
    expect(json.rows[0]?.checklist).toMatchObject({ version: 2 });

    const orders = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    const header = orders[0]?.split(",") ?? [];
    expect(header.indexOf("procedure")).toBe(header.indexOf("pm_schedule") + 1);
    // the copy's title (quoted: it holds a comma), not the procedure's title now
    expect(orders.find((l) => l.endsWith(`${wo.entity_id},,`))).toContain(',"Lockout, tagout",');
    expect((await get(p.technician, "/api/export/procedures.csv")).status).toBe(403);
  });

  it("locations: code, name, the path, the site", async () => {
    const s = await server();
    const p = await plant(s);
    const lines = records(await text(await get(p.manager, "/api/export/locations.csv")));
    expect(lines).toEqual([
      "code,name,path,site,id",
      `P,Plant,Plant,Main site,${p.ids.plant}`,
      `,Hall A,Plant / Hall A,Main site,${p.ids.hall}`,
    ]);
  });

  it("custom fields (contracts §41): one column per live definition after the fixed ones, custom: { key: value } in JSON", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const voltage = create(
      "custom_field_def",
      {
        entity: "asset",
        key: "voltage",
        label: "Voltage",
        kind: "select",
        options: ["480 V"],
        position: 2,
      },
      t,
    );
    const commissioned = create(
      "custom_field_def",
      { entity: "asset", key: "commissioned", label: "Commissioned", kind: "date", position: 1 },
      t + 1,
    );
    const retired = create(
      "custom_field_def",
      { entity: "asset", key: "old", label: "Old", kind: "text" },
      t + 2,
    );
    const permit = create(
      "custom_field_def",
      {
        entity: "work_order",
        key: "safety_permit",
        label: "Safety permit",
        kind: "boolean",
        required_on_close: true,
      },
      t + 3,
    );
    const cause = create(
      "custom_field_def",
      {
        entity: "work_order",
        key: "cause_code",
        label: "Cause code",
        kind: "select",
        options: ["MECH", "ELEC"],
      },
      t + 4,
    );
    await seed(s, [voltage, commissioned, retired, permit, cause]);
    const value = (def: InstanceWrite, entity: string, entityId: string, v: unknown, at: number) =>
      create(
        "custom_field_value",
        { site_id: p.site, entity, entity_id: entityId, def_id: def.entity_id, value: v },
        at,
      );
    const now = s.clock.now();
    await seed(s, [
      value(voltage, "asset", p.ids.machine, "480 V", now),
      // 2026-09-15 in Los Angeles
      value(commissioned, "asset", p.ids.machine, Date.UTC(2026, 8, 15, 12), now + 1),
      value(retired, "asset", p.ids.machine, "gone", now + 2),
      value(permit, "work_order", p.ids.wo, true, now + 3),
      value(cause, "work_order", p.ids.wo, "MECH", now + 4),
      {
        entity: "custom_field_def",
        entity_id: retired.entity_id,
        kind: "delete",
        payload: { deleted_at: now + 5 },
      },
    ]);

    /** The fixed header with the custom labels before `id`. */
    const withCustom = (
      dataset: keyof typeof CSV_COLUMNS,
      labels: string[],
      tail: string[] = [],
    ) => {
      // contracts §122.13: a later column (`gl_code`) may follow `id`; the custom ones go before it
      const fixed = CSV_COLUMNS[dataset];
      const at = fixed.indexOf("id");
      return [...fixed.slice(0, at), ...labels, ...fixed.slice(at), ...tail].join(",");
    };
    const assets = records(await text(await get(p.manager, "/api/export/assets.csv")));
    // the columns follow the positions: Commissioned (1) before Voltage (2); the deleted one is gone
    expect(assets[0]).toBe(withCustom("assets", ["Commissioned", "Voltage"]));
    const machineCode = number(s, "asset", p.ids.machine, "code");
    expect(assets[1]).toBe(
      `${machineCode},"Filler, rotary",machine,operational,high,Packaging,Plant / Hall A,,"Acme ""Pro""",RF-8,SN 1,Main site,,,,,,2026-09-15,480 V,${p.ids.machine}`,
    );
    expect(assets[2]?.endsWith(`Main site,,,,,,,,${p.ids.part}`)).toBe(true);
    const deleted = records(await text(await get(p.manager, "/api/export/assets.csv?deleted=1")));
    expect(deleted[0]).toBe(withCustom("assets", ["Commissioned", "Voltage"], ["deleted_at"]));

    const orders = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    // equal positions sort by label
    expect(orders[0]).toBe(withCustom("work-orders", ["Cause code", "Safety permit"]));
    // contracts §122.13: `gl_code` follows `id`, after the custom fields, empty here
    expect(orders[1]?.endsWith(`,MECH,true,${p.ids.wo},,`)).toBe(true);
    expect(orders[2]?.endsWith(`,,,${p.ids.openWo},,`)).toBe(true);

    const json = (await (await get(p.manager, "/api/export/assets.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.find((r) => r.id === p.ids.machine)?.custom).toEqual({
      commissioned: Date.UTC(2026, 8, 15, 12),
      voltage: "480 V",
    });
    expect(json.rows.find((r) => r.id === p.ids.part)?.custom).toEqual({
      commissioned: null,
      voltage: null,
    });
    const woJson = (await (await get(p.manager, "/api/export/work-orders.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(woJson.rows.find((r) => r.id === p.ids.wo)?.custom).toEqual({
      safety_permit: true,
      cause_code: "MECH",
    });
    // everything.json has both tables, the deleted definition and its value included
    const everything = (await (await get(p.admin, "/api/export/everything.json")).json()) as {
      entities: Record<string, Array<Record<string, unknown>>>;
    };
    expect(everything.entities.custom_field_def).toHaveLength(5);
    expect(everything.entities.custom_field_value).toHaveLength(5);
    // no definitions: the header is the fixed one (the other tests rely on it)
    expect(records(await text(await get(p.manager, "/api/export/locations.csv")))[0]).toBe(
      CSV_COLUMNS.locations.join(","),
    );
  });

  it("JSON: { exported_at, dataset, site_ids, rows } with the raw fields", async () => {
    const s = await server();
    const p = await plant(s);
    const res = await get(p.manager, "/api/export/work-orders.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="lkup-work-orders-2026-09-27.json"',
    );
    const body = (await res.json()) as {
      exported_at: number;
      dataset: string;
      site_ids: string[];
      rows: Array<Record<string, unknown>>;
    };
    expect(body.exported_at).toBe(s.clock.now());
    expect(body.dataset).toBe("work-orders");
    expect(body.site_ids).toEqual([p.site]);
    expect(body.rows.map((r) => r.id)).toEqual([p.ids.wo, p.ids.openWo]);
    expect(body.rows[0]).toMatchObject({
      site_id: p.site,
      status: "closed",
      assignee_id: p.technician.person_id,
      source_request_id: p.ids.request,
      due_at: T0 + DAY,
    });
    for (const dataset of ["assets", "locations", "requests", "downtime"]) {
      const r = await get(p.manager, `/api/export/${dataset}.json`);
      expect(r.status).toBe(200);
      const json = (await r.json()) as { dataset: string; rows: unknown[] };
      expect(json.dataset).toBe(dataset);
      expect(json.rows.length).toBeGreaterThan(0);
    }
  });
});

describe("export filters", () => {
  it("from / to: work orders and requests by created_at, downtime by overlap", async () => {
    const s = await server();
    const p = await plant(s);
    const wo = s.runtime.authority.store.get("work_order", p.ids.openWo);
    const openCreated = Number(wo?.fields.created_at);
    const json = async (path: string) =>
      ((await (await get(p.manager, path)).json()) as { rows: Array<{ id: string }> }).rows.map(
        (r) => r.id,
      );
    expect(await json(`/api/export/work-orders.json?from=${openCreated}`)).toEqual([p.ids.openWo]);
    expect(await json(`/api/export/work-orders.json?to=${openCreated}`)).toEqual([p.ids.wo]);
    expect(await json(`/api/export/requests.json?from=${openCreated}`)).toEqual([]);
    // The ongoing stop overlaps any range up to now; the ended one only before its end.
    const ended = Number(
      s.runtime.authority.store.get("downtime_event", p.ids.stop)?.fields.ended_at,
    );
    expect(await json(`/api/export/downtime.json?from=${ended + 1}`)).toEqual([p.ids.ongoing]);
    expect(await json(`/api/export/downtime.json?from=${T0}&to=${T0 + 60_000}`)).toEqual([
      p.ids.stop,
    ]);
    expect(await json(`/api/export/downtime.json?from=${s.clock.now() + DAY}`)).toEqual([]);
    // Assets and locations have no dates: the range does not apply to them.
    expect(await json(`/api/export/assets.json?from=${s.clock.now() + DAY}`)).toHaveLength(2);
  });

  it("deleted=1 adds the soft-deleted rows with a deleted_at column", async () => {
    const s = await server();
    const p = await plant(s);
    const at = s.clock.now();
    await seed(s, [
      { entity: "asset", entity_id: p.ids.part, kind: "delete", payload: { deleted_at: at } },
    ]);
    const without = records(await text(await get(p.manager, "/api/export/assets.csv")));
    expect(without).toHaveLength(2);
    expect(without[0]?.endsWith(",id")).toBe(true);
    const withDeleted = records(
      await text(await get(p.manager, "/api/export/assets.csv?deleted=1")),
    );
    expect(withDeleted).toHaveLength(3);
    expect(withDeleted[0]?.endsWith(",id,deleted_at")).toBe(true);
    expect(withDeleted[1]?.endsWith(`,${p.ids.machine},`)).toBe(true);
    expect(withDeleted[2]).toMatch(new RegExp(`,${p.ids.part},2026-09-27T\\S+-07:00$`));
    const json = (await (await get(p.manager, "/api/export/assets.json")).json()) as {
      rows: unknown[];
    };
    expect(json.rows).toHaveLength(1);
  });

  it("site: one of the actor's sites; malformed values are 400, unknown files 404", async () => {
    const s = await server();
    const p = await plant(s);
    const ok = await get(p.manager, `/api/export/assets.json?site=${p.site}`);
    expect(((await ok.json()) as { site_ids: string[] }).site_ids).toEqual([p.site]);
    expect((await get(p.manager, `/api/export/assets.csv?site=${p.other}`)).status).toBe(403);
    for (const query of ["from=yesterday", "to=-1", "deleted=maybe", `from=${T0}&to=${T0 - 1}`]) {
      const res = await get(p.manager, `/api/export/work-orders.csv?${query}`);
      expect(res.status, query).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid" });
    }
    for (const file of ["widgets.csv", "assets.xls", "assets", "everything.csv"]) {
      expect((await get(p.manager, `/api/export/${file}`)).status, file).toBe(404);
    }
  });
});

describe("who may export", () => {
  it("managers and up; a technician and an operator are refused; no session is 401", async () => {
    const s = await server();
    const p = await plant(s);
    const op = await inviteFor(p.admin, "Olga Operator", "operator");
    const operator = await pairClient(s, op.code);
    for (const client of [p.technician, operator]) {
      for (const file of ["work-orders.csv", "assets.json", "everything.json"]) {
        const res = await get(client, `/api/export/${file}`);
        expect(res.status, `${client.role} ${file}`).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden" });
      }
    }
    expect((await s.app.request("/api/export/assets.csv")).status).toBe(401);
    expect((await get(p.admin, "/api/export/assets.csv")).status).toBe(200);
  });

  it("a manager sees only the rows of their sites", async () => {
    const s = await server();
    const p = await plant(s);
    const body = (await (await get(p.manager, "/api/export/assets.json")).json()) as {
      site_ids: string[];
      rows: Array<{ id: string; site_id: string }>;
    };
    expect(body.site_ids).toEqual([p.site]);
    expect(body.rows.map((r) => r.id).sort()).toEqual([p.ids.machine, p.ids.part].sort());
    const csv = await (await get(p.manager, "/api/export/assets.csv")).text();
    expect(csv).not.toContain("Chicago press");
  });

  it("the old client is refused by the version gate before the session check", async () => {
    const s = await createTestServer({
      clock: new testkit.ManualClock(T0),
      minClientVersion: "9.0.0",
    });
    servers.push(s);
    const res = await s.app.request("/api/export/assets.csv", {
      headers: { "X-Lkup-Client": "1.0.0" },
    });
    expect(res.status).toBe(426);
  });
});

describe("GET /api/export/everything.json (plan 7)", () => {
  it("admins only: every synced entity they read, raw, the blob list, one audit row", async () => {
    const s = await server();
    const p = await plant(s);
    const sha = "a".repeat(64);
    const manual = "b".repeat(64);
    for (const [hash, size, mime] of [
      [sha, 1234, "image/jpeg"],
      [manual, 99_000, "application/pdf"],
      ["c".repeat(64), 5, "text/plain"],
    ] as const) {
      insertBlobRow(s.runtime.db, {
        sha256: hash,
        size,
        mime,
        created_at: s.clock.now(),
        created_by: p.admin.person_id,
      });
    }
    const at = s.clock.now();
    // A photo on the machine and a manual (a document with one revision, contracts §27).
    const doc = create("document", { site_id: p.site, title: "Filler manual" }, at);
    const revision = append(
      "document_revision",
      {
        document_id: doc.entity_id,
        blob_sha: manual,
        file_name: "manual.pdf",
        mime: "application/pdf",
        size: 99_000,
      },
      at,
    );
    await seed(s, [
      append("attachment_link", { entity: "asset", entity_id: p.ids.machine, blob_sha: sha }, at),
      doc,
      revision,
    ]);

    expect((await get(p.manager, "/api/export/everything.json")).status).toBe(403);
    const res = await get(p.admin, "/api/export/everything.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="lkup-everything-2026-09-27.json"',
    );
    const body = (await res.json()) as {
      exported_at: number;
      dataset: string;
      site_ids: string[];
      entities: Record<string, Array<Record<string, unknown>>>;
      blobs: unknown[];
    };
    expect(body.dataset).toBe("everything");
    expect(body.site_ids).toEqual([p.site]);
    // Every synced table of the registry is there, empty ones too.
    for (const entity of SYNCED_ENTITIES) {
      expect(Array.isArray(body.entities[entity]), entity).toBe(true);
    }
    expect(Object.keys(body.entities).sort()).toEqual([...SYNCED_ENTITIES].sort());
    expect(body.entities.comment).toEqual([]);
    expect(body.entities.document?.map((d) => d.id)).toEqual([doc.entity_id]);
    expect(body.entities.document_revision?.[0]).toMatchObject({
      id: revision.entity_id,
      blob_sha: manual,
    });
    expect(body.entities.asset?.map((a) => a.id).sort()).toEqual(
      [p.ids.machine, p.ids.part].sort(),
    );
    expect(body.entities.site?.map((a) => a.id).sort()).toEqual([p.site, p.other].sort());
    expect(body.entities.wo_status_transition).toHaveLength(3);
    expect(body.entities.wo_status_transition?.[0]).toMatchObject({
      work_order_id: p.ids.wo,
      retracted_by: null,
    });
    expect(body.entities.pm_schedule?.[0]).toMatchObject({ id: p.ids.schedule, active: false });
    // The blobs the rows name (a photo, a revision), not every blob of the server.
    expect(body.blobs).toEqual([
      { sha256: sha, size: 1234, mime: "image/jpeg" },
      { sha256: manual, size: 99_000, mime: "application/pdf" },
    ]);

    const audit = s.runtime.listAudit(5).filter((e) => e.what === "export");
    expect(audit[0]).toMatchObject({
      who: p.admin.person_id,
      detail: { dataset: "everything", format: "json" },
    });
    expect(Number(audit[0]?.detail?.rows)).toBeGreaterThan(10);
  });

  it("every export is audited with the dataset, the format and the row count", async () => {
    const s = await server();
    const p = await plant(s);
    await get(p.manager, "/api/export/requests.csv");
    await get(p.manager, "/api/export/assets.json");
    await get(p.technician, "/api/export/assets.json");
    const audit = s.runtime.listAudit(10).filter((e) => e.what === "export");
    expect(audit.map((e) => e.detail)).toEqual([
      { dataset: "assets", format: "json", rows: 2 },
      { dataset: "requests", format: "csv", rows: 1 },
    ]);
    expect(audit.every((e) => e.who === p.manager.person_id)).toBe(true);
  });
});

describe("parts and movements (contracts §35)", () => {
  it("parts: the importer's columns with the stock and the compatible machines; movements: the live rows in time order", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const t = s.clock.now();
    const bearings = create("category", { name: "Bearings", applies_to: "part" }, t);
    const bearing = create(
      "part",
      {
        site_id: p.site,
        code: "P-0007",
        name: "Bearing 6205-2RS",
        manufacturer: "SKF",
        manufacturer_part_no: "6205-2RS1",
        unit: "pc",
        unit_cost: 12.5,
        min_qty: 2,
        max_qty: 8,
        bin: "A-01",
        category_id: bearings.entity_id,
      },
      t,
    );
    const seal = create("part", { site_id: p.site, name: "Seal 40x62x7", unit: "pc" }, t + 1);
    const oil = create(
      "part",
      { site_id: p.other, name: "Gear oil ISO 220", unit: "L", unit_cost: 6 },
      t + 2,
    );
    await seed(s, [bearings, bearing, seal, oil]);
    const compat = (partId: string, assetId: string, at: number) =>
      create("part_compatibility", { site_id: p.site, part_id: partId, asset_id: assetId }, at);
    await seed(s, [
      compat(bearing.entity_id, p.ids.machine, s.clock.now()),
      compat(bearing.entity_id, p.ids.part, s.clock.now() + 1),
    ]);
    const by = p.manager.person_id;
    const move = (payload: Record<string, unknown>, at: number) =>
      append(
        "inventory_movement",
        { site_id: p.site, part_id: bearing.entity_id, storeroom_id: room, by, ...payload },
        at,
      );
    const receiptAt = s.clock.now();
    const receipt = move(
      { delta: 10, reason: "receipt", unit_cost_at: 12.5, note: "Opening stock" },
      receiptAt,
    );
    await seed(s, [receipt]);
    const usedAt = s.clock.now();
    const used = move(
      { delta: -3, reason: "consumption", unit_cost_at: 12.5, work_order_id: p.ids.wo },
      usedAt,
    );
    await seed(s, [used]);
    // a consumption by mistake, then its retract: neither counts nor lists
    const mistakeAt = s.clock.now();
    const mistake = move({ delta: -1, reason: "consumption" }, mistakeAt);
    await seed(s, [mistake]);
    const retract = move(
      { delta: -1, reason: "consumption", retracts: mistake.entity_id },
      s.clock.now(),
    );
    retract.kind = "retract";
    await seed(s, [retract]);

    const partsCsv = records(await text(await get(p.manager, "/api/export/parts.csv")));
    expect(partsCsv[0]).toBe(CSV_COLUMNS.parts.join(","));
    expect(partsCsv.slice(1)).toEqual([
      // contracts §109.5: `available` after `id` (nothing reserved: the stock)
      // contracts §122.13: `gl_code` after `available`, empty (no category maps to a code)
      `P-0001,Seal 40x62x7,,,pc,,,,,0,,,Main site,${seal.entity_id},0,`,
      `P-0007,Bearing 6205-2RS,SKF,6205-2RS1,pc,12.50,2,8,A-01,7,Bearings,A-0001;A-0002,Main site,${bearing.entity_id},7,`,
    ]);
    // the manager belongs to the main site only: the other site's oil is not theirs
    const partsJson = (await (await get(p.manager, "/api/export/parts.json")).json()) as {
      dataset: string;
      rows: Array<Record<string, unknown>>;
    };
    expect(partsJson.dataset).toBe("parts");
    expect(partsJson.rows.map((r) => r.id).sort()).toEqual(
      [bearing.entity_id, seal.entity_id].sort(),
    );
    expect(partsJson.rows.find((r) => r.id === bearing.entity_id)).toMatchObject({
      code: "P-0007",
      min_qty: 2,
      site_id: p.site,
    });
    // the administrator reads through the matrix too: no membership on Chicago, no oil
    const adminCsv = records(await text(await get(p.admin, "/api/export/parts.csv")));
    expect(adminCsv).toHaveLength(3);
    expect(adminCsv.join("\n")).not.toContain("Gear oil");
    expect(s.runtime.authority.store.get("part", oil.entity_id)?.fields).toMatchObject({
      code: "P-0002",
      unit: "L",
    });

    const movesCsv = records(await text(await get(p.manager, "/api/export/movements.csv")));
    expect(movesCsv[0]).toBe(CSV_COLUMNS.movements.join(","));
    const woNumber = number(s, "work_order", p.ids.wo);
    expect(movesCsv.slice(1)).toEqual([
      `${isoInZone(receiptAt, "America/Los_Angeles")},P-0007,Bearing 6205-2RS,Storeroom,10,pc,receipt,12.50,,Mia Manager,Opening stock,${receipt.entity_id},,,`,
      `${isoInZone(usedAt, "America/Los_Angeles")},P-0007,Bearing 6205-2RS,Storeroom,-3,pc,consumption,12.50,${woNumber},Mia Manager,,${used.entity_id},,,`,
    ]);
    // the range is by `at`; JSON rows are raw and carry retracted_by
    const later = records(
      await text(await get(p.manager, `/api/export/movements.csv?from=${usedAt}`)),
    );
    expect(later).toHaveLength(2);
    const movesJson = (await (await get(p.manager, "/api/export/movements.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(movesJson.rows.map((r) => r.id)).toEqual([receipt.entity_id, used.entity_id]);
    expect(movesJson.rows[1]).toMatchObject({
      delta: -3,
      work_order_id: p.ids.wo,
      retracted_by: null,
    });

    // below manager both datasets are refused; everything.json picks the tables up by itself
    for (const file of ["parts.csv", "movements.json"]) {
      expect((await get(p.technician, `/api/export/${file}`)).status).toBe(403);
    }
    const everything = (await (await get(p.admin, "/api/export/everything.json")).json()) as {
      entities: Record<string, Array<Record<string, unknown>>>;
    };
    expect(everything.entities.part).toHaveLength(2);
    expect(everything.entities.part_compatibility).toHaveLength(2);
    expect(everything.entities.storeroom?.map((r) => r.site_id)).toEqual([p.site]);
    expect(everything.entities.inventory_movement).toHaveLength(4);
  });
});

describe("stock tails (contracts §109.5, §109.6)", () => {
  it("parts.csv ends with available (on hand − what open work orders hold); part-storeroom-limits.csv", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const t = s.clock.now();
    const belt = create(
      "part",
      { site_id: p.site, code: "P-0200", name: "Belt", unit: "pc", min_qty: 2 },
      t,
    );
    const wo = create("work_order", { site_id: p.site, title: "Belt change" }, t);
    await seed(s, [belt, wo]);
    const by = p.manager.person_id;
    const move = (delta: number, reason: string, at: number, extra: Record<string, unknown> = {}) =>
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: belt.entity_id,
          storeroom_id: room,
          by,
          delta,
          reason,
          ...extra,
        },
        at,
      );
    await seed(s, [move(10, "receipt", s.clock.now())]);
    const reservation = create(
      "part_reservation",
      {
        site_id: p.site,
        work_order_id: wo.entity_id,
        part_id: belt.entity_id,
        storeroom_id: room,
        qty: 4,
      },
      s.clock.now(),
    );
    const limits = create(
      "part_storeroom_limits",
      { site_id: p.site, part_id: belt.entity_id, storeroom_id: room, min_qty: 2, max_qty: 6 },
      s.clock.now(),
    );
    await seed(s, [reservation, limits]);
    await seed(s, [move(-1, "consumption", s.clock.now(), { work_order_id: wo.entity_id })]);
    // 9 on hand, the work order holds 4 − 1 issued = 3: available 6
    const parts = records(await text(await get(p.manager, "/api/export/parts.csv")));
    // contracts §122.13: `gl_code` follows `available`
    expect(parts[0]?.split(",").at(-2)).toBe("available");
    expect(parts[0]?.split(",").at(-1)).toBe("gl_code");
    const row = parts.find((r) => r.includes(belt.entity_id)) ?? "";
    expect(row.endsWith(`,9,,,Main site,${belt.entity_id},6,`)).toBe(true);
    // with ?deleted=1 deleted_at stays the very last column
    const withDeleted = records(
      await text(await get(p.manager, "/api/export/parts.csv?deleted=1")),
    );
    expect(withDeleted[0]?.split(",").slice(-3)).toEqual(["available", "gl_code", "deleted_at"]);

    const code = String(s.runtime.authority.store.get("storeroom", room)?.fields.code ?? "");
    const csv = records(await text(await get(p.manager, "/api/export/part-storeroom-limits.csv")));
    expect(csv).toEqual([
      CSV_COLUMNS["part-storeroom-limits"].join(","),
      `P-0200,Belt,Main site,${code},2,6,${limits.entity_id}`,
    ]);
    expect((await get(p.technician, "/api/export/part-storeroom-limits.csv")).status).toBe(403);
    const json = (await (
      await get(p.manager, "/api/export/part-storeroom-limits.json")
    ).json()) as { rows: Array<Record<string, unknown>> };
    expect(json.rows).toHaveLength(1);
    // the work order removed: nothing held, available = on hand
    await seed(s, [
      {
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    const after = records(await text(await get(p.manager, "/api/export/parts.csv")));
    // contracts §122.13: `gl_code` follows `available`
    expect(after.find((r) => r.includes(belt.entity_id))?.endsWith(`${belt.entity_id},9,`)).toBe(
      true,
    );
  });
});

describe("reservations and counts (contracts §114.4)", () => {
  it("part-reservations.csv, stock-counts.csv and stock-count-lines.csv; the roles; everything.json carries the tables", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const code = String(s.runtime.authority.store.get("storeroom", room)?.fields.code ?? "");
    const zone = "America/Los_Angeles";
    const by = p.manager.person_id;
    const t = s.clock.now();
    const bearings = create("category", { name: "Bearings", applies_to: "part" }, t);
    const belt = create(
      "part",
      { site_id: p.site, code: "P-0300", name: "Belt", unit: "pc", unit_cost: 2.5 },
      t,
    );
    const seal = create(
      "part",
      { site_id: p.site, code: "P-0301", name: "Seal", unit: "pc", unit_cost: 1.5 },
      t + 1,
    );
    const job = create("work_order", { site_id: p.site, title: "Belt change" }, t);
    const gone = create("work_order", { site_id: p.site, title: "Cancelled job" }, t + 1);
    await seed(s, [bearings, belt, seal, job, gone]);
    const move = (partId: string, payload: Record<string, unknown>) =>
      append(
        "inventory_movement",
        { site_id: p.site, part_id: partId, storeroom_id: room, by, ...payload },
        s.clock.now(),
      );
    await seed(s, [move(belt.entity_id, { delta: 10, reason: "receipt" })]);
    await seed(s, [
      move(belt.entity_id, { delta: -1, reason: "consumption", work_order_id: job.entity_id }),
    ]);

    // Reservations: the belt (4, 1 issued → 3 held) and the seal (2) for the belt change; the belt
    // for a job that is then removed (held 0); a released row that only ?deleted=1 lists.
    const reserve = (wo: string, partId: string, qty: number, note?: string) =>
      create(
        "part_reservation",
        {
          site_id: p.site,
          work_order_id: wo,
          part_id: partId,
          storeroom_id: room,
          qty,
          ...(note ? { note } : {}),
        },
        s.clock.now(),
      );
    const r1 = reserve(job.entity_id, belt.entity_id, 4, "For the belt change");
    await seed(s, [r1]);
    const r2 = reserve(job.entity_id, seal.entity_id, 2);
    await seed(s, [r2]);
    const r3 = reserve(gone.entity_id, belt.entity_id, 1);
    await seed(s, [r3]);
    const r4 = reserve(job.entity_id, seal.entity_id, 9);
    await seed(s, [r4]);
    await seed(s, [
      {
        entity: "part_reservation",
        entity_id: r4.entity_id,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
      {
        entity: "work_order",
        entity_id: gone.entity_id,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    const jobNo = number(s, "work_order", job.entity_id);
    const goneNo = number(s, "work_order", gone.entity_id);
    const at = (w: InstanceWrite) => isoInZone(w.payload.created_at as number, zone);
    const reservations = records(
      await text(await get(p.manager, "/api/export/part-reservations.csv")),
    );
    expect(reservations).toEqual([
      CSV_COLUMNS["part-reservations"].join(","),
      `${jobNo},Belt change,P-0300,Belt,Main site,${code},4,1,3,open,For the belt change,${at(r1)},${r1.entity_id}`,
      `${jobNo},Belt change,P-0301,Seal,Main site,${code},2,0,2,open,,${at(r2)},${r2.entity_id}`,
      `${goneNo},Cancelled job,P-0300,Belt,Main site,${code},1,0,0,removed,,${at(r3)},${r3.entity_id}`,
    ]);
    // the released row comes back with ?deleted=1, its date in the last column
    const withDeleted = records(
      await text(await get(p.manager, "/api/export/part-reservations.csv?deleted=1")),
    );
    expect(withDeleted[0]?.split(",").slice(-2)).toEqual(["id", "deleted_at"]);
    expect(withDeleted).toHaveLength(5);
    // a released row holds nothing: its issued and held cells are empty
    expect(withDeleted.find((r) => r.includes(r4.entity_id))).toContain(`,${code},9,,,open,`);
    const json = (await (await get(p.manager, "/api/export/part-reservations.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.map((r) => r.id).sort()).toEqual([r1, r2, r3].map((r) => r.entity_id).sort());

    // A closed count: the belt counted twice (the second is the count, 9 = nothing to fix), the
    // seal once (3 where the book says 0: one movement of +3 at 1.50), a mistaken line retracted.
    const c1 = create(
      "stock_count",
      {
        site_id: p.site,
        storeroom_id: room,
        status: "open",
        blind: false,
        note: "Aisle 3",
        started_by: by,
      },
      s.clock.now(),
    );
    await seed(s, [c1]);
    const line = (partId: string, qty: number, note?: string) =>
      append(
        "stock_count_line",
        {
          site_id: p.site,
          count_id: c1.entity_id,
          part_id: partId,
          qty,
          by,
          ...(note ? { note } : {}),
        },
        s.clock.now(),
      );
    const l1 = line(belt.entity_id, 8);
    await seed(s, [l1]);
    const l2 = line(belt.entity_id, 9, "Second look");
    await seed(s, [l2]);
    const l3 = line(seal.entity_id, 3);
    await seed(s, [l3]);
    const l4 = line(seal.entity_id, 7);
    await seed(s, [l4]);
    const retractL4: InstanceWrite = {
      entity: "stock_count_line",
      entity_id: ulid(s.clock.now()),
      kind: "retract",
      payload: {
        site_id: p.site,
        count_id: c1.entity_id,
        part_id: seal.entity_id,
        qty: 7,
        by,
        at: s.clock.now(),
        retracts: l4.entity_id,
      },
    };
    await seed(s, [retractL4]);
    await seed(s, [
      move(seal.entity_id, {
        delta: 3,
        reason: "count",
        count_id: c1.entity_id,
        unit_cost_at: 1.5,
      }),
    ]);
    const closedAt = s.clock.now();
    await seed(s, [
      {
        entity: "stock_count",
        entity_id: c1.entity_id,
        kind: "update",
        payload: { status: "closed", closed_at: closedAt, closed_by: by, updated_at: closedAt },
      },
    ]);
    // An open count of bins A-… for the bearings, blind, nothing counted yet.
    const c2 = create(
      "stock_count",
      {
        site_id: p.site,
        storeroom_id: room,
        status: "open",
        category_id: bearings.entity_id,
        bin_prefix: "A-",
        blind: true,
        started_by: by,
      },
      s.clock.now(),
    );
    await seed(s, [c2]);

    const counts = records(await text(await get(p.manager, "/api/export/stock-counts.csv")));
    expect(counts).toEqual([
      CSV_COLUMNS["stock-counts"].join(","),
      `${at(c1)},Main site,${code},closed,,,,2,1,4.50,Mia Manager,${isoInZone(closedAt, zone)},Mia Manager,Aisle 3,${c1.entity_id}`,
      `${at(c2)},Main site,${code},open,Bearings,A-,yes,0,,,Mia Manager,,,,${c2.entity_id}`,
    ]);
    const lines = records(await text(await get(p.manager, "/api/export/stock-count-lines.csv")));
    const lineAt = (w: InstanceWrite) => isoInZone(w.payload.at as number, zone);
    expect(lines).toEqual([
      CSV_COLUMNS["stock-count-lines"].join(","),
      `${lineAt(l1)},Main site,${code},P-0300,Belt,8,Mia Manager,,,${c1.entity_id},${l1.entity_id}`,
      `${lineAt(l2)},Main site,${code},P-0300,Belt,9,Mia Manager,yes,Second look,${c1.entity_id},${l2.entity_id}`,
      `${lineAt(l3)},Main site,${code},P-0301,Seal,3,Mia Manager,yes,,${c1.entity_id},${l3.entity_id}`,
    ]);
    // the mistaken line is back with ?deleted=1 (never its correction), and does not count as the latest
    const withMistake = records(
      await text(await get(p.manager, "/api/export/stock-count-lines.csv?deleted=1")),
    );
    expect(withMistake).toHaveLength(5);
    expect(withMistake.find((r) => r.includes(l4.entity_id))?.split(",")[6]).toBe("Mia Manager");
    // the range is by the date of the line / the count
    const after = records(
      await text(await get(p.manager, `/api/export/stock-count-lines.csv?from=${l3.payload.at}`)),
    );
    expect(after).toHaveLength(2);
    expect(
      records(
        await text(
          await get(p.manager, `/api/export/stock-counts.csv?from=${c2.payload.created_at}`),
        ),
      ),
    ).toHaveLength(2);

    // below manager every one is refused; xlsx works; everything.json has the tables
    for (const file of ["part-reservations.csv", "stock-counts.json", "stock-count-lines.csv"]) {
      expect((await get(p.technician, `/api/export/${file}`)).status).toBe(403);
    }
    expect((await get(p.manager, "/api/export/stock-counts.xlsx")).status).toBe(200);
    const everything = (await (await get(p.admin, "/api/export/everything.json")).json()) as {
      entities: Record<string, Array<Record<string, unknown>>>;
    };
    expect(everything.entities.part_reservation).toHaveLength(4);
    expect(everything.entities.stock_count).toHaveLength(2);
    expect(everything.entities.stock_count_line).toHaveLength(5);
  });
});

describe("org-wide parts (contracts §76.5)", () => {
  it("parts.csv writes an empty site and the exported sites' stock summed; movements.csv is unchanged", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const t = s.clock.now();
    const shared = create(
      "part",
      { site_id: null, code: "SH-1", name: "Bearing shared", unit: "pc", min_qty: 2 },
      t,
    );
    // the manager becomes a manager of Chicago too
    const member = create(
      "membership",
      { person_id: p.manager.person_id, site_id: p.other, role: "manager" },
      t + 1,
    );
    await seed(s, [shared, member]);
    const by = p.manager.person_id;
    const receipt = (site: string, delta: number, at: number) =>
      append(
        "inventory_movement",
        {
          site_id: site,
          part_id: shared.entity_id,
          storeroom_id: storeroomIdOf(site),
          by,
          delta,
          reason: "receipt",
        },
        at,
      );
    await seed(s, [receipt(p.site, 5, s.clock.now()), receipt(p.other, 3, s.clock.now() + 1)]);
    const row = (csv: string[]) => csv.find((r) => r.includes(shared.entity_id));
    const all = records(await text(await get(p.manager, "/api/export/parts.csv")));
    expect(row(all)).toBe(`SH-1,Bearing shared,,,pc,,2,,,8,,,,${shared.entity_id},8,`);
    const main = records(await text(await get(p.manager, `/api/export/parts.csv?site=${p.site}`)));
    expect(row(main)).toBe(`SH-1,Bearing shared,,,pc,,2,,,5,,,,${shared.entity_id},5,`);
    const json = (await (await get(p.manager, "/api/export/parts.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.find((r) => r.id === shared.entity_id)).toMatchObject({ site_id: null });
    // a technician of the main site reads it in the replica; the export stays the managers'
    expect((await get(p.technician, "/api/export/parts.csv")).status).toBe(403);
    // movements.csv: as before, one row per movement with its storeroom
    const moves = records(await text(await get(p.manager, "/api/export/movements.csv")));
    expect(moves[0]).toBe(CSV_COLUMNS.movements.join(","));
    expect(moves.slice(1).filter((r) => r.includes("SH-1"))).toHaveLength(2);
  });
});

describe("movements.csv and count sessions (contracts §104.8)", () => {
  it("a count movement writes the reason count and its session in count_id, the last column", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const t = s.clock.now();
    const belt = create("part", { site_id: p.site, code: "P-0101", name: "Belt" }, t);
    await seed(s, [belt]);
    const session = create(
      "stock_count",
      {
        site_id: p.site,
        storeroom_id: room,
        status: "open",
        blind: false,
        started_by: p.manager.person_id,
      },
      s.clock.now(),
    );
    await seed(s, [session]);
    const counted = append(
      "inventory_movement",
      {
        site_id: p.site,
        part_id: belt.entity_id,
        storeroom_id: room,
        delta: -2,
        reason: "count",
        count_id: session.entity_id,
        by: p.manager.person_id,
      },
      s.clock.now(),
    );
    await seed(s, [counted]);
    const moves = records(await text(await get(p.manager, "/api/export/movements.csv")));
    // contracts §122.13: `gl_code` follows `count_id`
    expect(moves[0]?.endsWith(",id,transfer_id,count_id,gl_code")).toBe(true);
    const row = moves.find((r) => r.includes(counted.entity_id));
    expect(row?.split(",").slice(-5, -1)).toEqual(["", counted.entity_id, "", session.entity_id]);
    expect(row?.split(",")[6]).toBe("count");
  });
});

describe("bom.csv (contracts §80.4)", () => {
  it("the live lines with a quantity by machine and part code, the part's unit; «fits» rows and removed lines left out; managers only", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const bearing = create(
      "part",
      { site_id: p.site, code: "P-0007", name: "Bearing 6205-2RS", unit: "pc" },
      t,
    );
    const hose = create(
      "part",
      { site_id: p.site, code: "P-0003", name: 'Hose, 1/2"', unit: "m" },
      t,
    );
    const seal = create("part", { site_id: p.site, code: "P-0009", name: "Seal" }, t);
    await seed(s, [bearing, hose, seal]);
    const line = (part: string, asset: string, extra: Record<string, unknown>, at: number) =>
      create(
        "part_compatibility",
        { site_id: p.site, part_id: part, asset_id: asset, ...extra },
        at,
      );
    const now = s.clock.now();
    const removed = line(seal.entity_id, p.ids.part, { qty: 1 }, now + 3);
    await seed(s, [
      line(bearing.entity_id, p.ids.machine, { qty: 2, note: "Drive side" }, now),
      line(hose.entity_id, p.ids.machine, { qty: 2.5 }, now + 1),
      // only fits: not a BOM line
      line(seal.entity_id, p.ids.machine, {}, now + 2),
      removed,
      line(bearing.entity_id, p.ids.part, { qty: 4 }, now + 4),
    ]);
    const at = s.clock.now();
    await seed(s, [
      {
        entity: "part_compatibility",
        entity_id: removed.entity_id,
        kind: "delete",
        payload: { deleted_at: at },
      },
    ]);
    // the plant's machine is «A-0001 Filler, rotary» (quoted for its comma), its part «A-0002 Sealer»
    const machine = `A-0001,"Filler, rotary"`;
    const sub = "A-0002,Sealer";
    const csv = records(await text(await get(p.manager, "/api/export/bom.csv")));
    expect(csv[0]).toBe("asset_code,asset_name,part_code,part_name,qty,unit,note");
    expect(csv.slice(1)).toEqual([
      `${machine},P-0003,"Hose, 1/2""",2.5,m,`,
      `${machine},P-0007,Bearing 6205-2RS,2,pc,Drive side`,
      `${sub},P-0007,Bearing 6205-2RS,4,pc,`,
    ]);
    // xlsx: the same rows, the quantity a number
    expect((await get(p.manager, "/api/export/bom.xlsx")).status).toBe(200);
    // below manager the dataset is refused, like every export
    for (const who of [p.technician]) {
      expect((await get(who, "/api/export/bom.csv")).status).toBe(403);
    }
  });
});

describe("numbers in CSV are just numbers (contracts §59.3)", () => {
  it("no thousands separator, unit, currency sign, exponent or float noise; a dot for decimals", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const t = s.clock.now();
    const oil = create(
      "part",
      {
        site_id: p.site,
        code: "P-0100",
        name: "Gear oil",
        unit: "L",
        unit_cost: 12345.678,
        min_qty: 15000,
      },
      t,
    );
    await seed(s, [oil]);
    const by = p.manager.person_id;
    const move = (delta: number, at: number) =>
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: oil.entity_id,
          storeroom_id: room,
          by,
          delta,
          reason: "receipt",
        },
        at,
      );
    await seed(s, [move(0.1, s.clock.now())]);
    await seed(s, [move(0.2, s.clock.now() + 1)]);
    const partsCsv = records(await text(await get(p.manager, "/api/export/parts.csv")));
    const row = partsCsv.find((r) => r.includes(oil.entity_id)) ?? "";
    // contracts §67.1: a unit price keeps up to four places (12345.678, not 12345.68)
    expect(row).toBe(`P-0100,Gear oil,,,L,12345.678,15000,,,0.3,,,Main site,${oil.entity_id},0.3,`);
    for (const cell of row.split(",").slice(5, 10)) {
      expect(cell).toMatch(/^(-?\d+(\.\d+)?)?$/);
    }
  });

  it("a part's unit_cost and a movement's unit_cost_at have two to four decimals (contracts §61.4, §67.1)", async () => {
    const s = await server();
    const p = await plant(s);
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const t = s.clock.now();
    const belt = create(
      "part",
      { site_id: p.site, code: "P-0200", name: "V-belt", unit: "pc", unit_cost: 38.5 },
      t,
    );
    const rag = create("part", { site_id: p.site, code: "P-0201", name: "Rag", unit: "pc" }, t);
    // contracts §67.1: a unit price below a cent keeps its places, not rounded to 0.04
    const washer = create(
      "part",
      { site_id: p.site, code: "P-0202", name: "Washer M4", unit: "pc", unit_cost: 0.035 },
      t,
    );
    await seed(s, [belt, rag, washer]);
    const move = (partId: string, unitCost: number | null, at: number) =>
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: partId,
          storeroom_id: room,
          by: p.manager.person_id,
          delta: 2,
          reason: "receipt",
          unit_cost_at: unitCost,
        },
        at,
      );
    const priced = move(belt.entity_id, 38.5, s.clock.now());
    const unpriced = move(rag.entity_id, null, s.clock.now() + 1);
    const fine = move(washer.entity_id, 0.0351, s.clock.now() + 2);
    await seed(s, [priced]);
    await seed(s, [unpriced]);
    await seed(s, [fine]);
    const parts = records(await text(await get(p.manager, "/api/export/parts.csv")));
    const cost = (row: string | undefined) => row?.split(",")[5];
    expect(cost(parts.find((r) => r.includes(belt.entity_id)))).toBe("38.50");
    expect(cost(parts.find((r) => r.includes(rag.entity_id)))).toBe("");
    expect(cost(parts.find((r) => r.includes(washer.entity_id)))).toBe("0.035");
    const moves = records(await text(await get(p.manager, "/api/export/movements.csv")));
    const costAt = (row: string | undefined) => row?.split(",")[7];
    expect(costAt(moves.find((r) => r.includes(priced.entity_id)))).toBe("38.50");
    expect(costAt(moves.find((r) => r.includes(unpriced.entity_id)))).toBe("");
    expect(costAt(moves.find((r) => r.includes(fine.entity_id)))).toBe("0.0351");
  });
});

describe("CSV writing", () => {
  it("quotes commas, quotes, line ends and edge spaces; neutralises formula-looking text", () => {
    expect(csvValue("plain")).toBe("plain");
    expect(csvValue("a, b")).toBe('"a, b"');
    expect(csvValue('say "hi"')).toBe('"say ""hi"""');
    expect(csvValue("two\nlines")).toBe('"two\nlines"');
    expect(csvValue("cr\r\nlf")).toBe('"cr\r\nlf"');
    expect(csvValue(" padded ")).toBe('" padded "');
    expect(csvValue("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvValue("+1")).toBe("'+1");
    expect(csvValue("-cmd")).toBe("'-cmd");
    expect(csvValue("-3")).toBe("-3");
    expect(csvValue("-0.5")).toBe("-0.5");
    expect(csvValue("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvValue("=1,2")).toBe(`"'=1,2"`);
    expect(csvValue("")).toBe("");
    expect(
      formatExportCsv(
        ["a", "b"],
        [
          ["1", "x,y"],
          ["", ""],
        ],
      ),
    ).toBe(`${BOM}a,b\r\n1,"x,y"\r\n,\r\n`);
  });

  it("dates: ISO 8601 with the zone's offset at that instant (DST, half hours, UTC)", () => {
    // Summer and winter in Los Angeles.
    expect(isoInZone(Date.UTC(2026, 6, 1, 19, 5, 9, 999), "America/Los_Angeles")).toBe(
      "2026-07-01T12:05:09-07:00",
    );
    expect(isoInZone(Date.UTC(2026, 0, 15, 8, 0, 0), "America/Los_Angeles")).toBe(
      "2026-01-15T00:00:00-08:00",
    );
    // Across the change in November: 01:30 happens twice.
    expect(isoInZone(Date.UTC(2026, 10, 1, 8, 30), "America/Los_Angeles")).toBe(
      "2026-11-01T01:30:00-07:00",
    );
    expect(isoInZone(Date.UTC(2026, 10, 1, 9, 30), "America/Los_Angeles")).toBe(
      "2026-11-01T01:30:00-08:00",
    );
    expect(isoInZone(Date.UTC(2026, 2, 1, 0, 0), "Asia/Kolkata")).toBe("2026-03-01T05:30:00+05:30");
    expect(isoInZone(Date.UTC(2026, 2, 1, 0, 0), "UTC")).toBe("2026-03-01T00:00:00+00:00");
    // An unknown zone reads as UTC; no value is an empty cell.
    expect(isoInZone(Date.UTC(2026, 2, 1), "Mars/Base")).toBe("2026-03-01T00:00:00+00:00");
    expect(isoInZone(null, "UTC")).toBe("");
  });

  it("downtime overlap: [start, end or now] against [from, to)", () => {
    const now = 1000;
    expect(downtimeOverlaps(100, 200, null, null, now)).toBe(true);
    expect(downtimeOverlaps(100, 200, 200, null, now)).toBe(false);
    expect(downtimeOverlaps(100, 200, 199, null, now)).toBe(true);
    expect(downtimeOverlaps(100, 200, null, 100, now)).toBe(false);
    expect(downtimeOverlaps(100, 200, null, 101, now)).toBe(true);
    // ongoing: up to now
    expect(downtimeOverlaps(100, null, 999, null, now)).toBe(true);
    expect(downtimeOverlaps(100, null, 1000, null, now)).toBe(false);
    // no length: counts when it sits inside the range
    expect(downtimeOverlaps(300, 300, 300, 301, now)).toBe(true);
    expect(downtimeOverlaps(300, 300, 301, null, now)).toBe(false);
  });
});

describe("GET /api/export/components.csv and installations.csv (contracts §37)", () => {
  it("components with their position and part, installations by time; managers only", async () => {
    const s = await server();
    const p = await plant(s);
    const now = () => s.clock.now();
    const position = create(
      "asset",
      { site_id: p.site, name: "Main drive motor", kind: "position", parent_id: p.ids.machine },
      now(),
    );
    await seed(s, [position]);
    const installedAt = now();
    const motor = create(
      "component_instance",
      {
        site_id: p.site,
        serial: "M-100",
        name: "Motor 2.2 kW",
        manufacturer: "SEW",
        model: "DRN90",
        status: "installed",
        position_id: position.entity_id,
        installed_at: installedAt,
      },
      installedAt,
    );
    const spare = create(
      "component_instance",
      { site_id: p.site, serial: "M-101", name: "Motor, spare", status: "spare" },
      installedAt + 1,
    );
    const elsewhere = create(
      "component_instance",
      { site_id: p.other, serial: "F-1", name: "Fan" },
      installedAt + 2,
    );
    await seed(s, [motor, spare, elsewhere]);
    const record = append(
      "installation_record",
      {
        site_id: p.site,
        instance_id: motor.entity_id,
        position_id: position.entity_id,
        action: "installed",
        work_order_id: p.ids.wo,
        note: "Fitted, aligned",
      },
      installedAt,
    );
    await seed(s, [record]);
    s.clock.advance(HOUR);

    const res = await get(p.manager, "/api/export/components.csv");
    expect(res.status).toBe(200);
    const lines = records(await text(res));
    expect(lines[0]).toBe(CSV_COLUMNS.components.join(","));
    const positionCode = number(s, "asset", position.entity_id, "code");
    const la = (ms: number) => isoInZone(ms, "America/Los_Angeles");
    expect(lines.slice(1)).toEqual([
      `M-100,Motor 2.2 kW,,SEW,DRN90,installed,${positionCode},Main drive motor,${la(installedAt)},Main site,${motor.entity_id}`,
      `M-101,"Motor, spare",,,,spare,,,,Main site,${spare.entity_id}`,
    ]);

    const inst = records(await text(await get(p.manager, "/api/export/installations.csv")));
    expect(inst[0]).toBe(CSV_COLUMNS.installations.join(","));
    expect(inst.slice(1)).toEqual([
      `${la(installedAt)},M-100,installed,${positionCode},${number(s, "work_order", p.ids.wo)},,"Fitted, aligned",${record.entity_id}`,
    ]);

    // JSON is raw; the range applies to installations by `at`; a technician is refused
    const json = (await (await get(p.manager, "/api/export/components.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.map((r) => r.serial)).toEqual(["M-100", "M-101"]);
    const later = await get(p.manager, `/api/export/installations.json?from=${installedAt + 1}`);
    expect(((await later.json()) as { rows: unknown[] }).rows).toEqual([]);
    const within = await get(
      p.manager,
      `/api/export/installations.json?from=${installedAt}&to=${installedAt + 1}`,
    );
    expect(
      ((await within.json()) as { rows: Array<{ id: string }> }).rows.map((r) => r.id),
    ).toEqual([record.entity_id]);
    expect((await get(p.technician, "/api/export/components.csv")).status).toBe(403);

    // everything.json carries both tables through the registry (the admin's site only)
    const everything = (await (await get(p.admin, "/api/export/everything.json")).json()) as {
      entities: Record<string, Array<Record<string, unknown>>>;
    };
    expect(everything.entities.component_instance?.map((r) => r.serial)).toEqual([
      "M-100",
      "M-101",
    ]);
    expect(everything.entities.installation_record).toHaveLength(1);
  });
});

describe("GET /api/export/labor.csv and costs.csv, the cost columns of work-orders.csv (contracts §40)", () => {
  it("labour by the day worked with the rate and cost, costs by time, the work order's totals and helpers; managers only", async () => {
    const s = await server();
    const p = await plant(s);
    const now = () => s.clock.now();
    const la = (ms: number) => isoInZone(ms, "America/Los_Angeles");
    const wo = p.ids.wo;
    const day = Date.UTC(2026, 8, 27, 7, 0, 0); // 2026-09-27 00:00 Los Angeles
    const earlier = day - DAY;
    // Contracts §35: a movement names a part and the site's storeroom that exist.
    await s.runtime.storerooms.settled();
    const room = storeroomIdOf(p.site);
    const bearing = create("part", { site_id: p.site, name: "Bearing 6205", unit: "pc" }, now());
    await seed(s, [bearing]);
    await seed(s, [
      {
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { helper_ids: [p.manager.person_id], updated_at: now() },
      },
      append(
        "labor_entry",
        {
          site_id: p.site,
          work_order_id: wo,
          person_id: p.technician.person_id,
          minutes: 90,
          rate_at: 30,
          worked_on: day,
          note: "Cleared the chute",
        },
        now(),
      ),
      append(
        "labor_entry",
        {
          site_id: p.site,
          work_order_id: wo,
          person_id: p.manager.person_id,
          minutes: 30,
          rate_at: null,
          worked_on: earlier,
        },
        now() + 1,
      ),
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: bearing.entity_id,
          storeroom_id: room,
          delta: -2,
          reason: "consumption",
          work_order_id: wo,
          unit_cost_at: 12.5,
        },
        now() + 2,
      ),
      append(
        "inventory_movement",
        {
          site_id: p.site,
          part_id: bearing.entity_id,
          storeroom_id: room,
          delta: 1,
          reason: "return",
          work_order_id: wo,
          unit_cost_at: 12.5,
        },
        now() + 3,
      ),
      append(
        "additional_cost",
        {
          site_id: p.site,
          work_order_id: wo,
          amount: 250,
          label: "Crane hire",
          note: "Half a day, incl. driver",
        },
        now() + 4,
      ),
    ]);
    // a retracted entry counts for nothing
    const struck = append(
      "labor_entry",
      {
        site_id: p.site,
        work_order_id: wo,
        person_id: p.technician.person_id,
        minutes: 600,
        rate_at: 30,
        worked_on: day,
      },
      now() + 10,
    );
    await seed(s, [struck]);
    const { by: _by, at: _at, ...struckFields } = struck.payload;
    await seed(s, [
      {
        ...append("labor_entry", { ...struckFields, retracts: struck.entity_id }, now() + 11),
        kind: "retract",
      },
    ]);
    s.clock.advance(HOUR);
    const woNumber = number(s, "work_order", wo);
    const costAt = [...s.runtime.authority.store.scan("additional_cost")][0]?.fields.at;
    const entryId = (minutes: number) =>
      [...s.runtime.authority.store.scan("labor_entry")].find(
        (r) => r.cls === "row" && !r.fields.retracts && r.fields.minutes === minutes,
      )?.entity_id;

    const labor = records(await text(await get(p.manager, "/api/export/labor.csv")));
    expect(labor[0]).toBe(CSV_COLUMNS.labor.join(","));
    expect(labor.slice(1)).toEqual([
      // contracts §122.13: `gl_code` after `id`, empty (the work order's category maps to none)
      `${la(earlier)},${woNumber},Mia Manager,30,,,,${entryId(30)},`,
      `${la(day)},${woNumber},Tom Technician,90,30.00,45.00,Cleared the chute,${entryId(90)},`,
    ]);
    // from / to on the day worked
    const later = records(await text(await get(p.manager, `/api/export/labor.csv?from=${day}`)));
    expect(later.slice(1)).toHaveLength(1);
    expect(later[1]).toContain("Tom Technician,90");

    const costs = records(await text(await get(p.manager, "/api/export/costs.csv")));
    expect(costs[0]).toBe(CSV_COLUMNS.costs.join(","));
    expect(costs.slice(1)).toEqual([
      `${la(Number(costAt))},${woNumber},Crane hire,250.00,"Half a day, incl. driver",${
        [...s.runtime.authority.store.scan("additional_cost")][0]?.entity_id
      },`,
    ]);

    // the work order: helpers, 2.00 h, 45.00 labour (the rate-less entry adds nothing), parts
    // 12.50 (2 taken, 1 back), 250.00 other, 307.50 in all; the open one has nothing
    const wos = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    expect(wos[1]).toContain(",Weekly lubrication,,,Mia Manager,2.00,,45.00,12.50,250.00,307.50,");
    expect(wos[2]).toMatch(/,,,,,,,,,,[0-9A-Z]{26},,$/);

    // JSON is raw: the rate stays null, the retracted row is left out unless asked for
    const json = (await (await get(p.manager, "/api/export/labor.json")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    expect(json.rows.map((r) => [r.minutes, r.rate_at ?? null])).toEqual([
      [30, null],
      [90, 30],
    ]);
    const all = (await (await get(p.manager, "/api/export/labor.json?deleted=1")).json()) as {
      rows: Array<Record<string, unknown>>;
    };
    // the struck original comes back; the cancelling copy is bookkeeping, never a line
    expect(all.rows).toHaveLength(3);
    expect(all.rows.filter((r) => r.retracts)).toHaveLength(0);
    // a technician is refused
    expect((await get(p.technician, "/api/export/labor.csv")).status).toBe(403);
    expect((await get(p.technician, "/api/export/costs.json")).status).toBe(403);
  });
});

describe("the scan column of work-orders.csv (contracts §89.2)", () => {
  it("yes, no, manual by the moments reached; empty when none is asked or due; a retracted scan does not count", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const wo = (title: string, require_scan: string, at: number) =>
      create("work_order", { site_id: p.site, asset_id: p.ids.machine, title, require_scan }, at);
    const scan = (woId: string, moment: string, at: number, extra: Record<string, unknown> = {}) =>
      append(
        "scan_confirmation",
        { site_id: p.site, work_order_id: woId, asset_id: p.ids.machine, moment, ...extra },
        at,
      );
    const move = (w: InstanceWrite, status: string): InstanceWrite => ({
      entity: "work_order",
      entity_id: w.entity_id,
      kind: "update",
      payload: { status, updated_at: s.clock.now() },
    });
    const manual = wo("Scan both, close by hand", "both", t);
    const missing = wo("Close never scanned", "close", t + 1);
    const scanned = wo("Started with a scan", "start", t + 2);
    const struck = wo("Start scan struck", "start", t + 3);
    const waiting = wo("Not started yet", "both", t + 4);
    await seed(s, [manual, missing, scanned, struck, waiting]);
    await seed(
      s,
      [manual, missing, scanned, struck].map((w) => move(w, "in_progress")),
    );
    await seed(
      s,
      [manual, missing].map((w) => move(w, "done")),
    );
    const t2 = s.clock.now();
    const struckScan = scan(struck.entity_id, "start", t2 + 3);
    await seed(s, [
      scan(manual.entity_id, "start", t2),
      scan(manual.entity_id, "close", t2 + 1, { manual: true, reason: "Label torn off" }),
      scan(scanned.entity_id, "start", t2 + 2),
      struckScan,
      scan(waiting.entity_id, "start", t2 + 4),
    ]);
    await seed(s, [
      {
        entity: "scan_confirmation",
        entity_id: ulid(s.clock.now()),
        kind: "retract",
        payload: { ...struckScan.payload, at: s.clock.now(), retracts: struckScan.entity_id },
      },
    ]);
    const res = await get(p.manager, "/api/export/work-orders.csv");
    const lines = records(await text(res));
    // Contracts §97.3: `parent` now sits between `scan` and `id`, so the cell is read by the
    // header's position of `scan`, not as the one before the id.
    const column = CSV_COLUMNS["work-orders"].indexOf("scan");
    expect(column).toBe(CSV_COLUMNS["work-orders"].indexOf("parent") - 1);
    const cell = (id: string) => {
      // contracts §122.13: `gl_code` follows `id`, §169.5: `quick_fix` closes the row
      const line = lines.find((l) => l.endsWith(`,${id},,`)) ?? "";
      const cells = line.split(",");
      return cells[cells.length - (CSV_COLUMNS["work-orders"].length - column)];
    };
    expect(cell(manual.entity_id)).toBe("manual");
    expect(cell(missing.entity_id)).toBe("no");
    expect(cell(scanned.entity_id)).toBe("yes");
    expect(cell(struck.entity_id)).toBe("no");
    expect(cell(waiting.entity_id)).toBe("");
    expect(cell(p.ids.wo)).toBe("");
  });
});

describe("the parent column of work-orders.csv (contracts §97.3)", () => {
  it("the number of the live parent_of link's parent; empty when unlinked or when the reader does not read the parent", async () => {
    const s = await server();
    const p = await plant(s);
    const t = s.clock.now();
    const wo = (title: string, site: string, at: number) =>
      create("work_order", { site_id: site, title }, at);
    const parent = wo("Overhaul line 2", p.site, t);
    const child = wo("Replace the belt", p.site, t + 1);
    const struck = wo("Check the guard", p.site, t + 2);
    const elsewhere = wo("Chicago overhaul", p.other, t + 3);
    const orphan = wo("Child of Chicago", p.site, t + 4);
    await seed(s, [parent, child, struck, elsewhere, orphan]);
    const link = (from: InstanceWrite, to: InstanceWrite, site: string, at: number) =>
      append(
        "wo_link",
        { from_id: from.entity_id, to_id: to.entity_id, kind: "parent_of", site_id: site },
        at,
      );
    const t2 = s.clock.now();
    const struckLink = link(parent, struck, p.site, t2 + 1);
    await seed(s, [
      link(parent, child, p.site, t2),
      struckLink,
      link(elsewhere, orphan, p.other, t2 + 2),
      // a related link is no parent
      append(
        "wo_link",
        { from_id: child.entity_id, to_id: struck.entity_id, kind: "related", site_id: p.site },
        t2 + 3,
      ),
    ]);
    await seed(s, [
      {
        entity: "wo_link",
        entity_id: ulid(s.clock.now()),
        kind: "retract",
        payload: { ...struckLink.payload, at: s.clock.now(), retracts: struckLink.entity_id },
      },
    ]);
    const lines = records(await text(await get(p.manager, "/api/export/work-orders.csv")));
    const header = (lines[0] ?? "").replace(BOM, "").split(",");
    // contracts §122.13: `gl_code` follows `id`; §169.5: `quick_fix` is the last
    expect(header.slice(-5)).toEqual(["scan", "parent", "id", "gl_code", "quick_fix"]);
    const cell = (id: string) => {
      const cells = (lines.find((l) => l.endsWith(`,${id},,`)) ?? "").split(",");
      return cells[cells.length - 4];
    };
    expect(cell(child.entity_id)).toBe(number(s, "work_order", parent.entity_id));
    expect(cell(child.entity_id)).not.toBe("");
    expect(cell(parent.entity_id)).toBe("");
    expect(cell(struck.entity_id)).toBe("");
    // the manager of the main site reads neither the Chicago work order nor its link
    expect(cell(orphan.entity_id)).toBe("");
  });
});
