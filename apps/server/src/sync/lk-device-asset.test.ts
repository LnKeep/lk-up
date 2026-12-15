// Contracts §181: `GET /api/assets/:id/device` — what the asset's LineKeeper device pushed last, for
// the machine's page. The route is read only (the device is never asked anything), answers the
// stored snapshot of the live link that said hello, and is for those who read like a technician at
// the asset's site: technicians and up, and viewers; an operator gets 403 (§181 common part). The
// readiness part is §181.1's, the machine map's §181.2's, what the machine saw at its stops §181.3's
// (`?stops=` and `?work_order=`); the tests here are the route's: who, which asset, which link, what shape.

import { LK_CONTRACT, type LkEventResult, type LkEventsAnswer } from "@lkup/lk-contract";
import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AssetDeviceAnswer, LkStopContext } from "./lk-devices.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const T0 = Date.now();
const MIN = 60_000;
const DEVICE = "6f1c2d3e-5a4b-4c3d-8e9f-0a1b2c3d4e5f";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

type Json = Record<string, unknown>;

interface World {
  s: TestServer;
  site: string;
  asset: string;
  /** An asset of a second site that nobody here belongs to. */
  elsewhere: string;
  admin: TestClient;
  manager: TestClient;
  tech: TestClient;
  viewer: TestClient;
  operator: TestClient;
}

async function write(
  s: TestServer,
  entity: string,
  payload: Json,
  id = ulid(s.runtime.now()),
): Promise<string> {
  s.clock.advance(1);
  const now = s.runtime.now();
  const res = await s.runtime.instanceOps([
    {
      entity,
      entity_id: id,
      kind: "create",
      payload: { ...payload, created_at: now, updated_at: now },
    },
  ]);
  expect(res.rejected, entity).toEqual([]);
  return id;
}

async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const clientOf = async (name: string, role: "manager" | "technician" | "viewer" | "operator") =>
    pairClient(s, (await inviteFor(admin, name, role, site)).code, "phone", name);
  const manager = await clientOf("Mia Manager", "manager");
  const tech = await clientOf("Tom Tech", "technician");
  const viewer = await clientOf("Vera Viewer", "viewer");
  const operator = await clientOf("Olga Operator", "operator");
  const asset = await write(s, "asset", { site_id: site, name: "Press 4" });
  const org = [...s.runtime.authority.store.scan("org")][0];
  const other = await write(s, "site", {
    org_id: org?.entity_id,
    name: "Site 2",
    timezone: "UTC",
    locale: "en-US",
    currency: "USD",
  });
  const elsewhere = await write(s, "asset", { site_id: other, name: "Press on site 2" });
  s.clock.advance(1000);
  return { s, site, asset, elsewhere, admin, manager, tech, viewer, operator };
}

interface Made {
  device: { id: string };
  secret: string;
}

