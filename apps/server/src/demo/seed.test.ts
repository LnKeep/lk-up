import {
  belowMinimum,
  ChecklistSchema,
  counterTotal,
  meterForecast,
  STARTER_FAILURE_CODES,
  stockByPart,
  stockOf,
} from "@lkup/schema";
import { type EditableState, type EntityState, testkit, ulid } from "@lkup/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pmWorkOrderId } from "../sync/pm.ts";
import { SYSTEM_ACTOR_ID } from "../sync/policies.ts";
import { createTestServer, pairClient, type TestServer } from "../sync/testkit.ts";
import { DEMO_METERS, DEMO_SEALER_CHECK } from "./checklists-meters.ts";
import { DEMO_COMPONENTS, DEMO_POSITIONS, DEMO_REPLACEMENT } from "./components.ts";
import { DEMO_ASSETS, DEMO_FAULTS, DEMO_PEOPLE, DEMO_PM } from "./content.ts";
import { doneCodes, starterCodeId } from "./failure-codes.ts";
import {
  DEMO_CONTRACTOR_COST,
  DEMO_HOURLY_RATES,
  DEMO_REPLACEMENT_COST,
  HELPER_FROM_MS,
} from "./labor.ts";
import { DEMO_PART_CATEGORIES, DEMO_PARTS, DEMO_STOCK_OUTCOMES } from "./parts.ts";
import { DEMO_SEED } from "./plan.ts";
import { DEMO_METER_PM } from "./pm-meter.ts";
import { DEMO_PROCEDURES } from "./procedures.ts";
import { DemoError, type DemoSeedResult, isDemoPlant, seedDemoPlant } from "./seed.ts";

// 10:00 in Los Angeles on the day the demo plant was written.
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);
const DAY = 86_400_000;

type Seeded = Extract<DemoSeedResult, { status: "seeded" }>;

function states(server: TestServer, entity: string): EntityState[] {
  return [...server.runtime.authority.store.scan(entity)];
}

function live(server: TestServer, entity: string): EditableState[] {
  return states(server, entity).filter(
    (s): s is EditableState => s.cls === "editable" && !s.fields.deleted_at,
  );
}

function rows(server: TestServer, entity: string): Array<Record<string, unknown>> {
  return states(server, entity).flatMap((s) =>
    s.cls === "row" ? [{ ...s.fields, id: s.entity_id }] : [],
  );
}

/** The ops the seeding committed, with the first-run ids (random per server) named instead. */
function seededOps(server: TestServer, result: Seeded) {
  const log = server.runtime.authority.log;
  const first = log.length - result.counts.ops;
  const base = log.slice(0, first).map((e) => e.op.entity_id);
  return log.slice(first).map(({ op }) => {
    let payload = JSON.stringify(op.payload);
    for (const [i, id] of base.entries()) payload = payload.replaceAll(id, `BASE${i}`);
    const entityId = base.includes(op.entity_id)
      ? `BASE${base.indexOf(op.entity_id)}`
      : op.entity_id;
    return { op_id: op.op_id, entity: op.entity, entity_id: entityId, kind: op.kind, payload };
  });
}

async function seededServer(seed = DEMO_SEED): Promise<{ server: TestServer; result: Seeded }> {
  const server = await createTestServer({ clock: new testkit.ManualClock(NOW) });
  const result = await seedDemoPlant(server.runtime, { now: NOW, seed });
  if (result.status !== "seeded") throw new Error("the plant was not seeded");
  return { server, result };
}

