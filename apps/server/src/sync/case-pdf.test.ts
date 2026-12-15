// Contracts §155: the machine Case PDF (`GET /api/assets/:id/case.pdf`). A golden plant — a machine
// with a gearbox under it and another machine beside it, stops of four reasons, fixed work orders
// with codes, labour, a part and another cost — gives a sheet whose text is pinned line by line:
// the tiles, the stops by reason, the card's figures, the maintenance cost, the top three causes, the
// repeats and, only when the plant set a rate, the cost of downtime. The same plant answers in
// Spanish, without money for a caller who sees no costs, and refuses an operator (403), a part of a
// machine and a bad period (400) and an unknown machine (404). Each file is audited as an export.

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { unzlibSync } from "fflate";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { casePdf, caseSheetOf } from "./case-pdf.ts";
import { ExportView } from "./export.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import type { InstanceWrite } from "./runtime.ts";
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
/** 2026-10-21 12:00 UTC. */
const NOW = Date.UTC(2026, 9, 21, 12, 0, 0);

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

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

function streamText(stream: PDFRawStream): string {
  const filter = stream.dict.get(PDFName.of("Filter"));
  const data = filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
  return new TextDecoder("latin1").decode(data);
}

/** Every line of text drawn in the PDF (Helvetica: WinAnsi bytes), page after page. */
async function textOf(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream);
    for (const content of streams.map(streamText)) {
      for (const m of content.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
        const hex = m[1] ?? "";
        const codes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < codes.length; i += 1) {
          codes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
        }
        out.push(new TextDecoder("windows-1252").decode(codes));
      }
    }
  }
  return out;
}