async function link(w: World, assetId = w.asset, name = "Press 4 panel"): Promise<Made> {
  const res = await w.admin.fetch("/api/admin/lk-devices", {
    method: "POST",
    body: JSON.stringify({ asset_id: assetId, name }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Made;
}

async function device(w: World, m: Made, path: string, body: unknown) {
  const res = await w.s.app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${m.secret}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function hello(w: World, m: Made) {
  const r = await device(w, m, "/api/lk/v1/hello", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    device_name: "Press 4 HMI",
    software: "1.37.0",
    sent_at: w.s.clock.now(),
  });
  expect(r.status).toBe(200);
}

async function readiness(w: World, m: Made, id: string, at: number, over: Json = {}) {
  const r = await device(w, m, "/api/lk/v1/events", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    events: [
      {
        event_id: id,
        kind: "readiness",
        at,
        rows: [
          { key: "program", label: "PLC program", status: "saved", at: at - MIN, detail: "kept" },
          { key: "drive", label: "Drive parameters", status: "missing", detail: "" },
        ],
        cabinet: {
          counts: { controller: 1, io: 1, drive: 0, comm: 0, other: 0 },
          modules: [
            { name: "L1", catalog: "1769-L33ER", slot: "Slot 0", role: "controller" },
            { name: "In_0", catalog: "1734-IB8", revision: "3.1", role: "io" },
          ],
          more: 2,
        },
        ...over,
      },
    ],
  });
  expect(r.status).toBe(200);
  expect((r.body as unknown as LkEventsAnswer).results[0]?.status).toBe("accepted");
}

const groupOf = (name: string, over: Json = {}): Json => ({
  group: name,
  state: "ok",
  signals: 3,
  ...over,
});

async function mapStatus(w: World, m: Made, id: string, at: number, over: Json = {}) {
  const r = await device(w, m, "/api/lk/v1/events", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    events: [
      {
        event_id: id,
        kind: "map_status",
        at,
        groups: [
          groupOf("Gate 2", { state: "finding", signals: 7, finding_code: "no_motion" }),
          groupOf("Infeed", { state: "drift" }),
          groupOf("Capper"),
        ],
        more: 1,
        ...over,
      },
    ],
  });
  expect(r.status).toBe(200);
  expect((r.body as unknown as LkEventsAnswer).results[0]?.status).toBe("accepted");
}

const read = async (w: World, who: TestClient, id = w.asset) => {
  const res = await who.fetch(`/api/assets/${id}/device`);
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
};

describe("GET /api/assets/:id/device (contracts §181)", () => {
  it("is nothing for a machine without a device, for a link that has not said hello and for a revoked one", async () => {
    const w = await world();
    const none = await read(w, w.tech);
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ device: null, readiness: null, map: null, drawing_parts: null });
    expect(none.res.headers.get("cache-control")).toBe("no-store");
    // made and waiting for its device: not a device yet
    const m = await link(w);
    expect((await read(w, w.tech)).body).toEqual({
      device: null,
      readiness: null,
      map: null,
      drawing_parts: null,
    });
    await hello(w, m);
    expect((await read(w, w.tech)).body).toMatchObject({ device: { name: "Press 4 HMI" } });
    // revoked: nothing again, and the next device starts empty
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await read(w, w.tech)).body).toEqual({
      device: null,
      readiness: null,
      map: null,
      drawing_parts: null,
    });
  });

  it("names the device, its software and when it was last heard; no snapshot yet is readiness null and map null", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const r = await read(w, w.tech);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      device: { name: "Press 4 HMI", software: "1.37.0", last_seen_at: w.s.clock.now() },
      readiness: null,
      map: null,
      drawing_parts: null,
    });
    // later calls move last_seen_at
    w.s.clock.advance(5 * MIN);
    await hello(w, m);
    expect(
      ((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).device?.last_seen_at,
    ).toBe(w.s.clock.now());
  });

  it("the link's own name stands in for a device without one", async () => {
    const w = await world();
    const m = await link(w, w.asset, "Press 4 panel");
    await hello(w, m);
    w.s.runtime.db.run("UPDATE lk_device_link SET device_name = NULL WHERE id = $id", {
      id: m.device.id,
    });
    expect(((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).device?.name).toBe(
      "Press 4 panel",
    );
  });

  it("answers the newest readiness snapshot as it was kept, with its at", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const at = w.s.clock.now();
    await readiness(w, m, "r1", at);
    const r = await read(w, w.tech);
    expect(r.body).toEqual({
      device: { name: "Press 4 HMI", software: "1.37.0", last_seen_at: at },
      readiness: {
        at,
        rows: [
          { key: "program", label: "PLC program", status: "saved", at: at - MIN, detail: "kept" },
          { key: "drive", label: "Drive parameters", status: "missing", detail: "" },
        ],
        cabinet: {
          counts: { controller: 1, io: 1, drive: 0, comm: 0, other: 0 },
          modules: [
            { name: "L1", catalog: "1769-L33ER", slot: "Slot 0", role: "controller" },
            { name: "In_0", catalog: "1734-IB8", revision: "3.1", role: "io" },
          ],
          more: 2,
        },
      },
      map: null,
      drawing_parts: null,
    });
    // a newer one replaces it, and without a cabinet the answer has none
    w.s.clock.advance(MIN);
    await readiness(w, m, "r2", w.s.clock.now(), { cabinet: undefined });
    const next = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(next.readiness?.at).toBe(w.s.clock.now());
    expect(next.readiness).not.toHaveProperty("cabinet");
  });

  it("answers the newest map snapshot as it was kept, with its at, beside the readiness one; either may be missing", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const at = w.s.clock.now();
    await mapStatus(w, m, "m1", at);
    // only the map has come: readiness is null, the map is the snapshot
    const first = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(first.readiness).toBeNull();
    expect(first.map).toEqual({
      at,
      groups: [
        { group: "Gate 2", state: "finding", signals: 7, finding_code: "no_motion" },
        { group: "Infeed", state: "drift", signals: 3 },
        { group: "Capper", state: "ok", signals: 3 },
      ],
      more: 1,
    });
    // a readiness snapshot beside it neither replaces nor stales it, and a newer map replaces the map only
    w.s.clock.advance(MIN);
    await readiness(w, m, "r1", w.s.clock.now());
    w.s.clock.advance(MIN);
    await mapStatus(w, m, "m2", w.s.clock.now(), { groups: [], more: 0 });
    const both = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(both.readiness?.rows).toHaveLength(2);
    expect(both.map).toEqual({ at: w.s.clock.now(), groups: [], more: 0 });
  });

  it("a device whose snapshots were never sent is a device with readiness null and map null", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const r = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(r.device?.name).toBe("Press 4 HMI");
    expect(r.readiness).toBeNull();
    expect(r.map).toBeNull();
  });

  it("a stored map that is no snapshot answers null, never an error", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    for (const json of ["not json", '{"more":1}', '"x"', "[]"]) {
      w.s.runtime.db.run(
        "UPDATE lk_device_link SET map_json = $json, map_at = $at WHERE id = $id",
        {
          id: m.device.id,
          json,
          at: w.s.clock.now(),
        },
      );
      const r = await read(w, w.tech);
      expect(r.status, json).toBe(200);
      expect((r.body as unknown as AssetDeviceAnswer).map, json).toBeNull();
    }
  });

  it("is for those who read like a technician at the site: a technician, a manager, an admin and a viewer read it; an operator gets 403", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    await readiness(w, m, "r1", w.s.clock.now());
    await mapStatus(w, m, "m1", w.s.clock.now(), { groups: [groupOf("Gate 2")], more: 0 });
    for (const who of [w.tech, w.manager, w.admin, w.viewer]) {
      const r = await read(w, who);
      expect(r.status, who.role).toBe(200);
      expect((r.body as unknown as AssetDeviceAnswer).readiness?.rows).toHaveLength(2);
      expect((r.body as unknown as AssetDeviceAnswer).map?.groups).toHaveLength(1);
    }
    const op = await read(w, w.operator);
    expect(op.status).toBe(403);
    expect(op.body).toEqual({ error: "forbidden" });
    // nothing of the snapshot leaks into the refusal
    expect(JSON.stringify(op.body)).not.toContain("PLC program");
    expect(JSON.stringify(op.body)).not.toContain("Gate 2");
  });

  it("is 404 for an asset of another site, one that does not exist and an id that is none; 401 without a session", async () => {
    const w = await world();
    const there = await link(w, w.elsewhere, "Press 2 panel");
    await hello(w, there);
    for (const id of [w.elsewhere, ulid(T0), "not-an-id"]) {
      const r = await read(w, w.tech, id);
      expect(r.status, id).toBe(404);
      expect(r.body).toEqual({ error: "not_found" });
    }
    const res = await w.s.app.request(`/api/assets/${w.asset}/device`);
    expect(res.status).toBe(401);
  });

  it("is 404 for a removed asset", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const res = await w.s.runtime.instanceOps([
      {
        entity: "asset",
        entity_id: w.asset,
        kind: "delete",
        payload: { deleted_at: w.s.runtime.now() },
      },
    ]);
    expect(res.rejected).toEqual([]);
    expect((await read(w, w.tech)).status).toBe(404);
  });

  it("answers 503 while a restore swaps the database and 426 to an old client; it is read only", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    w.s.runtime.restoring = true;
    try {
      const r = await read(w, w.tech);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: "restoring" });
    } finally {
      w.s.runtime.restoring = false;
    }
    const old = await w.tech.fetch(`/api/assets/${w.asset}/device`, {
      headers: { "X-Lkup-Client": "0.1.0" },
    });
    expect(old.status).toBe(426);
    // it asks the device nothing and writes nothing: only the other methods are not routes
    // what the hello started (a notification, a job) has settled: only the read is measured
    await w.s.runtime.pm.settled();
    const before = w.s.runtime.authority.log.length;
    expect((await read(w, w.tech)).status).toBe(200);
    expect(w.s.runtime.authority.log).toHaveLength(before);
    const post = await w.tech.fetch(`/api/assets/${w.asset}/device`, {
      method: "POST",
      body: "{}",
    });
    expect(post.status).toBe(404);
  });
});

