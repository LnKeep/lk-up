// Contracts §18: the macOS setup assistant's admin write endpoints — the plant, a person's name
// and email, the first work order — through instance-signed ops, audited, admin only.

import { type Role, ulid } from "@lkup/schema";
import { ClientNode, generateKeyPair } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AdminWorkOrder, PlantResponse } from "./admin-setup.ts";
import type { AuditEvent } from "./audit.ts";
import { serverPolicies } from "./policies.ts";
import type { AdminPerson } from "./runtime.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const UNKNOWN = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/**
 * `pairClient` on the server's manual clock: a phone that edits a record the server stamped
 * "later" than real time would otherwise lose `strictFields` (`stale_write: status`).
 */
async function pairPhoneOnServerClock(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone" },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

function send(client: TestClient, path: string, method: string, body: unknown): Promise<Response> {
  return client.fetch(path, {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function plant(admin: TestClient): Promise<PlantResponse> {
  const res = await admin.fetch("/api/admin/plant");
  expect(res.status).toBe(200);
  return (await res.json()) as PlantResponse;
}

async function person(admin: TestClient, id: string): Promise<AdminPerson | undefined> {
  const res = await admin.fetch("/api/admin/people");
  expect(res.status).toBe(200);
  return ((await res.json()) as { people: AdminPerson[] }).people.find((p) => p.person_id === id);
}

async function audited(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  expect(res.status).toBe(200);
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

async function createWorkOrder(
  admin: TestClient,
  body: Record<string, unknown>,
): Promise<{ work_order_id: string; number: string }> {
  const res = await send(admin, "/api/admin/work-orders", "POST", body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as { work_order_id: string; number: string };
}

async function listWorkOrders(admin: TestClient, query = ""): Promise<AdminWorkOrder[]> {
  const res = await admin.fetch(`/api/admin/work-orders${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { work_orders: AdminWorkOrder[] }).work_orders;
}

describe("GET /api/admin/plant", () => {
  it("reports the seeded org and site", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect(await plant(admin)).toEqual({
      org: {
        id: expect.stringMatching(ULID),
        name: "LineKeeper Up",
        currency: "USD",
        setup_completed_at: null,
      },
      sites: [
        {
          id: mainSiteId(s),
          name: "Main site",
          code: null,
          timezone: "America/Los_Angeles",
          locale: "en-US",
          currency: "USD",
        },
      ],
    });
  });
});

describe("PATCH /api/admin/plant", () => {
  it("changes only the given fields, applies twice in a row, audits, and reaches the phones", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    await phone.sync();
    s.clock.advance(1000);
    const t1 = s.clock.now();

    const first = await send(admin, "/api/admin/plant", "PATCH", {
      org_name: "  Acme Foods  ",
      site_name: "Plant 1",
      timezone: "Europe/Madrid",
      setup_completed_at: t1,
    });
    expect(first.status).toBe(200);
    const after = (await first.json()) as PlantResponse;
    expect(after.org).toMatchObject({
      name: "Acme Foods",
      currency: "USD",
      setup_completed_at: t1,
    });
    expect(after.sites).toEqual([
      {
        id: mainSiteId(s),
        name: "Plant 1",
        code: null,
        timezone: "Europe/Madrid",
        locale: "en-US",
        currency: "USD",
      },
    ]);

    // A second patch in the same millisecond still applies: no `_base`, the later stamp wins.
    const second = await send(admin, "/api/admin/plant", "PATCH", {
      org_name: "Acme Foods Inc",
      setup_completed_at: null,
    });
    expect(second.status).toBe(200);
    const now = await plant(admin);
    expect(now).toEqual(await second.json());
    expect(now.org).toMatchObject({ name: "Acme Foods Inc", setup_completed_at: null });
    expect(now.sites[0]).toMatchObject({ name: "Plant 1", timezone: "Europe/Madrid" });
    const org = s.runtime.authority.store.get("org", now.org.id);
    expect(org?.cls === "editable" ? org.fields.updated_at : null).toBe(t1);

    // An empty patch and a patch with the live values write and audit nothing.
    s.clock.advance(1000);
    const noop = await send(admin, "/api/admin/plant", "PATCH", {});
    expect(noop.status).toBe(200);
    expect(await noop.json()).toEqual(now);
    const same = await send(admin, "/api/admin/plant", "PATCH", {
      org_name: "Acme Foods Inc",
      timezone: "Europe/Madrid",
      site_id: mainSiteId(s),
    });
    expect(same.status).toBe(200);
    expect(await plant(admin)).toEqual(now);

    const events = await audited(admin, "plant_updated");
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.who === admin.person_id && e.node === admin.node.node_id)).toBe(
      true,
    );
    expect(events.map((e) => e.detail)).toEqual([
      {
        org_id: now.org.id,
        site_id: mainSiteId(s),
        org_name: "Acme Foods Inc",
        setup_completed_at: null,
        fields: ["org_name", "setup_completed_at"],
      },
      {
        org_id: now.org.id,
        site_id: mainSiteId(s),
        org_name: "Acme Foods",
        setup_completed_at: t1,
        site_name: "Plant 1",
        timezone: "Europe/Madrid",
        fields: ["org_name", "setup_completed_at", "site_name", "timezone"],
      },
    ]);

    // The technician's phone pulls the same ops.
    await phone.sync();
    expect(phone.node.get("org", now.org.id)?.fields).toMatchObject({
      name: "Acme Foods Inc",
      setup_completed_at: null,
    });
    expect(phone.node.get("site", mainSiteId(s))?.fields).toMatchObject({
      name: "Plant 1",
      timezone: "Europe/Madrid",
    });
  });

  it("answers 400 for a malformed body and 404 for an unknown site, changing nothing", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const before = await plant(admin);
    for (const body of [
      "not json",
      [],
      { org_name: "" },
      { org_name: "   " },
      { org_name: "x".repeat(201) },
      { org_name: 5 },
      { site_name: "" },
      { site_name: null },
      { timezone: "" },
      { timezone: "Mars/Olympus_Mons" },
      { timezone: "x".repeat(65) },
      { setup_completed_at: "yesterday" },
      { setup_completed_at: -1 },
      { setup_completed_at: 1.5 },
      { site_id: 7 },
    ]) {
      const res = await send(admin, "/api/admin/plant", "PATCH", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const missing = await send(admin, "/api/admin/plant", "PATCH", {
      site_id: UNKNOWN,
      site_name: "Nowhere",
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "site_not_found" });
    expect(await plant(admin)).toEqual(before);
    expect(await audited(admin, "plant_updated")).toEqual([]);
  });
});

describe("POST /api/admin/people with email", () => {
  it("stores the login, refuses a malformed one, and leaves the authority the last word", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const created = await send(admin, "/api/admin/people", "POST", {
      name: "Tom",
      role: "technician",
      email: "  Tom@plant.example ",
    });
    expect(created.status).toBe(201);
    const { person_id } = (await created.json()) as { person_id: string };
    expect(await person(admin, person_id)).toMatchObject({
      name: "Tom",
      email: "Tom@plant.example",
      role: "technician",
    });

    for (const email of [
      "",
      " ",
      "tom",
      "tom@",
      "@plant.example",
      "tom@@plant.example",
      "tom @plant.example",
      `${"t".repeat(200)}@x.io`,
      5,
    ]) {
      const res = await send(admin, "/api/admin/people", "POST", {
        name: "Ann",
        role: "manager",
        email,
      });
      expect(res.status, JSON.stringify(email)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }

    // `null` is "no email".
    const none = await send(admin, "/api/admin/people", "POST", {
      name: "Ann",
      role: "manager",
      email: null,
    });
    expect(none.status).toBe(201);
    const ann = (await none.json()) as { person_id: string };
    expect((await person(admin, ann.person_id))?.email).toBeNull();

    // The person schema (`z.email()`) wants a dotted domain: the authority's refusal is a 409.
    const refused = await send(admin, "/api/admin/people", "POST", {
      name: "Bob",
      role: "operator",
      email: "bob@plant",
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "rejected", reason: expect.any(String) });
    const people = await admin.fetch("/api/admin/people");
    expect(((await people.json()) as { people: AdminPerson[] }).people.map((p) => p.name)).toEqual([
      "Admin",
      "Tom",
      "Ann",
    ]);
  });
});

describe("PATCH /api/admin/people/:id", () => {
  it("renames, sets and clears the email, audits the changed fields, 404 for unknown people", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const phone = await pairClient(s, tom.code);
    await phone.sync();
    s.clock.advance(1000);

    const res = await send(admin, `/api/admin/people/${tom.person_id}`, "PATCH", {
      name: " Tom Ford ",
      email: "tom@plant.example",
    });
    expect(res.status).toBe(204);
    expect(await person(admin, tom.person_id)).toMatchObject({
      name: "Tom Ford",
      email: "tom@plant.example",
    });

    s.clock.advance(1000);
    const cleared = await send(admin, `/api/admin/people/${tom.person_id}`, "PATCH", {
      email: null,
    });
    expect(cleared.status).toBe(204);
    expect((await person(admin, tom.person_id))?.email).toBeNull();

    // Nothing to change: no op, no audit event.
    s.clock.advance(1000);
    for (const body of [{}, { name: "Tom Ford" }, { email: null }]) {
      const same = await send(admin, `/api/admin/people/${tom.person_id}`, "PATCH", body);
      expect(same.status, JSON.stringify(body)).toBe(204);
    }
    const events = await audited(admin, "person_updated");
    expect(events.map((e) => e.detail)).toEqual([
      { target: tom.person_id, fields: ["email"] },
      { target: tom.person_id, fields: ["name", "email"] },
    ]);
    expect(events[0]?.who).toBe(admin.person_id);

    for (const body of [
      "nope",
      { name: "" },
      { name: "x".repeat(201) },
      { name: 4 },
      { email: "tom" },
      { email: "a b@c.d" },
      { email: 3 },
    ]) {
      const bad = await send(admin, `/api/admin/people/${tom.person_id}`, "PATCH", body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
      expect(await bad.json()).toEqual({ error: "invalid" });
    }
    for (const id of [UNKNOWN, "not-a-ulid"]) {
      const missing = await send(admin, `/api/admin/people/${id}`, "PATCH", { name: "X" });
      expect(missing.status, id).toBe(404);
      expect(await missing.json()).toEqual({ error: "person_not_found" });
    }

    await phone.sync();
    expect(phone.node.get("person", tom.person_id)?.fields).toMatchObject({
      name: "Tom Ford",
      email: null,
    });
  });
});

describe("POST /api/admin/work-orders", () => {
  it("creates an open corrective work order numbered by the authority that the technician's phone receives", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const phone = await pairClient(s, tom.code);
    s.clock.advance(1000);
    const t1 = s.clock.now();

    const first = await createWorkOrder(admin, {
      title: "  Pump leaking  ",
      description: "Seal on P-101",
      assignee_id: tom.person_id,
    });
    expect(first).toEqual({ work_order_id: expect.stringMatching(ULID), number: "WO-1" });
    const state = s.runtime.authority.store.get("work_order", first.work_order_id);
    expect(state?.cls === "editable" ? state.fields : null).toEqual({
      site_id: mainSiteId(s),
      title: "Pump leaking",
      description: "Seal on P-101",
      type: "corrective",
      status: "open",
      priority: "medium",
      assignee_id: tom.person_id,
      created_at: t1,
      updated_at: t1,
      number: "WO-1",
    });

    s.clock.advance(1000);
    const second = await createWorkOrder(admin, { title: "Check belts", priority: "high" });
    expect(second.number).toBe("WO-2");
    const unassigned = s.runtime.authority.store.get("work_order", second.work_order_id);
    expect(unassigned?.cls === "editable" ? unassigned.fields : null).toMatchObject({
      site_id: mainSiteId(s),
      priority: "high",
      status: "open",
    });
    expect(unassigned?.cls === "editable" && "assignee_id" in unassigned.fields).toBe(false);
    expect(unassigned?.cls === "editable" && "description" in unassigned.fields).toBe(false);

    const events = await audited(admin, "work_order_created");
    expect(events.map((e) => e.detail)).toEqual([
      { work_order_id: second.work_order_id, number: "WO-2", assignee_id: null },
      { work_order_id: first.work_order_id, number: "WO-1", assignee_id: tom.person_id },
    ]);
    expect(events[0]?.who).toBe(admin.person_id);

    // The phone's first bootstrap carries the task with its number (contracts §19).
    const out = await phone.sync();
    expect(
      out.boot?.states.some(
        (st) => st.entity === "work_order" && st.entity_id === first.work_order_id,
      ),
    ).toBe(true);
    expect(phone.node.get("work_order", first.work_order_id)?.fields).toMatchObject({
      number: "WO-1",
      title: "Pump leaking",
      status: "open",
      assignee_id: tom.person_id,
    });
  });

  it("resolves the site from the body, the assignee's memberships, then the oldest site", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const main = mainSiteId(s);
    const org = (await plant(admin)).org.id;
    // A second site, and Ann who belongs to it only.
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
    const seeded = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
        kind: "create",
        payload: {
          org_id: org,
          name: "Warehouse",
          timezone: "America/Chicago",
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    const ann = await inviteFor(admin, "Ann", "technician", siteB);
    expect((await plant(admin)).sites.map((site) => site.id)).toEqual([main, siteB]);

    const fromBody = await createWorkOrder(admin, {
      title: "Explicit site",
      site_id: main,
      assignee_id: ann.person_id,
    });
    const fromAssignee = await createWorkOrder(admin, {
      title: "Where Ann works",
      assignee_id: ann.person_id,
    });
    const fromDefault = await createWorkOrder(admin, { title: "Nobody yet" });
    const siteOf = (id: string) => {
      const st = s.runtime.authority.store.get("work_order", id);
      return st?.cls === "editable" ? st.fields.site_id : null;
    };
    expect(siteOf(fromBody.work_order_id)).toBe(main);
    expect(siteOf(fromAssignee.work_order_id)).toBe(siteB);
    expect(siteOf(fromDefault.work_order_id)).toBe(main);
    expect([fromBody.number, fromAssignee.number, fromDefault.number]).toEqual([
      "WO-1",
      "WO-2",
      "WO-3",
    ]);
  });

  it("answers 400, 404 and 409 without creating anything", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    for (const body of [
      "nope",
      {},
      { title: "" },
      { title: "   " },
      { title: "x".repeat(201) },
      { title: 1 },
      { title: "ok", description: "x".repeat(20_001) },
      { title: "ok", description: 7 },
      { title: "ok", priority: "urgent" },
      { title: "ok", priority: null },
      { title: "ok", assignee_id: 5 },
      { title: "ok", site_id: 5 },
    ]) {
      const res = await send(admin, "/api/admin/work-orders", "POST", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    for (const assignee of [UNKNOWN, "not-a-ulid"]) {
      const res = await send(admin, "/api/admin/work-orders", "POST", {
        title: "ok",
        assignee_id: assignee,
      });
      expect(res.status, assignee).toBe(404);
      expect(await res.json()).toEqual({ error: "person_not_found" });
    }
    const noSite = await send(admin, "/api/admin/work-orders", "POST", {
      title: "ok",
      assignee_id: tom.person_id,
      site_id: UNKNOWN,
    });
    expect(noSite.status).toBe(404);
    expect(await noSite.json()).toEqual({ error: "site_not_found" });
    expect(await listWorkOrders(admin)).toEqual([]);
    expect(await audited(admin, "work_order_created")).toEqual([]);

    // No live site at all: 409 no_site.
    s.clock.advance(1000);
    const gone = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: mainSiteId(s),
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    const none = await send(admin, "/api/admin/work-orders", "POST", { title: "ok" });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "no_site" });
  });
});

describe("GET /api/admin/work-orders", () => {
  it("lists live work orders newest first, filters by assignee, and shows the phone's progress", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const phone = await pairPhoneOnServerClock(s, tom.code);
    s.clock.advance(1000);
    const t1 = s.clock.now();
    const one = await createWorkOrder(admin, { title: "Pump leaking", assignee_id: tom.person_id });
    s.clock.advance(1000);
    const two = await createWorkOrder(admin, { title: "Check belts", description: "Line 2" });
    s.clock.advance(1000);
    const three = await createWorkOrder(admin, {
      title: "Grease bearings",
      assignee_id: tom.person_id,
      priority: "low",
    });

    const all = await listWorkOrders(admin);
    expect(all.map((w) => w.number)).toEqual(["WO-3", "WO-2", "WO-1"]);
    expect(all[2]).toEqual({
      work_order_id: one.work_order_id,
      number: "WO-1",
      title: "Pump leaking",
      description: null,
      status: "open",
      priority: "medium",
      type: "corrective",
      site_id: mainSiteId(s),
      assignee_id: tom.person_id,
      created_at: t1,
      updated_at: t1,
      closed_at: null,
    });
    expect(all[1]).toMatchObject({ description: "Line 2", assignee_id: null });
    expect(all[0]).toMatchObject({ priority: "low", work_order_id: three.work_order_id });

    const mine = await listWorkOrders(admin, `?assignee_id=${tom.person_id}`);
    expect(mine.map((w) => w.number)).toEqual(["WO-3", "WO-1"]);
    expect(await listWorkOrders(admin, `?assignee_id=${UNKNOWN}`)).toEqual([]);
    const empty = await admin.fetch("/api/admin/work-orders?assignee_id=");
    expect(empty.status).toBe(400);

    // The technician starts the first task on the phone; the assistant sees it move.
    await phone.sync();
    s.clock.advance(1000);
    await phone.node.localWrite({
      entity: "work_order",
      entity_id: one.work_order_id,
      kind: "update",
      payload: { status: "in_progress", updated_at: s.clock.now() },
    });
    const pushed = await phone.sync();
    expect(pushed.push?.rejected).toEqual([]);
    const started = (await listWorkOrders(admin)).find((w) => w.number === "WO-1");
    expect(started).toMatchObject({ status: "in_progress", updated_at: s.clock.now() });

    // A deleted work order is not listed.
    await s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: two.work_order_id,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect((await listWorkOrders(admin)).map((w) => w.number)).toEqual(["WO-3", "WO-1"]);
  });
});

describe("guards", () => {
  it("needs an admin session on every endpoint and refuses an old client first", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const tech = await pairClient(s, tom.code);
    for (const [path, method] of [
      ["/api/admin/plant", "GET"],
      ["/api/admin/plant", "PATCH"],
      [`/api/admin/people/${tom.person_id}`, "PATCH"],
      ["/api/admin/work-orders", "POST"],
      ["/api/admin/work-orders", "GET"],
    ] as const) {
      const body = method === "GET" ? undefined : JSON.stringify({ title: "x", name: "x" });
      const forbidden = await tech.fetch(path, { method, body });
      expect(forbidden.status, `${method} ${path} as technician`).toBe(403);
      expect(await forbidden.json()).toEqual({ error: "forbidden" });
      const anonymous = await s.app.request(path, { method, body });
      expect(anonymous.status, `${method} ${path} without a session`).toBe(401);
      const old = await admin.fetch(path, { method, body, headers: { "X-Lkup-Client": "0.1.9" } });
      expect(old.status, `${method} ${path} from an old client`).toBe(426);
    }
  });
});