describe("the demo plant (contracts §33)", () => {
  let server: TestServer;
  let result: Seeded;

  beforeAll(async () => {
    ({ server, result } = await seededServer());
  }, 30_000);
  afterAll(() => server?.destroy());

  it("passes the authority: every op of the seeding is accepted", () => {
    const log = server.runtime.authority.log;
    expect(result.counts.ops).toBeGreaterThan(1000);
    const refused = log.filter((e) => e.op.result.status !== "accepted");
    expect(refused.map((e) => `${e.op.entity} ${e.op.result.reason}`)).toEqual([]);
    expect(log.slice(-result.counts.ops).every((e) => e.op.actor_id === SYSTEM_ACTOR_ID)).toBe(
      true,
    );
    expect(isDemoPlant(server.runtime.authority.store)).toBe(true);
  });

  it("has the plant of the content: org, site, locations, categories, assets, people, PM", () => {
    const c = result.counts;
    expect(c).toMatchObject({
      assets: DEMO_ASSETS.length + DEMO_POSITIONS.length,
      locations: 12,
      categories: 13 + DEMO_PART_CATEGORIES.length,
      people: DEMO_PEOPLE.length,
      // The simple schedules, the typed "Sealer heaters check" (contracts §38) and the meter
      // schedule "Filler gearbox oil change" (contracts §54).
      pm_schedules: DEMO_PM.length + 2,
      documents: 2,
      meters: DEMO_METERS.length,
    });
    expect(DEMO_ASSETS.length).toBe(149);
    expect(c.people).toBe(9);
    expect(c.work_orders).toBeGreaterThanOrEqual(120);
    expect(c.work_orders).toBeLessThanOrEqual(150);
    expect(c.requests).toBe(40);
    expect(c.downtime_events).toBeGreaterThanOrEqual(20);
    expect(c.downtime_events).toBeLessThanOrEqual(30);
    const [org] = live(server, "org");
    expect(org?.fields).toMatchObject({
      name: "Riverside Foods (demo)",
      settings: { demo: true },
      setup_completed_at: NOW,
    });
    const [site] = live(server, "site");
    expect(site?.fields).toMatchObject({
      name: "Riverside plant",
      timezone: "America/Los_Angeles",
      locale: "en-US",
      currency: "USD",
    });
    // The first-run administrator became the demo's; nobody else is an administrator.
    const admins = live(server, "membership").filter((m) => m.fields.role === "admin");
    expect(admins).toHaveLength(1);
    const admin = live(server, "person").find((p) => p.entity_id === admins[0]?.fields.person_id);
    expect(admin?.fields).toMatchObject({ name: "Alex Admin", email: "admin@riverside.example" });
    const categories = live(server, "category").map((c) => c.fields.applies_to);
    expect(new Set(categories)).toEqual(new Set(["asset", "work_order", "part"]));
    expect(live(server, "asset").every((a) => typeof a.fields.category_id === "string")).toBe(true);
  });

  it("has the components of the owner's machine: installed instances, two spares, one replacement (contracts §37)", () => {
    const store = server.runtime.authority.store;
    const components = live(server, "component_instance");
    expect(components).toHaveLength(DEMO_COMPONENTS.length);
    expect(result.counts.components).toBe(DEMO_COMPONENTS.length);
    const byStatus = (status: string) => components.filter((c) => c.fields.status === status);
    expect(
      byStatus("spare")
        .map((c) => c.fields.serial)
        .sort(),
    ).toEqual(["HC-1140-0309", "MPL-2025-0043"]);
    expect(byStatus("removed").map((c) => c.fields.serial)).toEqual(["MPL-2024-0118"]);
    expect(byStatus("removed")[0]?.fields).toMatchObject({ position_id: null, installed_at: null });
    // every installed instance sits in a live position of the machine, one per position
    const positions = byStatus("installed").map((c) => String(c.fields.position_id));
    expect(positions).toHaveLength(DEMO_COMPONENTS.filter((c) => c.position !== null).length);
    expect(new Set(positions).size).toBe(positions.length);
    for (const id of positions) expect(store.get("asset", id)?.fields.kind).toBe("position");
    // the replacement: both records on the position under a work order done with cause and
    // action within the last 90 days; the spare it took is installed there now
    const records = rows(server, "installation_record");
    expect(records).toHaveLength(result.counts.installations);
    expect(records).toHaveLength(positions.length + 2);
    const swapped = records.filter((r) => typeof r.work_order_id === "string");
    expect(swapped.map((r) => r.action).sort()).toEqual(["installed", "removed"]);
    const woId = String(swapped[0]?.work_order_id);
    const wo = store.get("work_order", woId);
    expect(wo?.fields).toMatchObject({
      title: DEMO_REPLACEMENT.title,
      cause: DEMO_REPLACEMENT.cause,
      action: DEMO_REPLACEMENT.action,
    });
    expect(["done", "closed"]).toContain(wo?.fields.status);
    expect(Number(wo?.fields.created_at)).toBeGreaterThan(NOW - 90 * DAY);
    const position = swapped[0]?.position_id;
    expect(wo?.fields.asset_id).toBe(position);
    const newMotor = components.find((c) => c.fields.serial === "MPL-2025-0042");
    expect(newMotor?.fields).toMatchObject({ status: "installed", position_id: position });
    for (const r of swapped) expect(Number(r.at)).toBeLessThan(Number(wo?.fields.closed_at));
  });

  it("numbers the owner's machine A-0001, and requests and work orders in time order", () => {
    const machine = server.runtime.authority.store.get("asset", result.plan.ids.machine);
    expect(machine?.fields).toMatchObject({ code: "A-0001", model: "RCF-100" });
    const codes = live(server, "asset").map((a) => a.fields.code);
    expect(new Set(codes).size).toBe(149 + DEMO_POSITIONS.length);
    // the component positions (contracts §37) are numbered after the content's assets
    expect(codes).toContain(`A-${String(149 + DEMO_POSITIONS.length).padStart(4, "0")}`);
    for (const entity of ["request", "work_order"]) {
      const byTime = live(server, entity).sort(
        (a, b) => Number(a.fields.created_at) - Number(b.fields.created_at),
      );
      const numbers = byTime.map((s) => Number(String(s.fields.number).split("-")[1]));
      expect(numbers, entity).toEqual(numbers.map((_, i) => i + 1));
    }
  });

  it("dates everything in the past, about 90 days of history", () => {
    const pastFields = ["created_at", "updated_at", "at", "started_at", "ended_at", "closed_at"];
    for (const { op } of server.runtime.authority.log.slice(-result.counts.ops)) {
      for (const field of [...pastFields, "triaged_at", "read_at"]) {
        const value = op.payload[field];
        if (typeof value === "number")
          expect(value, `${op.entity}.${field}`).toBeLessThanOrEqual(NOW);
      }
    }
    const oldest = Math.min(...live(server, "request").map((r) => Number(r.fields.created_at)));
    expect(NOW - oldest).toBeGreaterThan(80 * DAY);
    expect(NOW - oldest).toBeLessThan(95 * DAY);
  });

  it("keeps a parts catalog with stock (contracts §35): P-0001…, compatibility, receipts and 90 days of consumption, two below minimum and one negative", () => {
    const parts = live(server, "part");
    expect(parts).toHaveLength(DEMO_PARTS.length);
    expect(result.counts.parts).toBe(DEMO_PARTS.length);
    expect(DEMO_PARTS.length).toBeGreaterThanOrEqual(60);
    const codes = parts.map((p) => String(p.fields.code)).sort();
    expect(codes[0]).toBe("P-0001");
    expect(new Set(codes).size).toBe(parts.length);
    expect(parts.every((p) => typeof p.fields.category_id === "string")).toBe(true);
    expect(parts.every((p) => /^[ABC]-\d\d$/.test(String(p.fields.bin)))).toBe(true);
    const compat = live(server, "part_compatibility");
    expect(compat.length).toBeGreaterThan(100);
    const assets = new Set(live(server, "asset").map((a) => a.entity_id));
    const partIds = new Set(parts.map((p) => p.entity_id));
    for (const c of compat) {
      expect(partIds.has(String(c.fields.part_id))).toBe(true);
      expect(assets.has(String(c.fields.asset_id))).toBe(true);
    }
    // the machine's sub-assemblies have parts to pick from
    const machineParts = compat.filter((c) => c.fields.asset_id === result.plan.ids.rotor);
    expect(machineParts.length).toBeGreaterThan(0);

    const moves = rows(server, "inventory_movement");
    expect(result.counts.movements).toBe(moves.length);
    const [storeroom] = live(server, "storeroom");
    expect(storeroom).toBeTruthy();
    expect(moves.every((m) => m.storeroom_id === storeroom?.entity_id)).toBe(true);
    const receipts = moves.filter((m) => m.reason === "receipt");
    expect(receipts).toHaveLength(DEMO_PARTS.length);
    expect(receipts.every((m) => m.note === "Opening stock" && Number(m.delta) > 0)).toBe(true);
    const used = moves.filter((m) => m.reason === "consumption");
    expect(used.length).toBeGreaterThan(40);
    const workOrders = new Map(live(server, "work_order").map((w) => [w.entity_id, w.fields]));
    const people = new Set(live(server, "person").map((p) => p.entity_id));
    for (const m of used) {
      const wo = workOrders.get(String(m.work_order_id));
      expect(wo, String(m.id)).toBeTruthy();
      expect(["done", "closed"]).toContain(wo?.status);
      expect(Number(m.at)).toBeLessThan(Number(wo?.closed_at));
      expect(people.has(String(m.by))).toBe(true);
      expect(typeof m.unit_cost_at).toBe("number");
    }
    const oldestUse = Math.min(...used.map((m) => Number(m.at)));
    expect(NOW - oldestUse).toBeGreaterThan(60 * DAY);

    // stock: two parts below their minimum, one negative, everything else at or above
    const stock = stockByPart(
      moves.map((m) => ({
        part_id: String(m.part_id),
        storeroom_id: String(m.storeroom_id),
        delta: Number(m.delta),
        retracts: (m.retracts as string | null) ?? null,
        retracted_by: null,
      })),
    );
    const catalog = parts.map((p) => ({
      id: p.entity_id,
      name: String(p.fields.name),
      min_qty: typeof p.fields.min_qty === "number" ? p.fields.min_qty : null,
    }));
    const byName = new Map(DEMO_PARTS.map((p) => [p.name, p.key]));
    const below = belowMinimum(catalog, stock).map((p) => byName.get(p.name));
    expect(below.sort()).toEqual([...DEMO_STOCK_OUTCOMES.belowMinimum].sort());
    const negative = catalog.filter((p) => stockOf(stock, p.id) < 0).map((p) => byName.get(p.name));
    expect(negative).toEqual([DEMO_STOCK_OUTCOMES.negative]);
    const cartridge = catalog.find((p) => byName.get(p.name) === DEMO_STOCK_OUTCOMES.negative);
    expect(stockOf(stock, cartridge?.id ?? "")).toBe(-1);
  });

  it("has requests in every status, Spanish ones from operators who read Spanish, an anonymous one", () => {
    const requests = live(server, "request");
    const statuses = new Set(requests.map((r) => r.fields.status));
    expect(statuses).toEqual(new Set(["new", "accepted", "merged", "rejected"]));
    const spanish = new Set(DEMO_FAULTS.map((f) => f.request_es));
    const people = new Map(live(server, "person").map((p) => [p.entity_id, p.fields]));
    const inSpanish = requests.filter((r) => spanish.has(String(r.fields.title)));
    expect(inSpanish.length).toBeGreaterThanOrEqual(5);
    for (const r of inSpanish) {
      expect(people.get(String(r.fields.reporter_id))?.locale).toBe("es");
    }
    expect(requests.some((r) => r.fields.reporter_id == null && r.fields.reporter_name)).toBe(true);
    for (const r of requests.filter((x) => x.fields.status === "merged")) {
      const target = server.runtime.authority.store.get("request", String(r.fields.merged_into_id));
      expect(target?.fields.status).toBe("accepted");
    }
    for (const r of requests.filter((x) => x.fields.status === "accepted")) {
      const wo = server.runtime.authority.store.get("work_order", String(r.fields.work_order_id));
      expect(wo?.fields.source_request_id).toBe(r.entity_id);
    }
  });

  it("has work orders in every status: finished ones with cause and action, holds with a reason, a few overdue", () => {
    const wos = live(server, "work_order");
    const statuses = new Set(wos.map((w) => w.fields.status));
    expect(statuses).toEqual(new Set(["open", "in_progress", "on_hold", "done", "closed"]));
    const finishedBreakdowns = wos.filter(
      (w) => w.fields.source_request_id && ["done", "closed"].includes(String(w.fields.status)),
    );
    expect(finishedBreakdowns.length).toBeGreaterThan(20);
    for (const w of finishedBreakdowns) {
      expect(w.fields.cause, String(w.fields.number)).toBeTruthy();
      expect(w.fields.action, String(w.fields.number)).toBeTruthy();
      expect(w.fields.category_id).toBeTruthy();
    }
    for (const w of wos.filter((x) => x.fields.status === "on_hold")) {
      expect(w.fields.hold_reason).toBeTruthy();
    }
    const overdue = wos.filter(
      (w) =>
        ["open", "in_progress", "on_hold"].includes(String(w.fields.status)) &&
        typeof w.fields.due_at === "number" &&
        w.fields.due_at < NOW,
    );
    expect(overdue.length).toBeGreaterThanOrEqual(3);
    expect(overdue.length).toBeLessThanOrEqual(6);
    // Every status change is in the history, by a person, in the past.
    const transitions = rows(server, "wo_status_transition");
    const people = new Set(live(server, "person").map((p) => p.entity_id));
    for (const t of transitions) {
      expect(people.has(String(t.by))).toBe(true);
      expect(Number(t.at)).toBeLessThanOrEqual(NOW);
    }
    const moved = wos.filter((w) => w.fields.status !== "open").length;
    expect(transitions.length).toBeGreaterThanOrEqual(moved);
    expect(rows(server, "comment").length).toBeGreaterThan(20);
  });

  it("has the starter failure codes and codes on most finished work orders, from FC's own stream; the history left no seen times (contracts §55)", () => {
    const codes = live(server, "failure_code");
    expect(codes).toHaveLength(STARTER_FAILURE_CODES.length);
    for (const c of STARTER_FAILURE_CODES) {
      const row = codes.find((x) => x.entity_id === starterCodeId(c.kind, c.code));
      expect(row?.fields, c.code).toMatchObject({ kind: c.kind, code: c.code, name: c.name });
    }
    const kindOf = new Map(codes.map((c) => [c.entity_id, c.fields.kind]));
    const finished = live(server, "work_order").filter(
      (w) => w.fields.source_request_id && ["done", "closed"].includes(String(w.fields.status)),
    );
    const coded = finished.filter((w) => w.fields.problem_code_id);
    expect(coded.length).toBeGreaterThan(finished.length / 2);
    expect(coded.length).toBeLessThan(finished.length + 1);
    for (const w of coded) {
      expect(kindOf.get(String(w.fields.problem_code_id))).toBe("problem");
      expect(kindOf.get(String(w.fields.cause_code_id))).toBe("cause");
      expect(kindOf.get(String(w.fields.action_code_id))).toBe("action");
    }
    // The same codes for the same seed and work order, whatever else the plan draws.
    for (const w of finished) {
      const planned = doneCodes(DEMO_SEED, w.entity_id, "mechanical");
      expect(doneCodes(DEMO_SEED, w.entity_id, "mechanical")).toEqual(planned);
    }
    const seen = server.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM downtime_seen");
    expect(seen?.n).toBe(0);
  });

  it("links downtime to requests and work orders; one or two stops are still going on", () => {
    const events = live(server, "downtime_event");
    const ongoing = events.filter((e) => e.fields.ended_at == null);
    expect(ongoing.length).toBeGreaterThanOrEqual(1);
    expect(ongoing.length).toBeLessThanOrEqual(2);
    const breakdowns = events.filter((e) => e.fields.reason === "breakdown");
    expect(breakdowns.every((e) => typeof e.fields.request_id === "string")).toBe(true);
    for (const e of events.filter((x) => x.fields.ended_at != null)) {
      expect(Number(e.fields.ended_at)).toBeGreaterThanOrEqual(Number(e.fields.started_at));
      if (e.fields.reason === "breakdown") expect(e.fields.work_order_id).toBeTruthy();
    }
    expect(new Set(events.map((e) => e.fields.reason)).size).toBeGreaterThan(2);
  });

  it("pins the manual to the machine and the procedure to the rotor drive, files readable by an operator", async () => {
    const links = live(server, "document_link");
    expect(links.map((l) => [l.fields.entity_id, l.fields.pinned]).sort()).toEqual(
      [
        [result.plan.ids.machine, true],
        [result.plan.ids.rotor, true],
      ].sort(),
    );
    const linkOf = (doc: string) => links.find((l) => l.fields.document_id === doc)?.fields;
    expect(linkOf(result.plan.ids.manual)?.entity_id).toBe(result.plan.ids.machine);
    expect(linkOf(result.plan.ids.procedure)?.entity_id).toBe(result.plan.ids.rotor);
    const revisions = rows(server, "document_revision");
    expect(revisions).toHaveLength(2);
    for (const doc of live(server, "document")) {
      expect(revisions.some((r) => r.id === doc.fields.current_revision_id)).toBe(true);
    }
    const operator = result.invites.find((i) => i.role === "operator");
    if (!operator) throw new Error("no operator invite");
    const client = await pairClient(server, operator.code, "phone", "operator phone");
    for (const rev of revisions) {
      const res = await client.fetch(`/blobs/${String(rev.blob_sha)}`);
      expect(res.status).toBe(200);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      expect(bytes.byteLength).toBe(rev.size);
    }
  });

  it("gives every demo person a one-time invite, the administrator first", async () => {
    expect(result.invites.map((i) => i.name)).toEqual(DEMO_PEOPLE.map((p) => p.name));
    expect(result.invites.map((i) => i.role)).toEqual(DEMO_PEOPLE.map((p) => p.role));
    const admin = result.invites[0];
    if (!admin) throw new Error("no invite");
    const client = await pairClient(server, admin.code, "browser", "admin browser");
    expect(client.role).toBe("admin");
    const res = await client.fetch("/api/admin/work-orders");
    const body = (await res.json()) as { work_orders: unknown[] };
    expect(body.work_orders).toHaveLength(result.counts.work_orders);
  });

  it("is idempotent: a second run writes nothing", async () => {
    const seq = server.runtime.authority.seq_high;
    await expect(seedDemoPlant(server.runtime, { now: NOW })).resolves.toEqual({
      status: "already_seeded",
    });
    expect(server.runtime.authority.seq_high).toBe(seq);
  });

  it("has the typed sealer check: eight items, 90 days of work orders with photos, one reading out of limits with its corrective (contracts §38)", async () => {
    const schedule = server.runtime.authority.store.get(
      "pm_schedule",
      result.plan.ids.sealer_check,
    );
    if (!schedule) throw new Error("the sealer check is missing");
    expect(schedule.fields).toMatchObject({
      title: DEMO_SEALER_CHECK.title,
      mode: "floating",
      interval_unit: "week",
      asset_id: live(server, "asset").find((a) => a.fields.name === "Sealer 1 head")?.entity_id,
    });
    const items = (schedule.fields.checklist as { items: Record<string, unknown>[] }).items;
    expect(items).toHaveLength(8);
    expect(items.filter((i) => i.kind === "number")).toHaveLength(2);
    expect(
      items
        .filter((i) => i.kind === "number")
        .every((i) => i.min !== undefined && i.max !== undefined),
    ).toBe(true);
    expect(items.filter((i) => i.kind === "photo" && i.required === true)).toHaveLength(1);
    expect(items.filter((i) => i.kind === "pass_fail")).toHaveLength(5);
    const generated = live(server, "work_order").filter(
      (w) => w.fields.source_pm_id === result.plan.ids.sealer_check,
    );
    expect(generated.length).toBeGreaterThanOrEqual(11);
    expect(generated.length).toBeLessThanOrEqual(17);
    // every finished one has its required photo: an attachment and the answer naming its hash
    const answers = rows(server, "checklist_result");
    const attachments = rows(server, "attachment_link");
    for (const wo of generated.filter((w) => w.fields.status !== "open")) {
      const photo = answers.find((a) => a.work_order_id === wo.entity_id && a.item_id === "plate");
      expect(photo?.blob_sha, String(wo.fields.number)).toMatch(/^[0-9a-f]{64}$/);
      expect(
        attachments.some((a) => a.entity_id === wo.entity_id && a.blob_sha === photo?.blob_sha),
      ).toBe(true);
      expect(server.runtime.blobs.has(String(photo?.blob_sha))).toBe(true);
    }
    // the out-of-limits reading and what the rule would have written
    const out = answers.find((a) => a.value === DEMO_SEALER_CHECK.out_of_limits.value);
    expect(out).toBeDefined();
    const corrective = server.runtime.authority.store.get(
      "work_order",
      result.plan.ids.sealer_corrective,
    );
    expect(corrective?.fields).toMatchObject({
      type: "corrective",
      priority: "high",
      source_work_order_id: out?.work_order_id,
      title: "Heater 1 temperature: 187 °C (limits 150–180 °C)",
      status: "closed",
      cause: DEMO_SEALER_CHECK.corrective.cause,
    });
    const pmNumber = String(
      server.runtime.authority.store.get("work_order", String(out?.work_order_id))?.fields.number,
    );
    expect(corrective?.fields.description).toBe(
      `Out of limits on ${pmNumber} (Sealer heaters check): Heater 1 temperature read 187 °C, limits 150–180 °C.`,
    );
    const comment = rows(server, "comment").find(
      (c) => c.entity_id === out?.work_order_id && String(c.body).startsWith("Out of limits"),
    );
    expect(comment?.body).toBe(
      `Out of limits → ${corrective?.fields.number} (Heater 1 temperature: 187 °C, limits 150–180 °C)`,
    );
    expect(comment?.by).toBe(SYSTEM_ACTOR_ID);
    const notice = live(server, "notification").find(
      (n) => n.fields.kind === "checklist_out_of_limits",
    );
    expect(notice?.fields).toMatchObject({
      entity_id: result.plan.ids.sealer_corrective,
      params: { number: corrective?.fields.number, pm_number: pmNumber, value: 187 },
    });
    // the live rule has nothing left to do
    const seq = server.runtime.authority.seq_high;
    await server.runtime.outOfLimits.runNow();
    await server.runtime.notifier.idle();
    expect(server.runtime.authority.seq_high).toBe(seq);
  });

  it("tells the manager and the administrator about the low and the negative parts (contracts §36), and the live rule has nothing to add", async () => {
    const alerts = result.plan.parts.stock_alerts;
    expect(alerts.map((a) => [a.part_key, a.kind, a.person_key]).sort()).toEqual(
      [
        ["heater_cartridge", "stock_negative", "manager"],
        ["heater_cartridge", "stock_negative", "admin"],
        ["tc_j", "stock_low", "manager"],
        ["tc_j", "stock_low", "admin"],
        ["belt_exit", "stock_low", "manager"],
        ["belt_exit", "stock_low", "admin"],
      ].sort(),
    );
    const notices = live(server, "notification").filter(
      (n) => n.fields.kind === "stock_negative" || n.fields.kind === "stock_low",
    );
    expect(notices.map((n) => n.entity_id).sort()).toEqual(alerts.map((a) => a.id).sort());
    const parts = new Map(live(server, "part").map((p) => [p.entity_id, p.fields]));
    const people = new Map(result.plan.people.map((p) => [p.key, p.person_id]));
    const moves = rows(server, "inventory_movement");
    const opOf = new Map(
      states(server, "inventory_movement").flatMap((s) =>
        s.cls === "row" ? [[s.op_id, s.fields] as const] : [],
      ),
    );
    for (const n of notices) {
      const alert = alerts.find((a) => a.id === n.entity_id);
      const part = parts.get(String(n.fields.entity_id));
      const params = n.fields.params as Record<string, unknown>;
      expect(n.fields.entity).toBe("part");
      expect(n.fields.read_at).toBeNull();
      expect(n.fields.person_id).toBe(people.get(alert?.person_key ?? ""));
      expect(params.number).toBe(part?.code);
      expect(params.title).toBe(part?.name);
      // the movement that crossed the line: a consumption on a finished work order, by a technician
      const move = opOf.get(String(params.movement_op_id));
      expect(move?.reason).toBe("consumption");
      expect(move?.by).not.toBe(n.fields.person_id);
      expect(params.wo_number).toMatch(/^WO-\d+$/);
      if (n.fields.kind === "stock_negative") {
        expect(params.stock).toBe("-1");
        expect(params.minimum).toBeNull();
      } else {
        expect(Number(params.stock)).toBeLessThan(Number(params.minimum));
      }
    }
    expect(moves.filter((m) => m.reason === "consumption").length).toBeGreaterThan(40);
    // the live rule finds every notice in place
    const seq = server.runtime.authority.seq_high;
    expect(await server.runtime.stockAlerts.runNow()).toBe(0);
    await server.runtime.notifier.idle();
    expect(server.runtime.authority.seq_high).toBe(seq);
  });

  it("has two counters on the filler with 90 days of readings that never go down (contracts §38)", () => {
    const filler = live(server, "asset").find((a) => a.fields.name === "Filling station");
    const meters = live(server, "meter");
    expect(meters.map((m) => m.entity_id).sort()).toEqual(
      [...result.plan.ids.filler_meters].sort(),
    );
    expect(
      meters.map((m) => [m.fields.name, m.fields.unit, m.fields.kind, m.fields.asset_id]),
    ).toEqual(DEMO_METERS.map((m) => [m.name, m.unit, m.kind, filler?.entity_id]));
    const readings = rows(server, "meter_reading");
    expect(result.counts.meter_readings).toBe(readings.length);
    expect(readings.length).toBeGreaterThanOrEqual(120);
    for (const meter of meters) {
      const mine = readings
        .filter((r) => r.meter_id === meter.entity_id)
        .sort((a, b) => Number(a.read_at) - Number(b.read_at));
      expect(mine.length).toBeGreaterThanOrEqual(60);
      for (let i = 1; i < mine.length; i += 1) {
        expect(Number(mine[i]?.value)).toBeGreaterThan(Number(mine[i - 1]?.value));
      }
      expect(Number(mine.at(-1)?.read_at)).toBeGreaterThan(NOW - DAY);
      expect(Number(mine[0]?.read_at)).toBeLessThan(NOW - 85 * DAY);
    }
  });

  it("has hourly rates on the technicians, labour on the finished work orders, helpers on the long jobs and a few other costs (contracts §40)", () => {
    const people = new Map(live(server, "person").map((p) => [p.entity_id, p]));
    const byName = (name: string) => [...people.values()].find((p) => p.fields.name === name);
    for (const spec of DEMO_PEOPLE) {
      const person = byName(spec.name);
      expect(person, spec.name).toBeDefined();
      expect(person?.fields.hourly_rate ?? null, spec.name).toBe(
        DEMO_HOURLY_RATES[spec.key] ?? null,
      );
    }
    const wos = new Map(live(server, "work_order").map((w) => [w.entity_id, w]));
    const finished = (id: unknown) => {
      const status = wos.get(String(id))?.fields.status;
      return status === "done" || status === "closed";
    };
    // labour: one entry per finished work order for its assignee, whole minutes of at least a
    // quarter of an hour, the rate copied from the person, the day of the work
    const labor = rows(server, "labor_entry");
    expect(result.counts.labor_entries).toBe(labor.length);
    expect(result.plan.labor.labor_entries).toBe(labor.length);
    expect(labor.length).toBeGreaterThanOrEqual(80);
    // every finished work order of the history and the PM replay; the typed sealer check
    // (contracts §38, its own file) is finished outside `work()` and carries none
    const finishedWos = [...wos.values()].filter((w) => finished(w.entity_id));
    const withLabor = new Set(labor.map((l) => l.work_order_id)).size;
    expect(withLabor).toBeGreaterThanOrEqual(Math.floor(finishedWos.length * 0.8));
    expect(withLabor).toBeLessThanOrEqual(finishedWos.length);
    for (const l of labor) {
      expect(finished(l.work_order_id), String(l.work_order_id)).toBe(true);
      const person = people.get(String(l.person_id));
      expect(person).toBeDefined();
      expect(l.rate_at ?? null).toBe(person?.fields.hourly_rate ?? null);
      expect(Number(l.minutes) % 5).toBe(0);
      expect(Number(l.minutes)).toBeGreaterThanOrEqual(15);
      expect(Number(l.minutes)).toBeLessThanOrEqual(1_440);
      expect(Number(l.worked_on)).toBeLessThanOrEqual(Number(l.at));
      expect(Number(l.at)).toBeLessThanOrEqual(NOW);
      expect(l.by).toBe(l.person_id);
    }
    // helpers: on the longer jobs, never the assignee, always with an entry of their own
    const helped = [...wos.values()].filter((w) => Array.isArray(w.fields.helper_ids));
    expect(helped.length).toBe(result.plan.labor.helpers);
    expect(helped.length).toBeGreaterThanOrEqual(5);
    for (const w of helped) {
      const helpers = w.fields.helper_ids as string[];
      expect(helpers).toHaveLength(1);
      expect(helpers).not.toContain(w.fields.assignee_id);
      expect(people.get(helpers[0] ?? "")?.fields.hourly_rate).toBeDefined();
      const mine = labor.filter((l) => l.work_order_id === w.entity_id);
      expect(mine.map((l) => l.person_id).sort()).toEqual(
        [w.fields.assignee_id, helpers[0]].sort(),
      );
      const own = mine.find((l) => l.person_id === w.fields.assignee_id);
      expect(Number(own?.minutes) * 60_000).toBeGreaterThanOrEqual(HELPER_FROM_MS - 3 * 60_000);
    }
    // other costs: the contractor's jobs and the vendor's bearing rebuild
    const costs = rows(server, "additional_cost");
    expect(result.counts.additional_costs).toBe(costs.length);
    expect(costs.length).toBeGreaterThanOrEqual(3);
    for (const c of costs) {
      expect(finished(c.work_order_id)).toBe(true);
      expect(Number(c.amount)).toBeGreaterThan(0);
    }
    const contractor = costs.filter((c) => c.label === DEMO_CONTRACTOR_COST.label);
    expect(contractor.length).toBeGreaterThanOrEqual(2);
    for (const c of contractor) {
      const wo = wos.get(String(c.work_order_id));
      expect(String(wo?.fields.action)).toMatch(/^Contractor/);
      expect(Number(c.amount) % 10).toBe(0);
    }
    const rebuild = costs.filter((c) => c.label === DEMO_REPLACEMENT_COST.label);
    expect(rebuild).toHaveLength(1);
    expect(wos.get(String(rebuild[0]?.work_order_id))?.fields.title).toBe(
      "Replace index servo motor",
    );
  });

  it("has the custom fields: voltage and commissioning on the machines, permits and cause codes on the finished jobs, the permit required from now on (contracts §41)", () => {
    const store = server.runtime.authority.store;
    const defs = live(server, "custom_field_def");
    expect(defs.map((d) => [d.fields.entity, d.fields.key]).sort()).toEqual([
      ["asset", "commissioned"],
      ["asset", "voltage"],
      ["work_order", "downtime_cause_code"],
      ["work_order", "safety_permit"],
    ]);
    expect(result.counts.custom_fields).toBe(4);
    const byKey = new Map(defs.map((d) => [String(d.fields.key), d.entity_id]));
    const permit = byKey.get("safety_permit");
    expect(permit).toBe(result.plan.ids.safety_permit);
    expect(defs.find((d) => d.entity_id === permit)?.fields.required_on_close).toBe(true);
    const [org] = live(server, "org");
    expect(org?.fields.settings).toMatchObject({ required_close_fields: [`cf:${permit}`] });

    const values = live(server, "custom_field_value");
    expect(result.counts.custom_values).toBe(values.length);
    const machines = live(server, "asset").filter((a) => a.fields.kind === "machine");
    const commissioned = values.filter((v) => v.fields.def_id === byKey.get("commissioned"));
    expect(commissioned).toHaveLength(machines.length);
    for (const v of commissioned) {
      expect(v.fields.entity).toBe("asset");
      expect(Number(v.fields.value)).toBeLessThan(NOW - 2 * 365 * DAY);
      expect(store.get("asset", String(v.fields.entity_id))?.fields.kind).toBe("machine");
    }
    const voltages = values.filter((v) => v.fields.def_id === byKey.get("voltage"));
    expect(voltages.length).toBeGreaterThan(machines.length / 2);
    expect(new Set(voltages.map((v) => v.fields.value))).toContain("480 V");
    // one value per (record, definition); every permit sits on a finished corrective job
    const keys = values.map((v) => `${v.fields.entity_id}/${v.fields.def_id}`);
    expect(new Set(keys).size).toBe(keys.length);
    const permits = values.filter((v) => v.fields.def_id === permit);
    expect(permits.length).toBeGreaterThan(40);
    expect(permits.some((v) => v.fields.value === false)).toBe(true);
    expect(permits.filter((v) => v.fields.value === true).length).toBeGreaterThan(
      permits.length / 2,
    );
    for (const v of permits) {
      const wo = store.get("work_order", String(v.fields.entity_id));
      expect(["done", "closed"]).toContain(wo?.fields.status);
      expect(Number(v.fields.created_at)).toBeLessThanOrEqual(Number(wo?.fields.closed_at));
    }
    const causes = values.filter((v) => v.fields.def_id === byKey.get("downtime_cause_code"));
    expect(causes.length).toBeGreaterThan(10);
    const stopped = new Set(
      live(server, "downtime_event").map((d) => String(d.fields.work_order_id)),
    );
    for (const v of causes) expect(stopped.has(String(v.fields.entity_id))).toBe(true);
  });

  it("leaves the PM generator nothing to catch up, and it carries on from the bookkeeping", async () => {
    for (const wo of live(server, "work_order").filter((w) => w.fields.source_pm_id)) {
      expect(wo.entity_id).toBe(
        pmWorkOrderId(String(wo.fields.source_pm_id), Number(wo.fields.due_at)),
      );
    }
    expect(await server.runtime.pm.runNow()).toEqual({ generated: 0, steps: 0, refused: [] });
    server.clock.advance(10 * DAY);
    const later = await server.runtime.pm.runNow();
    expect(later.refused).toEqual([]);
    expect(later.generated).toBeGreaterThanOrEqual(4);
  });

  it("keeps a procedure library: the org-wide lockout and the guard test, which the monthly safety schedule copies from its next work order on (contracts §53)", () => {
    const { procedure_loto: loto, procedure_guards: guards } = result.plan.ids;
    // contracts §62: the round's own procedure is the third (its test is below)
    const procedures = live(server, "procedure").filter(
      (p) => p.entity_id !== result.plan.ids.round_procedure,
    );
    expect(procedures.map((p) => p.entity_id).sort()).toEqual([loto, guards].sort());
    const byId = new Map(procedures.map((p) => [p.entity_id, p.fields]));
    expect(byId.get(loto)?.site_id ?? null).toBeNull();
    expect(byId.get(guards)?.site_id).toBe(live(server, "site")[0]?.entity_id);
    for (const spec of DEMO_PROCEDURES) {
      const fields = byId.get(spec.key === "loto" ? loto : guards);
      expect(ChecklistSchema.safeParse(fields?.checklist).success, spec.key).toBe(true);
    }
    const safety = live(server, "pm_schedule").find((p) => p.fields.procedure_id === guards);
    expect(safety?.fields.title).toBe(DEMO_PM.find((pm) => pm.key === "pm_safety")?.title);
    // the history kept the schedule's own checklist; the generation after the seeding (the
    // previous test moved the clock ten days on) copied the procedure
    const made = live(server, "work_order").filter(
      (w) => w.fields.source_pm_id === safety?.entity_id,
    );
    const copies = made.filter((w) => w.fields.procedure_id === guards);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.fields.checklist_snapshot).toMatchObject({
      version: 1,
      procedure_id: guards,
      procedure_title: "Emergency stop and door guard test",
    });
    expect(made.filter((w) => w.fields.procedure_id == null).length).toBeGreaterThanOrEqual(2);
  });

  // Last in this block: it adds a reading and a work order to the shared plant.
  it("has the meter schedule on the filler's run hours: due above the total with its lead ahead, a forecast, no work order until a reading reaches it (contracts §54)", async () => {
    const store = server.runtime.authority.store;
    const [schedule, ...others] = live(server, "pm_schedule").filter(
      (s) => s.fields.mode === "meter",
    );
    expect(others).toEqual([]);
    const hours = result.plan.ids.filler_meters[1] ?? "";
    expect(schedule?.fields).toMatchObject({
      title: DEMO_METER_PM.title,
      meter_id: hours,
      meter_interval: 500,
      meter_lead: 40,
      active: true,
    });
    const points = rows(server, "meter_reading")
      .filter((r) => r.meter_id === hours)
      .map((r) => ({ id: String(r.id), value: Number(r.value), read_at: Number(r.read_at) }));
    const total = counterTotal(points) ?? 0;
    const due = Number(schedule?.fields.meter_due);
    expect(due % 500).toBe(0);
    expect(due - 40).toBeGreaterThan(total);
    expect(due - 540).toBeLessThanOrEqual(total);
    // 14–20 h a day: the forecast is days to a month away
    const forecast = meterForecast(points, due) ?? 0;
    expect(forecast).toBeGreaterThan(NOW);
    expect(forecast).toBeLessThan(NOW + 40 * DAY);
    expect(
      live(server, "work_order").filter((w) => w.fields.source_pm_id === schedule?.entity_id),
    ).toEqual([]);
    expect(store.get("meter", hours)?.fields.kind).toBe("counter");

    // Luis reads the meter at due − lead: the work order appears
    const at = server.clock.now();
    await server.runtime.instanceOps([
      {
        op_id: ulid(at),
        entity: "meter_reading",
        entity_id: ulid(at),
        kind: "append",
        payload: {
          site_id: schedule?.fields.site_id,
          meter_id: hours,
          value: due - 40,
          read_at: at,
          by: schedule?.fields.assignee_id,
          at,
        },
      },
    ]);
    await server.runtime.pm.settled();
    const [wo] = live(server, "work_order").filter(
      (w) => w.fields.source_pm_id === schedule?.entity_id,
    );
    expect(String(wo?.fields.description)).toMatch(
      new RegExp(`^Due at ${due} h \\(reading ${due - 40} on `),
    );
    expect(wo?.fields).toMatchObject({
      type: "preventive",
      assignee_id: schedule?.fields.assignee_id,
    });
  });
});