// ----- what the machine saw (contracts §181.3) --------------------------------------------------

const SAW = {
  code: "expected_transition_missing",
  message: "The clamp never closed after the cycle start.",
  upstream: "Cycle start",
  downstream: "Clamp closed",
  candidates: ["Limit switch", "Cable"],
  check_first: "The limit switch",
};

async function events(w: World, m: Made, evs: Json[]): Promise<LkEventResult[]> {
  const r = await device(w, m, "/api/lk/v1/events", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    events: evs,
  });
  expect(r.status).toBe(200);
  return (r.body as unknown as LkEventsAnswer).results;
}

/** A stop the device made `minutesAgo` minutes ago, with a finding when `finding`; its id and its `at`. */
async function deviceStopAt(
  w: World,
  m: Made,
  id: string,
  minutesAgo: number,
  finding?: Json,
): Promise<{ id: string; at: number }> {
  const at = w.s.clock.now() - minutesAgo * MIN;
  const [r] = await events(w, m, [
    { event_id: id, kind: "run_state", at, state: "stopped", ...(finding ? { finding } : {}) },
  ]);
  expect(r?.status).toBe("accepted");
  return { id: r?.downtime_id ?? "", at };
}

const deviceStop = async (
  w: World,
  m: Made,
  id: string,
  minutesAgo: number,
  finding?: Json,
): Promise<string> => (await deviceStopAt(w, m, id, minutesAgo, finding)).id;