async function body(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

interface Plant {
  s: TestServer;
  admin: TestClient;
  technician: TestClient;
  operator: TestClient;
  viewer: TestClient;
  site: string;
  org: string;
  machine: string;
  gearbox: string;
  press: string;
}

async function plant(): Promise<Plant> {
  const s = await createTestServer({ clock: new testkit.ManualClock(NOW) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const tech = await inviteFor(admin, "Tom Technician", "technician");
  const technician = await pairClient(s, tech.code, "phone", "tech phone");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  const vw = await inviteFor(admin, "Vera Viewer", "viewer");
  const viewer = await pairClient(s, vw.code, "browser", "viewer browser");
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const t = s.clock.now();
  const hall = create("location", { site_id: site, name: "Hall A", code: "HA" }, t);
  await seed(s, [hall]);
  const machine = create(
    "asset",
    {
      site_id: site,
      name: "Filler 1",
      code: "A-0100",
      kind: "machine",
      location_id: hall.entity_id,
    },
    s.clock.now(),
  );
  await seed(s, [machine]);
  const gearbox = create(
    "asset",
    {
      site_id: site,
      name: "Gearbox",
      code: "A-0101",
      kind: "sub_assembly",
      parent_id: machine.entity_id,
    },
    s.clock.now(),
  );
  const press = create(
    "asset",
    { site_id: site, name: "Press", code: "A-0200", kind: "machine" },
    s.clock.now(),
  );
  const brd = create(
    "failure_code",
    { kind: "problem", code: "BRD", name: "Breakdown", active: true },
    s.clock.now(),
  );
  const wea = create(
    "failure_code",
    { kind: "problem", code: "WEA", name: "Wear", active: true },
    s.clock.now(),
  );
  const part = create(
    "part",
    { site_id: site, name: "Bearing", code: "P-0001", unit: "pcs", unit_cost: 10.5 },
    s.clock.now(),
  );
  await seed(s, [gearbox, press, brd, wea, part]);
  const storeroom = [...s.runtime.authority.store.scan("storeroom")].find(
    (r) => r.fields.site_id === site,
  )?.entity_id;

  const stop = (asset: InstanceWrite, daysAgo: number, hours: number, reason: string) =>
    create(
      "downtime_event",
      {
        site_id: site,
        asset_id: asset.entity_id,
        started_at: NOW - daysAgo * DAY,
        ended_at: NOW - daysAgo * DAY + hours * HOUR,
        reason,
        reported_by: tech.person_id,
      },
      s.clock.now(),
    );
  /** A corrective work order, opened, started and done (a done one cannot be created at once). */
  const fixed = (
    asset: InstanceWrite,
    title: string,
    daysAgo: number,
    problem: InstanceWrite | null,
  ): { create: InstanceWrite; steps: InstanceWrite[]; entity_id: string } => {
    const made = create(
      "work_order",
      {
        site_id: site,
        asset_id: asset.entity_id,
        title,
        type: "corrective",
        status: "open",
        priority: "medium",
        ...(problem ? { problem_code_id: problem.entity_id } : {}),
      },
      s.clock.now(),
    );
    const at = s.clock.now();
    const step = (fields: Record<string, unknown>): InstanceWrite => ({
      entity: "work_order",
      entity_id: made.entity_id,
      kind: "update",
      payload: { updated_at: at, ...fields },
    });
    return {
      create: made,
      entity_id: made.entity_id,
      steps: [
        step({ status: "in_progress" }),
        step({ status: "done", closed_at: NOW - daysAgo * DAY }),
      ],
    };
  };
  const w1 = fixed(machine, "Seal failed", 60, brd);
  const w2 = fixed(gearbox, "Bearing noise", 30, brd);
  const w3 = fixed(machine, "Belt worn", 5, wea);
  const w4 = fixed(machine, "Jam cleared", 4, null);
  const w5 = fixed(press, "Press seal", 5, brd);
  await seed(s, [
    stop(machine, 20, 5, "breakdown"),
    stop(gearbox, 9, 3, "breakdown"),
    stop(machine, 30, 10, "planned"),
    stop(machine, 2, 1, "unspecified"),
    stop(press, 3, 8, "breakdown"),
    // before the 90 days of the default window
    stop(machine, 200, 6, "breakdown"),
    ...[w1, w2, w3, w4, w5].map((w) => w.create),
  ]);
  await seed(
    s,
    [w1, w2, w3, w4, w5].flatMap((w) => w.steps),
  );
  const labour = (wo: { entity_id: string }, minutes: number, rate: number, daysAgo: number) =>
    append(
      "labor_entry",
      {
        site_id: site,
        work_order_id: wo.entity_id,
        person_id: tech.person_id,
        minutes,
        rate_at: rate,
        worked_on: NOW - daysAgo * DAY,
      },
      NOW - daysAgo * DAY,
    );
  await seed(s, [
    labour(w1, 60, 50, 60), // $50
    labour(w2, 120, 40, 30), // $80
    labour(w3, 30, 60, 5), // $30
    labour(w1, 600, 50, 200), // older than the window: left out
    append(
      "additional_cost",
      { site_id: site, work_order_id: w2.entity_id, amount: 25, label: "Crane hire" },
      NOW - 30 * DAY,
    ),
    ...(storeroom
      ? [
          append(
            "inventory_movement",
            {
              site_id: site,
              part_id: part.entity_id,
              storeroom_id: storeroom,
              delta: -2,
              reason: "consumption",
              work_order_id: w3.entity_id,
              unit_cost_at: 10.5,
            },
            NOW - 5 * DAY,
          ),
        ]
      : []),
  ]);
  return {
    s,
    admin,
    technician,
    operator,
    viewer,
    site,
    org,
    machine: machine.entity_id,
    gearbox: gearbox.entity_id,
    press: press.entity_id,
  };
}

/** The card's window: 90 days back to tomorrow. */
const WINDOW = `from=${NOW - 90 * DAY}&to=${NOW + DAY}`;

async function sheet(client: TestClient, id: string, query = WINDOW): Promise<string[]> {
  const res = await client.fetch(`/api/assets/${id}/case.pdf?${query}`);
  expect(res.status).toBe(200);
  return textOf(await body(res));
}

describe("the machine Case PDF (contracts §155)", () => {
  it("prints the stops, figures, cost, causes and repeats of the machine and its parts, and no cost of downtime without a rate", async () => {
    const p = await plant();
    const res = await p.technician.fetch(`/api/assets/${p.machine}/case.pdf?lang=en&${WINDOW}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="lkup-case-A-0100-\d{4}-\d\d-\d\d-2026-10-21\.pdf"$/,
    );
    const bytes = await body(res);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe("Machine case A-0100 Filler 1");
    expect(doc.getPageCount()).toBe(1);
    const text = await textOf(bytes);

    // the head
    expect(text).toContain("A-0100");
    expect(text).toContain("Filler 1");
    expect(text).toContain("Hall A");
    expect(text.some((l) => /^[A-Z][a-z]{2} \d+, 2026 – Oct 21, 2026$/.test(l))).toBe(true);
    // the tiles: 4 stops of the machine and its gearbox, 8 h of breakdown, $206 of maintenance
    expect(text).toContain("Stops");
    expect(text).toContain("4");
    expect(text).toContain("Downtime");
    expect(text).toContain("8 h");
    expect(text).toContain("Maintenance cost");
    expect(text).toContain("$206.00");
    // the stops by reason, most hours first
    expect(text).toContain("Stops by reason");
    const at = (line: string) => text.indexOf(line);
    expect(at("Planned stop")).toBeGreaterThan(-1);
    expect(at("Planned stop")).toBeLessThan(at("Breakdown"));
    expect(text).toContain("10 h");
    expect(text).toContain("Not specified");
    expect(text).toContain("All stops (4)");
    expect(text).toContain("19 h");
    // the card's figures for the same window: two breakdowns, 4 h to repair, 99.6 % available
    expect(text).toContain("Breakdowns");
    expect(text).toContain("2");
    expect(text).toContain("99.6%");
    expect(text).toContain("1,076 h");
    expect(text).toContain("4 h");
    expect(text).toContain(
      "Downtime, MTBF, MTTR and availability count breakdown stops only; the other stops are listed above.",
    );
    expect(text).toContain(
      "Stops without a reason: 1. They are listed above and not counted in the figures.",
    );
    // the cost: the 200-day-old labour is outside the window
    expect(text).toContain("$160.00");
    expect(text).toContain("$21.00");
    expect(text).toContain("$25.00");
    // the top causes, the work orders without a code, the repeats
    expect(text).toContain("Top 3 causes");
    expect(text).toContain("BRD · Breakdown");
    expect(text).toContain("WEA · Wear");
    expect(text).toContain("Work orders without a problem code: 1");
    expect(text).toContain(
      "Repeats: 1 — fixed again with the same problem code on this machine within 90 days of the previous fix.",
    );
    // no rate in the settings: no such line
    expect(text.join("\n")).not.toContain("Cost of downtime");
    // the footer
    expect(text.some((l) => l.startsWith("Printed ") && l.endsWith(" by Tom Technician"))).toBe(
      true,
    );
    expect(text).toContain("Page 1 of 1");
    // audited as an export
    const audit = p.s.runtime.listAudit(10).filter((e) => e.what === "export");
    expect(audit.map((a) => a.detail)).toContainEqual({
      dataset: "case_pdf",
      format: "pdf",
      rows: 4,
      asset_id: p.machine,
      from: NOW - 90 * DAY,
      to: NOW + DAY,
    });
  });

  it("prints the cost of downtime once the plant sets a rate: the breakdown hours times the rate", async () => {
    const p = await plant();
    await seed(p.s, [
      {
        entity: "org",
        entity_id: p.org,
        kind: "update",
        payload: { settings: { downtime_hour_cost: 1200.5 }, updated_at: p.s.clock.now() },
      },
    ]);
    const text = await sheet(p.viewer, p.machine);
    expect(text).toContain("Cost of downtime");
    expect(text).toContain("8 h of breakdown × $1,200.50 per hour");
    expect(text).toContain("$9,604.00");
    // a viewer reads the sheet like a technician
    expect(text).toContain("$206.00");
  });

  it("a longer window reaches the older stops and their labour", async () => {
    const p = await plant();
    const text = await sheet(p.technician, p.machine, `from=${NOW - 400 * DAY}&to=${NOW + DAY}`);
    expect(text).toContain("All stops (5)");
    // $160 + 600 min at $50 an hour = $660
    expect(text).toContain("$660.00");
  });

  it("speaks Spanish on request", async () => {
    const p = await plant();
    const text = await sheet(p.technician, p.machine, `lang=es&${WINDOW}`);
    expect(text).toContain("Paradas por motivo");
    expect(text).toContain("Parada planificada");
    expect(text).toContain("Costo de mantenimiento");
    expect(text).toContain("Las 3 causas principales");
    expect(text).toContain("Todas las paradas (4)");
  });

  it("leaves the money out of the data and the sheet for a caller who sees no costs", async () => {
    const p = await plant();
    const actor = p.s.runtime.authority.getActor(p.admin.person_id);
    if (!actor) throw new Error("no admin");
    const view = new ExportView(p.s.runtime.authority.projectionFor(actor));
    const data = caseSheetOf(view, p.machine, { from: NOW - 90 * DAY, to: NOW + DAY }, NOW, {
      seesMoney: false,
      downtimeHourCost: 1200,
    });
    if (typeof data === "string") throw new Error(data);
    expect(data.sheet.maintenance).toBeNull();
    expect(data.sheet.downtime_cost).toBeNull();
    const bytes = await casePdf({
      env: {
        view,
        lang: "en",
        now: NOW,
        printedBy: "Admin",
        linkBase: "https://lkup.test",
        orgName: "Acme",
        orgCurrency: "USD",
        logo: null,
        blob: () => null,
      },
      data,
    });
    const text = (await textOf(bytes)).join("\n");
    expect(text).toContain("Stops by reason");
    expect(text).toContain("BRD · Breakdown");
    expect(text).not.toContain("Maintenance cost");
    expect(text).not.toContain("Cost of downtime");
    expect(text).not.toContain("$");
  });
});

/**
 * A link of the machine's LineKeeper device with a snapshot, as the bridge keeps it (contracts
 * §181.1): the rows' statuses in the device's order, taken `at`. `revoked` makes it a dead link.
 */
function keepSnapshot(
  p: Plant,
  statuses: string[],
  at: number,
  over: { revoked?: boolean; snapshot?: boolean; hello?: boolean } = {},
): void {
  const id = ulid(NOW);
  const rows = statuses.map((status, i) => ({
    key: `row${i}`,
    label: `Row ${i}`,
    status,
    detail: "",
  }));
  p.s.runtime.db.run(
    `INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name,
       created_by, created_at, bound_at, revoked_at, readiness_json, readiness_at)
     VALUES ($id, 'Panel', $asset, $hash, 'AbCd', $device, 'Panel', 'U1', $now, $now, $revoked, $json, $at)`,
    {
      id,
      asset: p.machine,
      hash: `hash-${id}`,
      device: over.hello === false ? null : "device-1",
      now: NOW,
      revoked: over.revoked ? NOW : null,
      json: over.snapshot === false ? null : JSON.stringify({ rows }),
      at: over.snapshot === false ? null : at,
    },
  );
}

describe("the readiness line of the machine's LineKeeper device (contracts §181.1)", () => {
  const LINE = /^Recovery readiness \(LineKeeper device, (.+)\): (.+)$/;

  it("is one line under the head, counted by LK Up from the rows: saved of all, then only the other statuses that occur", async () => {
    const p = await plant();
    keepSnapshot(p, ["saved", "saved", "saved", "saved", "stale", "unknown"], NOW - 2 * DAY);
    const text = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    const line = text.find((l) => l.startsWith("Recovery readiness"));
    expect(line).toBe(
      "Recovery readiness (LineKeeper device, Oct 19, 2026): 4 of 6 saved, 1 out of date, 1 unknown",
    );
    // under the head's facts, above the tiles
    expect(text.indexOf(line ?? "")).toBeGreaterThan(text.indexOf("Hall A"));
    expect(text.indexOf(line ?? "")).toBeLessThan(text.indexOf("Stops"));
  });

  it("names every status that occurs, in the order saved, out of date, missing, unknown; zero rows saved reads «0 of n saved»", async () => {
    const p = await plant();
    keepSnapshot(p, ["missing", "missing", "unknown", "stale"], NOW - HOUR);
    const text = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    expect(text.find((l) => LINE.test(l))).toBe(
      "Recovery readiness (LineKeeper device, Oct 21, 2026): 0 of 4 saved, 1 out of date, 2 missing, 1 unknown",
    );
  });

  it("speaks Spanish with the sheet", async () => {
    const p = await plant();
    keepSnapshot(p, ["saved", "stale"], NOW - HOUR);
    const text = await sheet(p.technician, p.machine, `lang=es&${WINDOW}`);
    expect(text.find((l) => l.startsWith("Preparación para la recuperación"))).toMatch(
      /^Preparación para la recuperación \(dispositivo LineKeeper, .+\): 1 de 2 guardados, 1 desactualizados$/,
    );
    expect(text.some((l) => l.startsWith("Recovery readiness"))).toBe(false);
  });

  it("is not drawn without a snapshot: no device, a device that sent none, a link that never said hello, a revoked link", async () => {
    const p = await plant();
    const has = async () =>
      (await sheet(p.technician, p.machine, `lang=en&${WINDOW}`)).some((l) =>
        l.includes("Recovery readiness"),
      );
    expect(await has()).toBe(false);
    keepSnapshot(p, ["saved"], NOW - HOUR, { snapshot: false });
    expect(await has()).toBe(false);
    p.s.runtime.db.run("DELETE FROM lk_device_link");
    keepSnapshot(p, ["saved"], NOW - HOUR, { hello: false });
    expect(await has()).toBe(false);
    p.s.runtime.db.run("DELETE FROM lk_device_link");
    keepSnapshot(p, ["saved"], NOW - HOUR, { revoked: true });
    expect(await has()).toBe(false);
    p.s.runtime.db.run("DELETE FROM lk_device_link");
    keepSnapshot(p, ["saved"], NOW - HOUR);
    expect(await has()).toBe(true);
  });

  it("is for those who read the sheet: a viewer gets it, an operator is refused as before", async () => {
    const p = await plant();
    keepSnapshot(p, ["saved", "missing"], NOW - HOUR);
    expect(
      (await sheet(p.viewer, p.machine, `lang=en&${WINDOW}`)).some((l) =>
        l.startsWith("Recovery readiness"),
      ),
    ).toBe(true);
    expect((await p.operator.fetch(`/api/assets/${p.machine}/case.pdf?${WINDOW}`)).status).toBe(
      403,
    );
  });
});

/**
 * A dead-simple link of the machine's LineKeeper device and the contexts it kept for stops
 * (contracts §181.3): `[stop id, message, upstream, downstream]` each. The rows are as the bridge
 * writes them; what is tested here is what the sheet does with them.
 */
function keepContexts(
  p: Plant,
  rows: Array<[string, string, string | null, string | null]>,
  over: { name?: string | null } = {},
): void {
  const link = ulid(NOW);
  p.s.runtime.db.run(
    `INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name,
       created_by, created_at, bound_at)
     VALUES ($id, 'Panel', $asset, $hash, 'AbCd', 'device-1', $name, 'U1', $now, $now)`,
    { id: link, asset: p.machine, hash: `hash-${link}`, now: NOW, name: over.name ?? "Panel" },
  );
  for (const [stop, message, upstream, downstream] of rows) {
    p.s.runtime.db.run(
      `INSERT INTO lk_device_stop_context (downtime_id, link_id, event_id, kind, at, code, message,
         upstream, downstream, candidates_json, received_at)
       VALUES ($stop, $link, $event, 'finding_opened', $now, 'code', $message, $up, $down, '[]', $now)`,
      { stop, link, event: `e-${stop}`, now: NOW, message, up: upstream, down: downstream },
    );
  }
}

/** The machine's own stops by how long ago they started, in days. */
function stopsOfMachine(p: Plant): Map<number, string> {
  const out = new Map<number, string>();
  for (const s of p.s.runtime.authority.store.scan("downtime_event")) {
    if (s.cls === "editable" && s.fields.asset_id === p.machine) {
      out.set(Math.round((NOW - Number(s.fields.started_at)) / DAY), s.entity_id);
    }
  }
  return out;
}

describe("the stops with what the machine saw (contracts §181.3)", () => {
  const HEADING = "Stops with what the machine saw";

  it("lists the stops of the period that have a context, newest first, with the date, the length, the message and the boundary", async () => {
    const p = await plant();
    const stops = stopsOfMachine(p);
    keepContexts(p, [
      [stops.get(20) ?? "", "The clamp never closed.", "Cycle start", "Clamp closed"],
      [stops.get(2) ?? "", "Nothing moves.", null, "Only one end"],
      [stops.get(30) ?? "", "Overtemperature at the drive.", "Drive", "Motor"],
    ]);
    const text = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    const at = text.indexOf(HEADING);
    expect(at).toBeGreaterThan(text.indexOf("Stops by reason"));
    // after the stops block, before the causes
    expect(at).toBeLessThan(text.indexOf("Top 3 causes"));
    const lines = text.slice(at + 1, at + 6);
    // newest first: 2 days ago (1 h), 20 days ago (5 h), 30 days ago (10 h)
    expect(lines[0]).toMatch(/ · 1 h — Nothing moves\.$/);
    // a boundary needs both ends
    expect(lines[1]).toMatch(/ · 5 h — The clamp never closed\.$/);
    // the arrow is spelled «->» by the sheet's Helvetica (the same rule as any text it draws)
    expect(lines[2]).toBe("Between: Cycle start -> Clamp closed");
    expect(lines[3]).toMatch(/ · 10 h — Overtemperature at the drive\.$/);
    expect(lines[4]).toBe("Between: Drive -> Motor");
    expect(text.some((l) => l.includes("Only one end"))).toBe(false);
  });

  it("leaves out the stops without a context, those outside the period and a heading when none has one", async () => {
    const p = await plant();
    const none = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    expect(none.some((l) => l.includes(HEADING))).toBe(false);
    const stops = stopsOfMachine(p);
    // the stop 200 days ago is outside the 90-day window
    keepContexts(p, [[stops.get(200) ?? "", "Too old.", "A", "B"]]);
    const old = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    expect(old.some((l) => l.includes(HEADING) || l.includes("Too old."))).toBe(false);
    // a window that reaches it lists it
    const wide = await sheet(
      p.technician,
      p.machine,
      `lang=en&from=${NOW - 300 * DAY}&to=${NOW + DAY}`,
    );
    expect(wide.some((l) => l.includes("Too old."))).toBe(true);
  });

  it("lists at most the newest ten", async () => {
    const p = await plant();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = ulid(NOW + i);
      await seed(p.s, [
        {
          entity: "downtime_event",
          entity_id: id,
          kind: "create",
          payload: {
            site_id: p.site,
            asset_id: p.machine,
            started_at: NOW - 80 * DAY + i * HOUR,
            ended_at: NOW - 80 * DAY + i * HOUR + 600_000,
            reason: "breakdown",
            reported_by: null,
            created_at: NOW,
            updated_at: NOW,
          },
        },
      ]);
      ids.push(id);
    }
    keepContexts(
      p,
      ids.map((id, i) => [id, `Message ${i}`, null, null]),
    );
    const text = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    const shown = text.filter((l) => /— Message \d+$/.test(l));
    expect(shown).toHaveLength(10);
    expect(shown[0]).toMatch(/ · 10 min — Message 11$/);
    expect(shown[9]).toMatch(/— Message 2$/);
  });

  it("speaks Spanish with the sheet, and a stop that is still down says so", async () => {
    const p = await plant();
    await seed(p.s, [
      create(
        "downtime_event",
        {
          site_id: p.site,
          asset_id: p.machine,
          started_at: NOW - 3 * HOUR,
          reason: "breakdown",
          reported_by: null,
        },
        NOW,
      ),
    ]);
    const open = [...p.s.runtime.authority.store.scan("downtime_event")].find(
      (s) => s.cls === "editable" && s.fields.asset_id === p.machine && s.fields.ended_at == null,
    );
    keepContexts(p, [[open?.entity_id ?? "", "Nada se mueve.", "Inicio", "Pinza"]]);
    const es = await sheet(p.technician, p.machine, `lang=es&${WINDOW}`);
    const at = es.indexOf("Paradas con lo que vio la máquina");
    expect(at).toBeGreaterThan(0);
    expect(es[at + 1]).toMatch(/ · 3 h, aún parada — Nada se mueve\.$/);
    expect(es[at + 2]).toBe("Entre: Inicio -> Pinza");
    const en = await sheet(p.technician, p.machine, `lang=en&${WINDOW}`);
    expect(en.find((l) => l.endsWith("Nada se mueve."))).toMatch(/ · 3 h, still down — /);
  });

  it("is only for those who read the sheet: an operator is refused as before", async () => {
    const p = await plant();
    keepContexts(p, [[stopsOfMachine(p).get(2) ?? "", "Secret.", "A", "B"]]);
    const res = await p.operator.fetch(`/api/assets/${p.machine}/case.pdf?${WINDOW}`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("Secret");
    expect(
      (await sheet(p.viewer, p.machine, `lang=en&${WINDOW}`)).some((l) => l.includes("Secret.")),
    ).toBe(true);
  });
});

describe("who may ask, and for what (contracts §155.1)", () => {
  it("an operator gets 403; a machine that does not exist, 404; a part of a machine, 400", async () => {
    const p = await plant();
    expect((await p.operator.fetch(`/api/assets/${p.machine}/case.pdf?${WINDOW}`)).status).toBe(
      403,
    );
    expect((await p.technician.fetch(`/api/assets/${ulid(NOW)}/case.pdf?${WINDOW}`)).status).toBe(
      404,
    );
    expect((await p.technician.fetch(`/api/assets/not-an-id/case.pdf?${WINDOW}`)).status).toBe(404);
    const part = await p.technician.fetch(`/api/assets/${p.gearbox}/case.pdf?${WINDOW}`);
    expect(part.status).toBe(400);
    expect(await part.json()).toEqual({ error: "invalid", detail: "machine" });
    expect((await p.technician.fetch(`/api/assets/${p.press}/case.pdf?${WINDOW}`)).status).toBe(
      200,
    );
  });

  it("refuses a missing, reversed or too long period", async () => {
    const p = await plant();
    const bad = async (query: string) => {
      const res = await p.technician.fetch(`/api/assets/${p.machine}/case.pdf?${query}`);
      expect(res.status, query).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid", detail: "period" });
    };
    await bad("");
    await bad(`from=${NOW}`);
    await bad(`from=${NOW}&to=${NOW}`);
    await bad(`from=${NOW}&to=${NOW - DAY}`);
    await bad(`from=x&to=${NOW}`);
    await bad(`from=${NOW - 733 * DAY}&to=${NOW}`);
    // 732 days is the longest
    const longest = await p.technician.fetch(
      `/api/assets/${p.machine}/case.pdf?from=${NOW - 732 * DAY}&to=${NOW}`,
    );
    expect(longest.status).toBe(200);
  });

  it("needs a session", async () => {
    const p = await plant();
    const res = await p.s.app.request(`/api/assets/${p.machine}/case.pdf?${WINDOW}`);
    expect(res.status).toBe(401);
  });
});