describe("the demo seeder", () => {
  it("writes the same ops for the same seed on another server", async () => {
    const a = await seededServer();
    const b = await seededServer();
    try {
      const opsA = seededOps(a.server, a.result);
      expect(seededOps(b.server, b.result)).toEqual(opsA);
      // Even the invites' persons are the same records.
      expect(b.result.invites.map((i) => i.person_id).slice(1)).toEqual(
        a.result.invites.map((i) => i.person_id).slice(1),
      );
    } finally {
      a.server.destroy();
      b.server.destroy();
    }
  }, 30_000);

  // Other hours, another season (the history crosses both DST changes) and other seeds: the
  // authority still accepts every op and the PM generator still has nothing to catch up.
  for (const [label, now, seed] of [
    ["01:30 with seed 1", Date.UTC(2026, 8, 27, 8, 30, 0), 1],
    ["23:50 with seed 2", Date.UTC(2026, 8, 28, 6, 50, 0), 2],
    ["in March with seed 3", Date.UTC(2027, 2, 15, 19, 0, 0), 3],
  ] as const) {
    it(`seeds at ${label}`, async () => {
      const server = await createTestServer({ clock: new testkit.ManualClock(now) });
      try {
        const result = await seedDemoPlant(server.runtime, { now, seed });
        if (result.status !== "seeded") throw new Error("not seeded");
        expect(result.counts).toMatchObject({
          assets: 149 + DEMO_POSITIONS.length,
          people: 9,
          requests: 40,
          components: DEMO_COMPONENTS.length,
          meters: DEMO_METERS.length,
        });
        expect(result.counts.work_orders).toBeGreaterThanOrEqual(120);
        expect(result.counts.work_orders).toBeLessThanOrEqual(150);
        expect(result.counts.downtime_events).toBeGreaterThanOrEqual(18);
        expect(result.counts.downtime_events).toBeLessThanOrEqual(32);
        const refused = server.runtime.authority.log.filter(
          (e) => e.op.result.status !== "accepted",
        );
        expect(refused).toEqual([]);
        expect(await server.runtime.pm.runNow()).toEqual({ generated: 0, steps: 0, refused: [] });
        // Contracts §38: the out-of-limits rule finds its corrective in place and writes nothing.
        const seq = server.runtime.authority.seq_high;
        await server.runtime.outOfLimits.runNow();
        await server.runtime.notifier.idle();
        expect(server.runtime.authority.seq_high).toBe(seq);
      } finally {
        server.destroy();
      }
    }, 30_000);
  }

  it("refuses a plant with records of its own and writes nothing", async () => {
    const server = await createTestServer({ clock: new testkit.ManualClock(NOW) });
    try {
      const siteId = server.runtime.defaultSiteId() as string;
      const res = await server.runtime.instanceOps([
        {
          entity: "location",
          entity_id: "01K5Z3Q0000000000000000000",
          kind: "create",
          payload: { site_id: siteId, name: "Hall 1", created_at: NOW, updated_at: NOW },
        },
      ]);
      expect(res.rejected).toEqual([]);
      const seq = server.runtime.authority.seq_high;
      const refusal = await seedDemoPlant(server.runtime, { now: NOW }).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(DemoError);
      expect((refusal as DemoError).code).toBe("demo_not_empty");
      expect(server.runtime.authority.seq_high).toBe(seq);
      expect(server.runtime.blobs.has("0".repeat(64))).toBe(false);
    } finally {
      server.destroy();
    }
  });
});