async function endStop(w: World, m: Made, id: string, minutesAgo: number): Promise<void> {
  const [r] = await events(w, m, [
    { event_id: id, kind: "run_state", at: w.s.clock.now() - minutesAgo * MIN, state: "running" },
  ]);
  expect(r?.status).toBe("accepted");
}

const ask = async (w: World, who: TestClient, query: string, id = w.asset) => {
  const res = await who.fetch(`/api/assets/${id}/device?${query}`);
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
};

const stopsOf = (r: { body: Json }): Record<string, LkStopContext> =>
  (r.body as unknown as AssetDeviceAnswer).stops ?? {};

/** A new request of the machine; `status` and the rest of `extra` are applied as a triage step would. */
async function makeRequest(w: World, extra: Json = {}, assetId = w.asset): Promise<string> {
  const id = await write(w.s, "request", {
    site_id: w.site,
    asset_id: assetId,
    title: "Clamp",
    priority: "high",
    status: "new",
    reporter_id: null,
  });
  if (Object.keys(extra).length > 0) await patchRecord(w, "request", id, extra);
  return id;
}

async function makeWorkOrder(w: World, extra: Json = {}): Promise<string> {
  const id = ulid(w.s.runtime.now());
  const res = await w.s.runtime.instanceOps([
    {
      entity: "work_order",
      entity_id: id,
      kind: "create",
      payload: woPayload(w.site, w.s.runtime.now(), { asset_id: w.asset, ...extra }),
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

async function patchRecord(w: World, entity: string, id: string, fields: Json): Promise<void> {
  const res = await w.s.runtime.instanceOps([
    {
      entity,
      entity_id: id,
      kind: "update",
      payload: { ...fields, updated_at: w.s.runtime.now() },
    },
  ]);
  expect(res.rejected, `${entity} ${JSON.stringify(fields)}`).toEqual([]);
}

describe("GET /api/assets/:id/device?stops= : what the machine saw (contracts §181.3)", () => {
  it("answers the asked stops' contexts by stop id, as kept, with the device's name; the plain route has no stops key", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const { id: stop, at } = await deviceStopAt(w, m, "s1", 10, { ...SAW });
    const plain = await read(w, w.tech);
    expect(plain.body).not.toHaveProperty("stops");
    const r = await ask(w, w.tech, `stops=${stop}`);
    expect(r.status).toBe(200);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toEqual({
      device: { name: "Press 4 HMI", software: "1.37.0", last_seen_at: w.s.clock.now() },
      readiness: null,
      map: null,
      drawing_parts: null,
      stops: {
        [stop]: {
          kind: "run_state",
          at,
          code: SAW.code,
          message: SAW.message,
          upstream: "Cycle start",
          downstream: "Clamp closed",
          candidates: ["Limit switch", "Cable"],
          check_first: "The limit switch",
          device: "Press 4 HMI",
        },
      },
    });
  });

  it("leaves out a stop that has no context, another asset's stop, a removed stop and a record that is none; an optional part is absent, not null", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const { id: withContext, at: withContextAt } = await deviceStopAt(w, m, "s1", 30, {
      code: "no_motion",
      message: "Nothing moves.",
      candidates: [],
    });
    await endStop(w, m, "r1", 25);
    const without = await deviceStop(w, m, "s2", 20);
    await endStop(w, m, "r2", 15);
    // a stop of another asset (a person's) that has a context row of its own, as a restore might leave
    const stranger = await write(w.s, "downtime_event", {
      site_id: w.site,
      asset_id: w.elsewhere,
      started_at: w.s.clock.now() - 40 * MIN,
      reason: "breakdown",
      reported_by: null,
    });
    w.s.runtime.db.run(
      `INSERT INTO lk_device_stop_context (downtime_id, link_id, event_id, kind, at, code, message, candidates_json, received_at)
         VALUES ($stop, $link, 'x', 'run_state', 1, 'c', 'm', '[]', 1)`,
      { stop: stranger, link: m.device.id },
    );
    const missing = ulid(T0);
    const r = await ask(w, w.tech, `stops=${[withContext, without, stranger, missing].join(",")}`);
    expect(Object.keys(stopsOf(r))).toEqual([withContext]);
    expect(stopsOf(r)[withContext]).toEqual({
      kind: "run_state",
      at: withContextAt,
      code: "no_motion",
      message: "Nothing moves.",
      candidates: [],
      device: "Press 4 HMI",
    });
    // a removed stop is left out
    const gone = await w.s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: withContext,
        kind: "delete",
        payload: { deleted_at: w.s.runtime.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    expect(stopsOf(await ask(w, w.tech, `stops=${withContext}`))).toEqual({});
  });

  it("names the device of a revoked link too, and answers for a machine with no live link; a link without a device name gives its own", async () => {
    const w = await world();
    const m = await link(w, w.asset, "Press 4 panel");
    await hello(w, m);
    const stop = await deviceStop(w, m, "s1", 10, { ...SAW });
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const r = await ask(w, w.tech, `stops=${stop}`);
    expect(r.status).toBe(200);
    expect((r.body as unknown as AssetDeviceAnswer).device).toBeNull();
    expect(stopsOf(r)[stop]?.device).toBe("Press 4 HMI");
    w.s.runtime.db.run("UPDATE lk_device_link SET device_name = NULL WHERE id = $id", {
      id: m.device.id,
    });
    expect(stopsOf(await ask(w, w.tech, `stops=${stop}`))[stop]?.device).toBe("Press 4 panel");
    // a machine that never had a device: an empty map, still a 200
    const none = await ask(w, w.tech, `stops=${stop}`, w.elsewhere);
    expect(none.status).toBe(404);
    const bare = await write(w.s, "asset", { site_id: w.site, name: "Filler" });
    expect((await ask(w, w.tech, `stops=${stop}`, bare)).body).toEqual({
      device: null,
      readiness: null,
      map: null,
      drawing_parts: null,
      stops: {},
    });
  });

  it("checks the ask: 1 to 50 record ids; an empty list, a word, a lower-case id, 51 ids and a bad work_order are 400 bad_request", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const stop = await deviceStop(w, m, "s1", 10, { ...SAW });
    const bad = [
      "stops=",
      "stops=not-an-id",
      `stops=${stop.toLowerCase()}`,
      `stops=${stop},`,
      `stops=${Array.from({ length: 51 }, () => stop).join(",")}`,
      "work_order=",
      "work_order=nope",
      `stops=${stop}&work_order=nope`,
    ];
    for (const q of bad) {
      const r = await ask(w, w.tech, q);
      expect(r.status, q).toBe(400);
      expect(r.body.error, q).toBe("bad_request");
    }
    // 50 are fine
    const fifty = await ask(w, w.tech, `stops=${Array.from({ length: 50 }, () => stop).join(",")}`);
    expect(fifty.status).toBe(200);
    expect(Object.keys(stopsOf(fifty))).toEqual([stop]);
  });

  it("is for those who read like a technician: a technician, a manager, an admin and a viewer read it; an operator gets 403 with nothing of the context", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const stop = await deviceStop(w, m, "s1", 10, { ...SAW });
    for (const who of [w.tech, w.manager, w.admin, w.viewer]) {
      const r = await ask(w, who, `stops=${stop}`);
      expect(r.status, who.role).toBe(200);
      expect(stopsOf(r)[stop]?.message, who.role).toBe(SAW.message);
    }
    const op = await ask(w, w.operator, `stops=${stop}`);
    expect(op.status).toBe(403);
    expect(op.body).toEqual({ error: "forbidden" });
    expect(JSON.stringify(op.body)).not.toContain("clamp");
    const forWorkOrder = await ask(w, w.operator, `work_order=${ulid(T0)}`);
    expect(forWorkOrder.status).toBe(403);
    // an asset of another site is 404, whatever is asked
    expect((await ask(w, w.tech, `stops=${stop}`, w.elsewhere)).status).toBe(404);
    // no session is 401
    const res = await w.s.app.request(`/api/assets/${w.asset}/device?stops=${stop}`);
    expect(res.status).toBe(401);
  });
});

describe("GET /api/assets/:id/device?work_order= : the stops behind a work order (contracts §181.3)", () => {
  it("finds the stop whose work_order_id is the order, and the stop whose request was accepted into it", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const direct = await deviceStop(w, m, "s1", 60, { ...SAW, message: "Direct." });
    await endStop(w, m, "r1", 50);
    const viaRequest = await deviceStop(w, m, "s2", 40, { ...SAW, message: "Via a request." });
    await endStop(w, m, "r2", 30);
    const other = await deviceStop(w, m, "s3", 20, { ...SAW, message: "Unrelated." });
    const wo = await makeWorkOrder(w);
    const request = await makeRequest(w, { status: "accepted", work_order_id: wo });
    await patchRecord(w, "downtime_event", direct, { work_order_id: wo });
    await patchRecord(w, "downtime_event", viaRequest, { request_id: request });
    const r = await ask(w, w.tech, `work_order=${wo}`);
    expect(r.status).toBe(200);
    expect(Object.keys(stopsOf(r)).sort()).toEqual([direct, viaRequest].sort());
    expect(stopsOf(r)[other]).toBeUndefined();
    expect(stopsOf(r)[direct]?.message).toBe("Direct.");
    // a request that is not accepted into it does not count
    const w2 = await world();
    const m2 = await link(w2);
    await hello(w2, m2);
    const stop = await deviceStop(w2, m2, "s1", 10, { ...SAW });
    const wo2 = await makeWorkOrder(w2);
    const rejected = await makeRequest(w2, { status: "rejected", reject_reason: "No" });
    await patchRecord(w2, "downtime_event", stop, { request_id: rejected });
    expect(stopsOf(await ask(w2, w2.tech, `work_order=${wo2}`))).toEqual({});
  });

  it("finds a context by the request the finding made, which is not on the stop, and by the order's source_request_id", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const stop = await deviceStop(w, m, "s1", 10);
    const at = w.s.clock.now() - 8 * MIN;
    const [opened] = await events(w, m, [
      {
        event_id: "o1",
        kind: "finding_opened",
        at,
        key: "f1:0123456789abcdef0123",
        code: "expected_transition_missing",
        severity: "warning",
        message: "The clamp never closed.",
        candidates: [],
        graph_summary: "between A → B",
      },
    ]);
    const request = opened?.request_id ?? "";
    expect(request).not.toBe("");
    // the stop does not name the request; the context does
    const wo = await makeWorkOrder(w);
    // not accepted yet: nothing
    expect(stopsOf(await ask(w, w.tech, `work_order=${wo}`))).toEqual({});
    await patchRecord(w, "request", request, { status: "accepted", work_order_id: wo });
    const r = await ask(w, w.tech, `work_order=${wo}`);
    expect(Object.keys(stopsOf(r))).toEqual([stop]);
    expect(stopsOf(r)[stop]).toMatchObject({
      kind: "finding_opened",
      message: "The clamp never closed.",
      summary: "between A → B",
      device: "Press 4 HMI",
    });
    // an order that says where it came from, with the request not pointing back
    const w2 = await world();
    const m2 = await link(w2);
    await hello(w2, m2);
    const stop2 = await deviceStop(w2, m2, "s1", 10, { ...SAW });
    const req2 = await makeRequest(w2);
    await patchRecord(w2, "downtime_event", stop2, { request_id: req2 });
    const wo2 = await makeWorkOrder(w2, { source_request_id: req2 });
    expect(Object.keys(stopsOf(await ask(w2, w2.tech, `work_order=${wo2}`)))).toEqual([stop2]);
  });

  it("keeps the newest three by the stop's start; adds the asked stops; an order of another asset, a removed one or one that is none gives nothing", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    const wo = await makeWorkOrder(w);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const stop = await deviceStop(w, m, `s${i}`, 100 - i * 10, { ...SAW, message: `Stop ${i}` });
      await endStop(w, m, `r${i}`, 100 - i * 10 - 5);
      await patchRecord(w, "downtime_event", stop, { work_order_id: wo });
      ids.push(stop);
    }
    const r = await ask(w, w.tech, `work_order=${wo}`);
    expect(Object.keys(stopsOf(r)).sort()).toEqual(ids.slice(2).sort());
    // the asked stops come on top of the three
    const both = await ask(w, w.tech, `work_order=${wo}&stops=${ids[0]}`);
    expect(Object.keys(stopsOf(both)).sort()).toEqual([ids[0] ?? "", ...ids.slice(2)].sort());
    // another asset's order, a removed order and an id that is no order
    const elsewhereOrder = await makeWorkOrder(w, { asset_id: w.elsewhere });
    expect(stopsOf(await ask(w, w.tech, `work_order=${elsewhereOrder}`))).toEqual({});
    expect(stopsOf(await ask(w, w.tech, `work_order=${ulid(T0)}`))).toEqual({});
    const removed = await w.s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: wo,
        kind: "delete",
        payload: { deleted_at: w.s.runtime.now() },
      },
    ]);
    expect(removed.rejected).toEqual([]);
    expect(stopsOf(await ask(w, w.tech, `work_order=${wo}`))).toEqual({});
  });
});

// ----- drawing parts (contracts §189.2) -------------------------------------------------------

const dpEvent = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "drawing_parts",
  at,
  drawing: { documents: [{ key: "d1", title: "Main panel", revision: "B" }] },
  parts: [
    {
      catalog: "E5CC-QX3A5M-000",
      maker: "Omron",
      for: [{ ref: "TS1", kind: "temperature controller" }],
      more_for: 0,
      sheets: [{ sheet: 4 }],
      by: "person",
      checked: true,
      uncertain: false,
    },
  ],
  more: 0,
  without_number: 2,
  ...over,
});

async function drawing(w: World, m: Made, id: string, at: number, over: Json = {}) {
  const r = await device(w, m, "/api/lk/v1/events", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    events: [dpEvent(id, at, over)],
  });
  expect(r.status).toBe(200);
  expect((r.body as unknown as LkEventsAnswer).results[0]?.status).toBe("accepted");
}

const hide = async (w: World, who: TestClient, catalog: unknown, hidden: unknown, id = w.asset) => {
  const res = await who.fetch(`/api/assets/${id}/drawing-parts/hidden`, {
    method: "POST",
    body: JSON.stringify({ catalog, hidden }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
};

describe("GET /api/assets/:id/device: drawing_parts (contracts §189.2)", () => {
  it("is null without a device and without a snapshot; a snapshot is answered as kept, with its at and the hidden list", async () => {
    const w = await world();
    expect(((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).drawing_parts).toBeNull();
    const m = await link(w);
    await hello(w, m);
    expect(((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).drawing_parts).toBeNull();
    const at = w.s.clock.now();
    await drawing(w, m, "d1", at);
    expect(((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).drawing_parts).toEqual({
      at,
      documents: [{ key: "d1", title: "Main panel", revision: "B" }],
      parts: (dpEvent("x", at).parts as Json[]).map((p) => p),
      more: 0,
      without_number: 2,
      hidden: [],
    });
    // a snapshot with no drawing: documents is []
    w.s.clock.advance(MIN);
    await drawing(w, m, "d2", w.s.clock.now(), {
      drawing: undefined,
      parts: [],
      without_number: 0,
    });
    const none = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(none.drawing_parts).toMatchObject({ documents: [], parts: [], more: 0, hidden: [] });
  });

  it("a stored text that is no snapshot answers null, never an error", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    for (const json of ["not json", '{"more":1}', "[]", '{"parts":[]}']) {
      w.s.runtime.db.run(
        "UPDATE lk_device_link SET drawing_parts_json = $json, drawing_parts_at = $at WHERE id = $id",
        { id: m.device.id, json, at: w.s.clock.now() },
      );
      const r = await read(w, w.tech);
      expect(r.status, json).toBe(200);
      expect((r.body as unknown as AssetDeviceAnswer).drawing_parts, json).toBeNull();
    }
  });
});

describe("POST /api/assets/:id/drawing-parts/hidden (contracts §189.2)", () => {
  it("a manager hides and shows a number (trimmed, any case); hiding twice is once; the answer and the GET list the hidden keys", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    await drawing(w, m, "d1", w.s.clock.now());
    const one = await hide(w, w.manager, " e5cc-qx3a5m-000 ", true);
    expect(one).toEqual({ status: 200, body: { hidden: ["E5CC-QX3A5M-000"] } });
    expect((await hide(w, w.manager, "E5CC-QX3A5M-000", true)).body).toEqual({
      hidden: ["E5CC-QX3A5M-000"],
    });
    expect(
      ((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).drawing_parts?.hidden,
    ).toEqual(["E5CC-QX3A5M-000"]);
    w.s.clock.advance(1);
    expect((await hide(w, w.admin, "1769-L33ER", true)).body).toEqual({
      hidden: ["E5CC-QX3A5M-000", "1769-L33ER"],
    });
    expect((await hide(w, w.manager, "e5cc-qx3a5m-000", false)).body).toEqual({
      hidden: ["1769-L33ER"],
    });
    // showing what is not hidden is once too
    expect((await hide(w, w.manager, "e5cc-qx3a5m-000", false)).body).toEqual({
      hidden: ["1769-L33ER"],
    });
  });

  it("a technician and a viewer get 403, an operator 403; another site's asset and an unknown id are 404; no session is 401", async () => {
    const w = await world();
    for (const who of [w.tech, w.viewer, w.operator]) {
      expect(await hide(w, who, "X", true), who.role).toEqual({
        status: 403,
        body: { error: "forbidden" },
      });
    }
    expect((await hide(w, w.manager, "X", true, w.elsewhere)).status).toBe(404);
    expect((await hide(w, w.manager, "X", true, ulid(1))).status).toBe(404);
    const anon = await w.s.app.request(`/api/assets/${w.asset}/drawing-parts/hidden`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ catalog: "X", hidden: true }),
    });
    expect(anon.status).toBe(401);
    expect(w.s.runtime.db.all("SELECT * FROM lk_drawing_part_hidden")).toEqual([]);
  });

  it("a blank number, a missing flag, a flag that is no boolean and a body that is no JSON are 400 bad_request", async () => {
    const w = await world();
    for (const [catalog, hidden] of [
      ["   ", true],
      ["", false],
      [5, true],
      ["X", "yes"],
      ["X", undefined],
      ["x".repeat(65), true],
    ] as const) {
      expect((await hide(w, w.manager, catalog, hidden)).status, `${catalog}/${hidden}`).toBe(400);
    }
    const raw = await w.manager.fetch(`/api/assets/${w.asset}/drawing-parts/hidden`, {
      method: "POST",
      body: "nope",
    });
    expect(raw.status).toBe(400);
  });

  it("holds at most 1 000 hidden numbers on an asset: the next is 409 too_many_hidden, one already hidden is still 200", async () => {
    const w = await world();
    w.s.runtime.db.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        w.s.runtime.db.run(
          "INSERT INTO lk_drawing_part_hidden (asset_id, part_key, hidden_by, hidden_at) VALUES ($a, $k, 'x', $t)",
          { a: w.asset, k: `K-${i}`, t: i },
        );
      }
    });
    expect(await hide(w, w.manager, "new-one", true)).toEqual({
      status: 409,
      body: { error: "too_many_hidden" },
    });
    expect((await hide(w, w.manager, "k-5", true)).status).toBe(200);
    expect((await hide(w, w.manager, "k-5", false)).status).toBe(200);
    expect((await hide(w, w.manager, "new-one", true)).status).toBe(200);
  });

  it("a hidden number stays hidden when a new snapshot arrives, after the device is replaced, and per asset", async () => {
    const w = await world();
    const m = await link(w);
    await hello(w, m);
    await drawing(w, m, "d1", w.s.clock.now());
    await hide(w, w.manager, "E5CC-QX3A5M-000", true);
    w.s.clock.advance(MIN);
    await drawing(w, m, "d2", w.s.clock.now(), { parts: [], without_number: 0 });
    const after = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(after.drawing_parts?.parts).toEqual([]);
    expect(after.drawing_parts?.hidden).toEqual(["E5CC-QX3A5M-000"]);
    // a new link: its answer carries the asset's hidden keys once it has a snapshot
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const next = await link(w, w.asset, "Press 4 new panel");
    await hello(w, next);
    expect(((await read(w, w.tech)).body as unknown as AssetDeviceAnswer).drawing_parts).toBeNull();
    w.s.clock.advance(MIN);
    await drawing(w, next, "n1", w.s.clock.now());
    const again = (await read(w, w.tech)).body as unknown as AssetDeviceAnswer;
    expect(again.drawing_parts?.hidden).toEqual(["E5CC-QX3A5M-000"]);
    // another asset has its own list
    expect(w.s.runtime.db.all("SELECT asset_id FROM lk_drawing_part_hidden")).toEqual([
      { asset_id: w.asset },
    ]);
  });
});
