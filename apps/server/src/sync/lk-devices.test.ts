// Contracts §146: the LK On bridge, first slice. An admin links a device to one asset (the secret
// shown once), the device says hello and pushes its stops (`run_state`); LK Up records them as
// downtime through `instanceOps` with `_lk` on the op. The tests: the admin routes, the device's
// authentication and limits, hello, every outcome of an event (146.5), the seen times (146.6), the
// restore (146.7), and a property over batch splits and resends.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LK_CONTRACT,
  LK_DEVICE_SECRET_RE,
  LK_EVENTS_MAX,
  LK_REQUEST_STATES,
  LK_STOP_CONTEXT_GRACE_MS,
  type LkEventResult,
  type LkEventsAnswer,
  type LkRequestsAnswer,
  lkMetaOf,
} from "@lkup/lk-contract";
import {
  counterTotal,
  DOWNTIME_SOURCE_REFUSED,
  lkReadingDevice,
  SYSTEM_ACTOR_ID,
  ulid,
} from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seenOf } from "./downtime-seen.ts";
import type { HistoryAnswer } from "./history-routes.ts";
import {
  LK_ADDRESS_ATTEMPTS,
  LK_ADDRESS_WINDOW_MS,
  LK_BODY_MAX,
  LK_LINK_REQUESTS,
  LK_LINK_WINDOW_MS,
} from "./lk-device-routes.ts";
import {
  counterMeterId,
  counterReadingId,
  counterValue,
  deviceSecretHash,
  deviceSecretHint,
  findingCallOf,
  findingDescription,
  findingTitle,
  helpCallOf,
  helpDescription,
  LK_COUNTER_METER_NOTE,
  LK_COUNTER_METERS,
  LK_HELP_SAME_CALL_MS,
  type LkDeviceSummary,
  type LkLinkRow,
  type LkStopContextRow,
  newDeviceSecret,
} from "./lk-devices.ts";
import { derivedUlid } from "./pm.ts";
import {
  createTestServer,
  FINGERPRINT,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

/** The server clock starts at the real time: a phone in a test signs its ops with the real one (HLC drift). */
const T0 = Date.now();
const MIN = 60_000;
const SECRET_RE = /^lkdev_[A-Za-z0-9_-]{43}$/;
/** The id a device keeps: a UUID v4 on LK On. A test value, not a real device. */
const DEVICE = "6f1c2d3e-5a4b-4c3d-8e9f-0a1b2c3d4e5f";
const OTHER_DEVICE = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

type Json = Record<string, unknown>;

interface World {
  s: TestServer;
  site: string;
  asset: string;
  /** A second asset, for a stop made on a phone that must not be taken for the bridge's. */
  other: string;
  admin: TestClient;
  managerC: TestClient;
  techC: TestClient;
  operatorC: TestClient;
}

async function seedAsset(s: TestServer, siteId: string, name: string): Promise<string> {
  const now = s.runtime.now();
  const id = ulid(now);
  const res = await s.runtime.instanceOps([
    {
      entity: "asset",
      entity_id: id,
      kind: "create",
      payload: { site_id: siteId, name, created_at: now, updated_at: now },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

async function world(opts: { publicUrl?: string } = {}): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0), ...opts });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const m = await inviteFor(admin, "Mia Manager", "manager", site);
  const t = await inviteFor(admin, "Tom Tech", "technician", site);
  const o = await inviteFor(admin, "Olga Operator", "operator", site);
  const managerC = await pairClient(s, m.code, "browser", "mia");
  const techC = await pairClient(s, t.code, "phone", "tom");
  const operatorC = await pairClient(s, o.code, "phone", "olga");
  const asset = await seedAsset(s, site, "Press 4");
  const other = await seedAsset(s, site, "Filler");
  s.clock.advance(1000);
  return { s, site, asset, other, admin, managerC, techC, operatorC };
}

// ----- calls ------------------------------------------------------------------------------------

interface Made {
  device: LkDeviceSummary;
  secret: string;
  connect: string;
}

async function adminPost(
  c: TestClient,
  body: unknown,
): Promise<{ status: number; body: Json; res: Response }> {
  const res = await c.fetch("/api/admin/lk-devices", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, res };
}

/** A link for an asset through the admin route; fails the test when it is refused. */
async function link(w: World, assetId = w.asset, name = "Press 4 panel"): Promise<Made> {
  const r = await adminPost(w.admin, { asset_id: assetId, name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as unknown as Made;
}

async function dev(
  w: World,
  secret: string | null,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Json; res: Response }> {
  const res = await w.s.app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, res };
}

const helloBody = (w: World, over: Json = {}): Json => ({
  contract: LK_CONTRACT,
  device_id: DEVICE,
  device_name: "Press 4 panel",
  software: "1.37.0",
  sent_at: w.s.clock.now(),
  ...over,
});

async function hello(w: World, m: Made, over: Json = {}) {
  return dev(w, m.secret, "/api/lk/v1/hello", helloBody(w, over));
}

async function send(w: World, m: Made, events: unknown[], over: Json = {}) {
  return dev(w, m.secret, "/api/lk/v1/events", {
    contract: LK_CONTRACT,
    device_id: DEVICE,
    sent_at: w.s.clock.now(),
    events,
    ...over,
  });
}

/** A bound link: made and said hello. */
async function bound(w: World, assetId = w.asset): Promise<Made> {
  const m = await link(w, assetId);
  expect((await hello(w, m)).status).toBe(200);
  return m;
}

const ev = (state: "stopped" | "running", at: number, id: string): Json => ({
  event_id: id,
  kind: "run_state",
  at,
  state,
});

const resultsOf = (r: { body: Json }): LkEventResult[] =>
  (r.body as unknown as LkEventsAnswer).results;

function stopsOf(w: World, assetId = w.asset): Array<Json & { id: string }> {
  const out: Array<Json & { id: string }> = [];
  for (const state of w.s.runtime.authority.store.scan("downtime_event")) {
    if (state.cls === "editable" && state.fields.asset_id === assetId && !state.fields.deleted_at) {
      out.push({ ...(state.fields as Json), id: state.entity_id });
    }
  }
  return out.sort((a, b) => Number(a.started_at) - Number(b.started_at) || (a.id < b.id ? -1 : 1));
}

const linkRow = (w: World, id: string): LkLinkRow =>
  w.s.runtime.db.get<LkLinkRow>("SELECT * FROM lk_device_link WHERE id = $id", { id }) as LkLinkRow;

const receipts = (w: World, linkId: string) =>
  w.s.runtime.db.all<{ event_id: string; status: string; reason: string | null }>(
    "SELECT event_id, status, reason FROM lk_device_event WHERE link_id = $id ORDER BY event_id",
    { id: linkId },
  );

const audits = (w: World, what: string) =>
  w.s.runtime.listAudit(1000).filter((e) => e.what === what);

/** A stop made on a phone (a person's), as the app writes it. */
async function phoneStop(
  w: World,
  by: TestClient,
  f: { asset?: string; started_at: number; ended_at?: number },
): Promise<string> {
  const op = await by.node.localWrite({
    entity: "downtime_event",
    kind: "create",
    payload: {
      site_id: w.site,
      asset_id: f.asset ?? w.asset,
      started_at: f.started_at,
      ended_at: f.ended_at ?? null,
      reason: "breakdown",
      reported_by: by.person_id,
    },
  });
  const out = await by.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  return op.entity_id;
}

async function phoneEnds(by: TestClient, id: string, endedAt: number): Promise<void> {
  await by.node.localWrite({
    entity: "downtime_event",
    entity_id: id,
    kind: "update",
    payload: { ended_at: endedAt, updated_at: Date.now() },
  });
  const out = await by.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
}

// ----- the secret -------------------------------------------------------------------------------

describe("the secret and its helpers (contracts §146.1)", () => {
  it("a secret is lkdev_ + 43 url-safe characters; only its hash and a 4-character hint are kept", () => {
    const a = newDeviceSecret();
    const b = newDeviceSecret();
    expect(a.secret).toMatch(SECRET_RE);
    expect(LK_DEVICE_SECRET_RE.test(a.secret)).toBe(true);
    expect(a.secret).not.toBe(b.secret);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(deviceSecretHash(a.secret));
    expect(a.hint).toBe(a.secret.slice(6, 10));
    expect(deviceSecretHint(a.secret)).toBe(a.hint);
    // another hash domain than an API token's or a session's
    expect(deviceSecretHash("lkdev_x")).not.toBe(deviceSecretHash("api-token:lkdev_x"));
    expect(LK_DEVICE_SECRET_RE.test(`lkup_${"a".repeat(43)}`)).toBe(false);
    expect(LK_DEVICE_SECRET_RE.test(`lkdev_${"a".repeat(42)}`)).toBe(false);
  });
});

// ----- the admin routes (contracts §146.1) ------------------------------------------------------

describe("making, listing and revoking links (contracts §146.1)", () => {
  it("an admin links a device to a live asset; the secret and the connect string are answered once and never stored", async () => {
    const w = await world();
    const r = await adminPost(w.admin, { asset_id: w.asset, name: "  Press 4 panel  " });
    expect(r.status).toBe(201);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    const made = r.body as unknown as Made;
    expect(Object.keys(made).sort()).toEqual(["connect", "device", "secret"]);
    expect(made.secret).toMatch(SECRET_RE);
    const asset = w.s.runtime.authority.store.get("asset", w.asset);
    expect(made.device).toEqual({
      id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
      name: "Press 4 panel",
      asset_id: w.asset,
      asset_code: asset?.cls === "editable" ? (asset.fields.code ?? null) : "?",
      asset_name: "Press 4",
      site_id: w.site,
      hint: made.secret.slice(6, 10),
      device_id: null,
      device_name: null,
      software: null,
      created_by: w.admin.person_id,
      created_at: w.s.clock.now(),
      bound_at: null,
      last_seen_at: null,
      revoked_at: null,
      revoked_by: null,
    });
    // the row keeps the hash, never the secret
    const row = linkRow(w, made.device.id);
    expect(row.token_hash).toBe(deviceSecretHash(made.secret));
    expect(JSON.stringify(row)).not.toContain(made.secret);
    // lkup://device?url&fp&id&key, in this order, URL-encoded; the request's own origin as the plant has no link url
    expect(made.connect.startsWith("lkup://device?url=")).toBe(true);
    expect(made.connect).toContain("url=http%3A%2F%2Flocalhost&fp=sha256%3A");
    const q = new URL(made.connect);
    expect([...q.searchParams.keys()]).toEqual(["url", "fp", "id", "key"]);
    expect(q.searchParams.get("url")).toBe("http://localhost");
    expect(q.searchParams.get("fp")).toBe(FINGERPRINT);
    expect(q.searchParams.get("id")).toBe(w.s.instanceId);
    expect(q.searchParams.get("key")).toBe(made.secret);
    // the audit row names the link, not the secret
    const rows = audits(w, "lk_device_created");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: w.admin.person_id,
      node: w.admin.node.node_id,
      detail: {
        link_id: made.device.id,
        asset_id: w.asset,
        name: "Press 4 panel",
        hint: made.device.hint,
      },
    });
    expect(JSON.stringify(rows)).not.toContain(made.secret);
  });

  it("the connect string carries the plant's link address when it has one (§32)", async () => {
    const w = await world({ publicUrl: "https://lkup.plant.example/" });
    const made = await link(w);
    expect(new URL(made.connect).searchParams.get("url")).toBe("https://lkup.plant.example");
  });

  it("refuses a bad body 400 invalid, an asset that is not a live one 404, a second link 409", async () => {
    const w = await world();
    for (const body of [
      {},
      { asset_id: 5, name: "x" },
      { asset_id: w.asset },
      { asset_id: w.asset, name: "" },
      { asset_id: w.asset, name: "   " },
      { asset_id: w.asset, name: "x".repeat(81) },
      { asset_id: w.asset, name: 7 },
    ]) {
      const r = await adminPost(w.admin, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body).toEqual({ error: "invalid" });
    }
    const notJson = await w.admin.fetch("/api/admin/lk-devices", { method: "POST", body: "nope" });
    expect(notJson.status).toBe(400);
    // an unknown id, an id of another kind of record, a removed asset
    for (const id of [ulid(9), w.site, "nope"]) {
      const r = await adminPost(w.admin, { asset_id: id, name: "X" });
      expect(r.status, id).toBe(404);
      expect(r.body).toEqual({ error: "asset_not_found" });
    }
    const gone = await seedAsset(w.s, w.site, "Scrapped");
    await w.s.runtime.instanceOps([
      {
        entity: "asset",
        entity_id: gone,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    const removed = await adminPost(w.admin, { asset_id: gone, name: "X" });
    expect(removed.status).toBe(404);
    // one live link per asset; a revoked one frees it
    const first = await link(w);
    const second = await adminPost(w.admin, { asset_id: w.asset, name: "Again" });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: "asset_has_device" });
    const del = await w.admin.fetch(`/api/admin/lk-devices/${first.device.id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect((await adminPost(w.admin, { asset_id: w.asset, name: "Again" })).status).toBe(201);
    expect(w.s.runtime.db.all("SELECT id FROM lk_device_link")).toHaveLength(2);
  });

  it("lists newest first with the asset's code and name, and never a secret or a hash", async () => {
    const w = await world();
    const a = await link(w, w.asset, "Press 4 panel");
    w.s.clock.advance(1000);
    const b = await link(w, w.other, "Filler panel");
    w.s.clock.advance(1000);
    await w.admin.fetch(`/api/admin/lk-devices/${a.device.id}`, { method: "DELETE" });
    const res = await w.admin.fetch("/api/admin/lk-devices");
    expect(res.status).toBe(200);
    const text = await res.text();
    const { devices } = JSON.parse(text) as { devices: LkDeviceSummary[] };
    expect(devices.map((d) => d.id)).toEqual([b.device.id, a.device.id]);
    expect(devices[0]).toMatchObject({ asset_id: w.other, asset_name: "Filler", site_id: w.site });
    expect(devices[1]).toMatchObject({
      asset_id: w.asset,
      revoked_at: w.s.clock.now(),
      revoked_by: w.admin.person_id,
    });
    expect(Object.keys(devices[0] ?? {}).sort()).toEqual(Object.keys(a.device).sort());
    for (const secret of [a.secret, b.secret]) expect(text).not.toContain(secret);
    for (const row of w.s.runtime.db.all<{ token_hash: string }>(
      "SELECT token_hash FROM lk_device_link",
    )) {
      expect(text).not.toContain(row.token_hash);
    }
    expect(text).not.toContain("token_hash");
  });

  it("revokes at once: 204, one audit row, the device is refused; again is 204 without a row; unknown is 404", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(5);
    const del = await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    const rows = audits(w, "lk_device_revoked");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: w.admin.person_id,
      node: w.admin.node.node_id,
      detail: { link_id: m.device.id, asset_id: w.asset, device_id: DEVICE },
    });
    expect((await hello(w, m)).status).toBe(401);
    expect((await send(w, m, [ev("stopped", T0, "a")])).status).toBe(401);
    w.s.clock.advance(5);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(audits(w, "lk_device_revoked")).toHaveLength(1);
    // the first revoke's time stands
    expect(linkRow(w, m.device.id).revoked_at).toBe(T0 + 1000 + 5);
    for (const id of [ulid(9), "nope"]) {
      const res = await w.admin.fetch(`/api/admin/lk-devices/${id}`, { method: "DELETE" });
      expect(res.status, id).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  it("admins only: every other role is 403 on each route, no session is 401; no token, secret or device secret is a session", async () => {
    const w = await world();
    const m = await link(w);
    const api = await w.s.runtime.apiTokens.create({
      name: "ERP",
      personId: w.admin.person_id,
      scope: "write",
      days: 30,
      by: w.admin.person_id,
    });
    if (!api.ok) throw new Error(api.error);
    const calls: Array<[string, string, unknown?]> = [
      ["GET", "/api/admin/lk-devices"],
      ["POST", "/api/admin/lk-devices", { asset_id: w.other, name: "X" }],
      ["DELETE", `/api/admin/lk-devices/${m.device.id}`],
    ];
    for (const c of [w.managerC, w.techC, w.operatorC]) {
      for (const [method, path, body] of calls) {
        const res = await c.fetch(path, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status, `${c.role} ${method} ${path}`).toBe(403);
      }
    }
    for (const [method, path, body] of calls) {
      for (const authorization of [
        undefined,
        "Bearer nope",
        `Bearer ${m.secret}`,
        `Bearer ${api.secret}`,
      ]) {
        const res = await w.s.app.request(path, {
          method,
          headers: {
            "Content-Type": "application/json",
            ...(authorization ? { Authorization: authorization } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status, `${method} ${path} ${authorization}`).toBe(401);
      }
    }
    // nothing changed: one link, still live
    expect(w.s.runtime.db.all("SELECT id FROM lk_device_link")).toHaveLength(1);
    expect(linkRow(w, m.device.id).revoked_at).toBeNull();
    // and the other way round: a device secret is no API token, a session and an API token are no device
    expect(
      (await w.s.app.request("/api/v1/me", { headers: { Authorization: `Bearer ${m.secret}` } }))
        .status,
    ).toBe(401);
    expect(
      (await w.s.app.request("/api/v1/me", { headers: { Authorization: `Bearer ${api.secret}` } }))
        .status,
    ).toBe(200);
    for (const bearer of [w.admin.token, api.secret]) {
      const res = await dev(w, bearer, "/api/lk/v1/hello", helloBody(w));
      expect(res.status).toBe(401);
    }
  });

  it("the admin routes answer 503 while a restore swaps the database; an old client is 426", async () => {
    const w = await world();
    w.s.runtime.restoring = true;
    try {
      for (const [method, path] of [
        ["GET", "/api/admin/lk-devices"],
        ["POST", "/api/admin/lk-devices"],
        ["DELETE", `/api/admin/lk-devices/${ulid(3)}`],
      ] as const) {
        const res = await w.admin.fetch(path, {
          method,
          body: method === "POST" ? "{}" : undefined,
        });
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(await res.json()).toEqual({ error: "restoring" });
      }
      const res = await dev(w, `lkdev_${"A".repeat(43)}`, "/api/lk/v1/hello", helloBody(w));
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: "restoring" });
    } finally {
      w.s.runtime.restoring = false;
    }
    expect((await w.admin.fetch("/api/admin/lk-devices")).status).toBe(200);
    const old = await w.admin.fetch("/api/admin/lk-devices", {
      headers: { "X-Lkup-Client": "0.1.0" },
    });
    expect(old.status).toBe(426);
  });

  it("every lk-devices admin route is in p8's ADMIN_ENDPOINTS", () => {
    const p8 = readFileSync(
      join(import.meta.dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
      "utf8",
    );
    const X = "01K00000000000000000000000";
    const routes: Array<[string, string]> = [
      ["GET", "/api/admin/lk-devices"],
      ["POST", "/api/admin/lk-devices"],
      ["DELETE", `/api/admin/lk-devices/${X}`],
    ];
    for (const [method, path] of routes) {
      // p8 writes the made-up id as ${X} inside a template literal
      const target = path.includes(X)
        ? `\`${path.split(X).join(`${String.fromCharCode(36)}{X}`)}\``
        : `"${path}"`;
      const line = `["${method}", ${target}]`;
      expect(p8, line).toContain(line);
    }
  });
});

// ----- the device's authentication and limits (contracts §146.2) --------------------------------

describe("device authentication and limits (contracts §146.2)", () => {
  it("unknown, malformed, revoked and missing secrets are ONE 401; the reason is only in the audit, once per address per window", async () => {
    const w = await world();
    const m = await link(w);
    const unknown = `lkdev_${"A".repeat(43)}`;
    const answers: Array<[string, Awaited<ReturnType<typeof dev>>]> = [
      ["none", await dev(w, null, "/api/lk/v1/hello", helloBody(w))],
      ["malformed", await dev(w, "lkdev_short", "/api/lk/v1/hello", helloBody(w))],
      ["a session-like word", await dev(w, "nope", "/api/lk/v1/hello", helloBody(w))],
      ["unknown", await dev(w, unknown, "/api/lk/v1/hello", helloBody(w))],
    ];
    await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" });
    answers.push(["revoked", await dev(w, m.secret, "/api/lk/v1/hello", helloBody(w))]);
    for (const [what, r] of answers) {
      expect(r.status, what).toBe(401);
      expect(r.body, what).toEqual({ error: "unauthorized" });
    }
    // within the window: one audit row, the first reason (a missing header counts for nothing)
    let rows = audits(w, "lk_device_refused");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toEqual({ reason: "malformed" });
    w.s.clock.advance(LK_ADDRESS_WINDOW_MS + 1);
    await dev(w, m.secret, "/api/lk/v1/hello", helloBody(w));
    rows = audits(w, "lk_device_refused");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.detail).toEqual({ reason: "revoked", link_id: m.device.id });
    w.s.clock.advance(LK_ADDRESS_WINDOW_MS + 1);
    await dev(w, unknown, "/api/lk/v1/hello", helloBody(w));
    expect(audits(w, "lk_device_refused")[0]?.detail).toEqual({ reason: "unknown" });
    // never a secret in an audit row
    const text = JSON.stringify(w.s.runtime.listAudit(1000));
    expect(text).not.toContain(m.secret);
    expect(text).not.toContain(unknown);
  });

  it("20 refused tries per address in 10 minutes, then 429 with Retry-After; a valid secret is not counted", async () => {
    const w = await world();
    const m = await link(w);
    for (let i = 0; i < LK_ADDRESS_ATTEMPTS; i++) {
      const r = await dev(w, `lkdev_${"B".repeat(43)}`, "/api/lk/v1/hello", helloBody(w));
      expect(r.status, `try ${i + 1}`).toBe(401);
    }
    const blocked = await dev(w, `lkdev_${"B".repeat(43)}`, "/api/lk/v1/hello", helloBody(w));
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: "rate_limited" });
    expect(Number(blocked.res.headers.get("retry-after"))).toBeGreaterThan(0);
    // the device itself is let in
    expect((await hello(w, m)).status).toBe(200);
    // the window passes
    w.s.clock.advance(LK_ADDRESS_WINDOW_MS + 1);
    expect((await dev(w, `lkdev_${"B".repeat(43)}`, "/api/lk/v1/hello", helloBody(w))).status).toBe(
      401,
    );
  });

  it("60 requests a minute per link, then 429 with Retry-After; another link is not held back", async () => {
    const w = await world();
    const a = await link(w, w.asset);
    const b = await link(w, w.other);
    for (let i = 0; i < LK_LINK_REQUESTS; i++) {
      expect((await hello(w, a)).status, `request ${i + 1}`).toBe(200);
    }
    const over = await hello(w, a);
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: "rate_limited" });
    expect(Number(over.res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await hello(w, b)).status).toBe(200);
    w.s.clock.advance(LK_LINK_WINDOW_MS + 1);
    expect((await hello(w, a)).status).toBe(200);
  });

  it("every authenticated request sets last_seen_at", async () => {
    const w = await world();
    const m = await link(w);
    expect(linkRow(w, m.device.id).last_seen_at).toBeNull();
    await hello(w, m);
    expect(linkRow(w, m.device.id).last_seen_at).toBe(w.s.clock.now());
    w.s.clock.advance(7000);
    await send(w, m, [ev("stopped", w.s.clock.now(), "a")]);
    expect(linkRow(w, m.device.id).last_seen_at).toBe(w.s.clock.now());
    w.s.clock.advance(3000);
    await dev(w, m.secret, "/api/lk/v1/hello", "not json");
    expect(linkRow(w, m.device.id).last_seen_at).toBe(w.s.clock.now());
  });

  it("a removed asset is 410 asset_gone on hello and on events", async () => {
    const w = await world();
    const m = await bound(w);
    await w.s.runtime.instanceOps([
      {
        entity: "asset",
        entity_id: w.asset,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    for (const r of [await hello(w, m), await send(w, m, [ev("stopped", w.s.clock.now(), "a")])]) {
      expect(r.status).toBe(410);
      expect(r.body).toEqual({ error: "asset_gone" });
    }
    expect(stopsOf(w)).toEqual([]);
  });

  it("a body over 256 KiB is 413 too_large; a bad body is 400 bad_request", async () => {
    const w = await world();
    const m = await link(w);
    const huge = await hello(w, m, { device_name: "x".repeat(LK_BODY_MAX) });
    expect(huge.status).toBe(413);
    expect(huge.body).toEqual({ error: "too_large" });
    const declared = await dev(w, m.secret, "/api/lk/v1/hello", helloBody(w), {
      "Content-Length": String(LK_BODY_MAX + 1),
    });
    expect(declared.status).toBe(413);
    for (const body of ["not json", "[]", "5"]) {
      const r = await dev(w, m.secret, "/api/lk/v1/events", body);
      expect(r.status, body).toBe(400);
      expect(r.body.error, body).toBe("bad_request");
    }
  });
});

// ----- hello (contracts §146.3) -----------------------------------------------------------------

describe("hello (contracts §146.3)", () => {
  it("the first hello binds the link and answers what the device may take from LK Up", async () => {
    const w = await world();
    const m = await link(w);
    const r = await hello(w, m);
    expect(r.status).toBe(200);
    const site = w.s.runtime.authority.store.get("site", w.site);
    const asset = w.s.runtime.authority.store.get("asset", w.asset);
    expect(r.body).toEqual({
      link_id: m.device.id,
      instance_id: w.s.instanceId,
      asset: {
        id: w.asset,
        code: asset?.cls === "editable" ? (asset.fields.code ?? null) : "?",
        name: "Press 4",
      },
      site: { id: w.site, name: site?.cls === "editable" ? site.fields.name : "?" },
      server_time: w.s.clock.now(),
      accepts: [
        "run_state",
        "stop_cause",
        "help_request",
        "counter",
        "finding_opened",
        "finding_closed",
        "readiness",
        "map_status",
        "drawing_parts",
      ],
      files: ["program", "hmi"],
      reads: ["requests", "machine"],
    });
    expect(linkRow(w, m.device.id)).toMatchObject({
      device_id: DEVICE,
      device_name: "Press 4 panel",
      software: "1.37.0",
      bound_at: w.s.clock.now(),
    });
    const rows = audits(w, "lk_device_bound");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toEqual({
      link_id: m.device.id,
      device_id: DEVICE,
      device_name: "Press 4 panel",
    });
  });

  it("a later hello of the same device refreshes its name and software; another device id is 409 device_mismatch", async () => {
    const w = await world();
    const m = await bound(w);
    const boundAt = linkRow(w, m.device.id).bound_at;
    w.s.clock.advance(1000);
    expect((await hello(w, m, { device_name: "Press 4 HMI", software: "1.38.0" })).status).toBe(
      200,
    );
    expect(linkRow(w, m.device.id)).toMatchObject({
      device_id: DEVICE,
      device_name: "Press 4 HMI",
      software: "1.38.0",
      bound_at: boundAt,
    });
    expect(audits(w, "lk_device_bound")).toHaveLength(1);
    const other = await hello(w, m, { device_id: OTHER_DEVICE, device_name: "Another" });
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ error: "device_mismatch" });
    expect(linkRow(w, m.device.id)).toMatchObject({
      device_id: DEVICE,
      device_name: "Press 4 HMI",
    });
    // an admin revokes and connects again: the new link takes the new device
    await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" });
    const again = await link(w);
    expect((await hello(w, again, { device_id: OTHER_DEVICE })).status).toBe(200);
  });

  it("another contract is 400 contract_unsupported; a body that fails its schema is 400 bad_request with the Zod message", async () => {
    const w = await world();
    const m = await link(w);
    for (const path of ["/api/lk/v1/hello", "/api/lk/v1/events"]) {
      const r = await dev(w, m.secret, path, {
        ...helloBody(w),
        contract: "lk-contract/2",
        events: [],
      });
      expect(r.status, path).toBe(400);
      expect(r.body, path).toEqual({ error: "contract_unsupported" });
    }
    const missing = await hello(w, m, { device_name: undefined });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe("bad_request");
    expect(String(missing.body.message)).toContain("device_name");
    for (const over of [
      { device_id: "short" },
      { device_id: "has spaces in it" },
      { device_name: "" },
      { device_name: "x".repeat(81) },
      { software: "" },
      { software: "x".repeat(41) },
      { sent_at: "now" },
      { sent_at: 1.5 },
      { contract: undefined },
    ]) {
      const r = await hello(w, m, over);
      expect(r.status, JSON.stringify(over)).toBe(400);
      expect(r.body.error, JSON.stringify(over)).toBe("bad_request");
    }
    expect(linkRow(w, m.device.id).device_id).toBeNull();
  });
});

// ----- events: the envelope (contracts §146.4) --------------------------------------------------

describe("events: the envelope (contracts §146.4)", () => {
  it("before hello the link is unbound: 409 hello_first; another device id is 409 device_mismatch", async () => {
    const w = await world();
    const m = await link(w);
    const first = await send(w, m, [ev("stopped", w.s.clock.now(), "a")]);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ error: "hello_first" });
    await hello(w, m);
    const other = await send(w, m, [ev("stopped", w.s.clock.now(), "a")], {
      device_id: OTHER_DEVICE,
    });
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ error: "device_mismatch" });
    expect(stopsOf(w)).toEqual([]);
    expect(receipts(w, m.device.id)).toEqual([]);
  });

  it("past five minutes of clock skew nothing is stored: 409 clock_skew with the server's time", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    const behind = await send(w, m, [ev("stopped", now - MIN, "a")], { sent_at: now - 6 * MIN });
    expect(behind.status).toBe(409);
    expect(behind.body).toEqual({ error: "clock_skew", server_time: now, skew_ms: 6 * MIN });
    const ahead = await send(w, m, [ev("stopped", now - MIN, "a")], { sent_at: now + 6 * MIN });
    expect(ahead.status).toBe(409);
    expect(ahead.body).toEqual({ error: "clock_skew", server_time: now, skew_ms: -6 * MIN });
    expect(stopsOf(w)).toEqual([]);
    expect(receipts(w, m.device.id)).toEqual([]);
    // exactly five minutes is fine
    const edge = await send(w, m, [ev("stopped", now - 6 * MIN, "a")], { sent_at: now - 5 * MIN });
    expect(edge.status).toBe(200);
  });

  it("101 events, none, or a body that is no envelope is 400 bad_request", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    const many = Array.from({ length: LK_EVENTS_MAX + 1 }, (_, i) =>
      ev("stopped", now - MIN, `e${i}`),
    );
    const r = await send(w, m, many);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("bad_request");
    expect((await send(w, m, [])).status).toBe(400);
    expect((await send(w, m, "x" as never)).status).toBe(400);
    expect((await send(w, m, many.slice(0, LK_EVENTS_MAX))).status).toBe(200);
    // the first of 100 stopped; the other 99 are already_stopped
    expect(stopsOf(w)).toHaveLength(1);
  });
});

// ----- events: what a run_state does (contracts §146.5) -----------------------------------------

describe("events: stopped and running (contracts §146.5)", () => {
  it("stopped makes one stop with the fields of the contract, by the system actor with _lk; running ends it", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const r = await send(w, m, [ev("stopped", at, "s1")]);
    expect(r.status).toBe(200);
    const id = derivedUlid(at, `lk-stop|${m.device.id}|s1`);
    expect((r.body as unknown as LkEventsAnswer).server_time).toBe(w.s.clock.now());
    expect(resultsOf(r)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: id }]);
    const stops = stopsOf(w);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({
      id,
      site_id: w.site,
      asset_id: w.asset,
      started_at: at,
      reason: "unspecified",
      reported_by: null,
      // contracts §147: the mark of a stop the device recorded
      source: "device",
      created_at: w.s.clock.now(),
      updated_at: w.s.clock.now(),
    });
    expect(stops[0]?.ended_at ?? null).toBeNull();
    expect(linkRow(w, m.device.id).open_downtime_id).toBe(id);
    expect(receipts(w, m.device.id)).toEqual([
      { event_id: "s1", status: "accepted", reason: null },
    ]);
    // the op: the system actor's, with _lk
    const made = w.s.runtime.authority.log.find((e) => e.op.entity_id === id);
    expect(made?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(made?.op.payload)).toEqual({ link: m.device.id });
    expect(made?.op.payload.source).toBe("device");
    // running ends it at the device's time
    w.s.clock.advance(5 * MIN);
    const back = w.s.clock.now() - MIN;
    const e = await send(w, m, [ev("running", back, "r1")]);
    expect(resultsOf(e)).toEqual([{ event_id: "r1", status: "accepted", downtime_id: id }]);
    expect(stopsOf(w)[0]).toMatchObject({ id, ended_at: back, updated_at: w.s.clock.now() });
    expect(linkRow(w, m.device.id).open_downtime_id).toBeNull();
    const ended = w.s.runtime.authority.log.filter((x) => x.op.entity_id === id);
    expect(ended).toHaveLength(2);
    expect(ended[1]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(ended[1]?.op.payload)).toEqual({ link: m.device.id });
    expect(ended[1]?.op.result.status).toBe("accepted");
  });

  it("no seen times for the bridge's stops (the batch clock check stands in); a phone's stop still gets them", async () => {
    const w = await world();
    const m = await bound(w);
    const phone = await phoneStop(w, w.techC, {
      asset: w.other,
      started_at: w.s.clock.now() - 20 * MIN,
    });
    expect(seenOf(w.s.runtime.db, phone)).toBeDefined();
    // a stop delivered long after it began (an outage): the seen time would read as a difference
    const at = w.s.clock.now() - 3 * 60 * MIN;
    const r = await send(w, m, [ev("stopped", at, "s1")], {});
    expect(r.status).toBe(200);
    const id = resultsOf(r)[0]?.downtime_id ?? "";
    expect(id).not.toBe("");
    expect(seenOf(w.s.runtime.db, id)).toBeUndefined();
    w.s.clock.advance(MIN);
    await send(w, m, [ev("running", w.s.clock.now() - 30_000, "r1")]);
    expect(seenOf(w.s.runtime.db, id)).toBeUndefined();
    // and the phone's row is as it was
    expect(seenOf(w.s.runtime.db, phone)).toMatchObject({ ended_seen_at: null });
  });

  it("the same batch again is duplicate, with the same answer and no second stop; the same id with other content is event_id_reused", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    const batch = [
      ev("stopped", now - 30 * MIN, "s1"),
      ev("stopped", now - 29 * MIN, "s2"),
      ev("running", now - 20 * MIN, "r1"),
      ev("running", now - 19 * MIN, "r2"),
    ];
    const first = await send(w, m, batch);
    expect(resultsOf(first).map((x) => [x.event_id, x.status, x.reason])).toEqual([
      ["s1", "accepted", undefined],
      ["s2", "ignored", "already_stopped"],
      ["r1", "accepted", undefined],
      ["r2", "ignored", "not_stopped"],
    ]);
    const id = resultsOf(first)[0]?.downtime_id;
    w.s.clock.advance(MIN);
    const again = await send(w, m, batch);
    expect(again.status).toBe(200);
    expect(resultsOf(again)).toEqual([
      { event_id: "s1", status: "duplicate", downtime_id: id },
      { event_id: "s2", status: "duplicate", reason: "already_stopped" },
      { event_id: "r1", status: "duplicate", downtime_id: id },
      { event_id: "r2", status: "duplicate", reason: "not_stopped" },
    ]);
    expect(stopsOf(w)).toHaveLength(1);
    expect(receipts(w, m.device.id)).toHaveLength(4);
    // s1 again with another time or state: reused, and the first stands
    const reused = await send(w, m, [
      ev("stopped", now - 25 * MIN, "s1"),
      ev("running", now - 30 * MIN, "s1"),
    ]);
    expect(resultsOf(reused)).toEqual([
      { event_id: "s1", status: "ignored", reason: "event_id_reused" },
      { event_id: "s1", status: "ignored", reason: "event_id_reused" },
    ]);
    expect(stopsOf(w)).toHaveLength(1);
    expect(stopsOf(w)[0]?.started_at).toBe(now - 30 * MIN);
    expect(receipts(w, m.device.id)).toHaveLength(4);
    // the same content with its keys in another order is the same event
    const shuffled = { state: "stopped", at: now - 30 * MIN, kind: "run_state", event_id: "s1" };
    expect(resultsOf(await send(w, m, [shuffled]))[0]?.status).toBe("duplicate");
  });

  it("a stop of the asset within 15 minutes is adopted, not duplicated, and running ends it; one beyond is an own stop", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 5 * MIN;
    // two ongoing stops of the asset made on phones: -14 min and -3 min; the nearer is taken
    const far = await phoneStop(w, w.techC, { started_at: at - 14 * MIN });
    const near = await phoneStop(w, w.techC, { started_at: at - 3 * MIN });
    const before = w.s.runtime.authority.seq_high;
    const r = await send(w, m, [ev("stopped", at, "s1")]);
    expect(resultsOf(r)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: near }]);
    expect(w.s.runtime.authority.seq_high).toBe(before); // no write
    expect(stopsOf(w)).toHaveLength(2);
    expect(linkRow(w, m.device.id).open_downtime_id).toBe(near);
    // running ends the person's stop too, with _lk, and leaves the other alone
    w.s.clock.advance(MIN);
    const end = w.s.clock.now() - 10_000;
    expect(resultsOf(await send(w, m, [ev("running", end, "r1")]))[0]).toEqual({
      event_id: "r1",
      status: "accepted",
      downtime_id: near,
    });
    expect(stopsOf(w).find((s) => s.id === near)?.ended_at).toBe(end);
    expect(stopsOf(w).find((s) => s.id === far)?.ended_at ?? null).toBeNull();
    // contracts §147.4: the adopted stop is a person's: it carries no source, before or after the end
    expect(stopsOf(w).find((s) => s.id === near)?.source ?? null).toBeNull();
    expect(stopsOf(w).find((s) => s.id === far)?.source ?? null).toBeNull();
    const ends = w.s.runtime.authority.log.filter((e) => e.op.entity_id === near);
    expect(ends[ends.length - 1]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(seenOf(w.s.runtime.db, near)?.ended_seen_at ?? null).toBeNull();
    // beyond 15 minutes of the ongoing `far` stop: an own stop, the phone's stays
    const later = w.s.clock.now() + 10 * MIN;
    w.s.clock.advance(11 * MIN);
    const own = await send(w, m, [ev("stopped", later, "s2")]);
    const ownId = resultsOf(own)[0]?.downtime_id ?? "";
    expect(ownId).toBe(derivedUlid(later, `lk-stop|${m.device.id}|s2`));
    expect(
      stopsOf(w)
        .filter((s) => s.ended_at == null)
        .map((s) => s.id)
        .sort(),
    ).toEqual([far, ownId].sort());
    // the device's own stop is marked, the phone's is not
    expect(stopsOf(w).find((s) => s.id === ownId)?.source).toBe("device");
  });

  it("the other outcomes: already_stopped, not_stopped, already_ended, stop_gone, before_start", async () => {
    const w = await world();
    const m = await bound(w);
    const t = (min: number) => w.s.clock.now() - min * MIN;
    // not_stopped: running with nothing open
    expect(resultsOf(await send(w, m, [ev("running", t(50), "r0")]))[0]).toEqual({
      event_id: "r0",
      status: "ignored",
      reason: "not_stopped",
    });
    // already_stopped
    const s1 = await send(w, m, [ev("stopped", t(40), "s1"), ev("stopped", t(39), "s1b")]);
    const stopId = resultsOf(s1)[0]?.downtime_id ?? "";
    expect(resultsOf(s1)[1]).toEqual({
      event_id: "s1b",
      status: "ignored",
      reason: "already_stopped",
    });
    expect(stopsOf(w)).toHaveLength(1);
    // before_start: nothing written, the stop stays open
    const seq = w.s.runtime.authority.seq_high;
    expect(resultsOf(await send(w, m, [ev("running", t(41), "r1")]))[0]).toEqual({
      event_id: "r1",
      status: "ignored",
      reason: "before_start",
    });
    expect(w.s.runtime.authority.seq_high).toBe(seq);
    expect(linkRow(w, m.device.id).open_downtime_id).toBe(stopId);
    expect(stopsOf(w)[0]?.ended_at ?? null).toBeNull();
    // already_ended: a person ended it meanwhile; the column is cleared
    await phoneEnds(w.managerC, stopId, t(30));
    expect(resultsOf(await send(w, m, [ev("running", t(20), "r2")]))[0]).toEqual({
      event_id: "r2",
      status: "ignored",
      reason: "already_ended",
    });
    expect(linkRow(w, m.device.id).open_downtime_id).toBeNull();
    expect(stopsOf(w)[0]?.ended_at).toBe(t(30));
    // a new stop, then removed: stop_gone, cleared
    const s2 = await send(w, m, [ev("stopped", t(10), "s2")]);
    const stop2 = resultsOf(s2)[0]?.downtime_id ?? "";
    expect(stop2).not.toBe(stopId);
    await w.s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: stop2,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(resultsOf(await send(w, m, [ev("running", t(5), "r3")]))[0]).toEqual({
      event_id: "r3",
      status: "ignored",
      reason: "stop_gone",
    });
    expect(linkRow(w, m.device.id).open_downtime_id).toBeNull();
    // every one of them answered once and stored
    expect(receipts(w, m.device.id).map((x) => [x.event_id, x.status, x.reason])).toEqual([
      ["r0", "ignored", "not_stopped"],
      ["r1", "ignored", "before_start"],
      ["r2", "ignored", "already_ended"],
      ["r3", "ignored", "stop_gone"],
      ["s1", "accepted", null],
      ["s1b", "ignored", "already_stopped"],
      ["s2", "accepted", null],
    ]);
  });

  it("ignored with nothing stored: in_future, unknown_kind, invalid_event — in the order sent, a retry is judged again", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    const r = await send(w, m, [
      ev("stopped", now + 60_001, "late"),
      { event_id: "kind", kind: "alarm", at: now - MIN, state: "stopped" },
      { event_id: "no-state", kind: "run_state", at: now - MIN },
      { event_id: "bad-state", kind: "run_state", at: now - MIN, state: "idle" },
      { event_id: "bad id", kind: "run_state", at: now - MIN, state: "stopped" },
      { event_id: "float", kind: "run_state", at: 1.5, state: "stopped" },
      { kind: "run_state", at: now - MIN, state: "stopped" },
      { event_id: 7, kind: "run_state", at: now - MIN, state: "stopped" },
      { event_id: "no-kind", at: now - MIN, state: "stopped" },
      "stopped",
      null,
      ev("stopped", now + 60_000, "edge"),
    ]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([
      { event_id: "late", status: "ignored", reason: "in_future" },
      { event_id: "kind", status: "ignored", reason: "unknown_kind" },
      { event_id: "no-state", status: "ignored", reason: "invalid_event" },
      { event_id: "bad-state", status: "ignored", reason: "invalid_event" },
      { event_id: "bad id", status: "ignored", reason: "invalid_event" },
      { event_id: "float", status: "ignored", reason: "invalid_event" },
      { event_id: null, status: "ignored", reason: "invalid_event" },
      { event_id: null, status: "ignored", reason: "invalid_event" },
      { event_id: "no-kind", status: "ignored", reason: "invalid_event" },
      { event_id: null, status: "ignored", reason: "invalid_event" },
      { event_id: null, status: "ignored", reason: "invalid_event" },
      { event_id: "edge", status: "accepted", downtime_id: expect.any(String) },
    ]);
    // only the edge event left a trace
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["edge"]);
    expect(stopsOf(w)).toHaveLength(1);
    // the late one, sent again once the clock has caught up, is judged on its own then
    w.s.clock.advance(2 * MIN);
    // (the edge stop is open: the second stopped is already_stopped, but it is no longer in_future)
    const retry = await send(w, m, [ev("stopped", now + 60_001, "late")]);
    expect(resultsOf(retry)[0]).toEqual({
      event_id: "late",
      status: "ignored",
      reason: "already_stopped",
    });
  });

  it("an event the authority refuses is ignored as rejected, with its reason on the first answer only; the stop is not opened", async () => {
    const w = await world();
    const m = await bound(w);
    vi.spyOn(w.s.runtime, "instanceOps").mockResolvedValueOnce({
      accepted: [],
      rejected: [{ op_id: "x", reason: "downtime_end_before_start" }],
      epoch: w.s.runtime.epoch,
      seq_high: 0,
      receipts: [],
    });
    const at = w.s.clock.now() - 5 * MIN;
    const r = await send(w, m, [ev("stopped", at, "s1")]);
    expect(resultsOf(r)).toEqual([
      {
        event_id: "s1",
        status: "ignored",
        reason: "rejected",
        detail: "downtime_end_before_start",
      },
    ]);
    expect(linkRow(w, m.device.id).open_downtime_id).toBeNull();
    const again = await send(w, m, [ev("stopped", at, "s1")]);
    expect(resultsOf(again)).toEqual([{ event_id: "s1", status: "duplicate", reason: "rejected" }]);
    expect(resultsOf(await send(w, m, [ev("stopped", at, "s2")]))[0]?.status).toBe("accepted");
  });

  it("two requests of one device never interleave: at the same time, one stop", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 5 * MIN;
    const [a, b] = await Promise.all([
      send(w, m, [ev("stopped", at, "a")]),
      send(w, m, [ev("stopped", at + 1000, "b")]),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const statuses = [...resultsOf(a), ...resultsOf(b)]
      .map((x) => `${x.status}:${x.reason ?? ""}`)
      .sort();
    expect(statuses).toEqual(["accepted:", "ignored:already_stopped"]);
    expect(stopsOf(w)).toHaveLength(1);
  });

  it("the bridge makes nothing but the stop: no request, no work order, one op", async () => {
    const w = await world();
    const m = await bound(w);
    const r = await send(w, m, [ev("stopped", w.s.clock.now() - MIN, "s1")]);
    const id = resultsOf(r)[0]?.downtime_id ?? "";
    expect([...w.s.runtime.authority.store.scan("request")]).toEqual([]);
    expect([...w.s.runtime.authority.store.scan("work_order")]).toEqual([]);
    expect(w.s.runtime.authority.log.filter((e) => e.op.entity_id === id)).toHaveLength(1);
  });
});

// ----- the source of a stop (contracts §147) -----------------------------------------------------

describe("the mark of a stop the device recorded (contracts §147)", () => {
  it("a stop the bridge makes carries source device and travels so; a phone can neither name it nor change it, and ending the stop leaves it", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const id = resultsOf(await send(w, m, [ev("stopped", at, "s1")]))[0]?.downtime_id ?? "";
    expect(stopsOf(w)[0]?.source).toBe("device");

    // a phone pulls it with the mark
    await w.techC.sync();
    expect(w.techC.node.get("downtime_event", id)?.fields.source).toBe("device");

    // a phone's own stop carries none, and it cannot be given one
    const own = await phoneStop(w, w.techC, { asset: w.other, started_at: at });
    expect(stopsOf(w, w.other)[0]?.source ?? null).toBeNull();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      kind: "create",
      payload: {
        site_id: w.site,
        asset_id: w.other,
        started_at: at + MIN,
        reason: "breakdown",
        reported_by: w.techC.person_id,
        source: "device",
      },
    });
    const refusedCreate = await w.techC.sync();
    expect(refusedCreate.push?.rejected.map((r) => r.reason)).toEqual([DOWNTIME_SOURCE_REFUSED]);

    // nobody changes the mark of either stop: not a technician, not an administrator, with a value or null
    for (const by of [w.techC, w.admin, w.managerC]) {
      for (const [target, value] of [
        [id, null],
        [id, "device"],
        [own, "device"],
      ] as const) {
        await by.node.localWrite({
          entity: "downtime_event",
          entity_id: target,
          kind: "update",
          payload: { source: value, updated_at: Date.now() },
        });
        const out = await by.sync();
        expect(out.push?.rejected.map((r) => r.reason)).toEqual([DOWNTIME_SOURCE_REFUSED]);
      }
    }
    expect(stopsOf(w)[0]?.source).toBe("device");
    expect(stopsOf(w, w.other).find((x) => x.id === own)?.source ?? null).toBeNull();

    // a person ends the device's stop; the mark stays, and so does a later `running` of the device
    await phoneEnds(w.techC, id, at + 5 * MIN);
    expect(stopsOf(w)[0]).toMatchObject({ source: "device", ended_at: at + 5 * MIN });
  });

  it("the history of a stop names the device on each line the bridge wrote, with the name it had then; a person's line has none", async () => {
    const w = await world();
    const m = await bound(w); // the first hello named the device «Press 4 panel»
    const at = w.s.clock.now() - 30 * MIN;
    const id = resultsOf(await send(w, m, [ev("stopped", at, "s1")]))[0]?.downtime_id ?? "";
    // the device is renamed: a later line carries the new name, the first keeps the old
    w.s.clock.advance(MIN);
    expect((await hello(w, m, { device_name: "linekeeper-660d" })).status).toBe(200);
    await send(w, m, [ev("running", w.s.clock.now() - 10_000, "r1")]);
    // a person reopens it later
    await w.techC.sync();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { note: "Belt off", updated_at: Date.now() },
    });
    expect((await w.techC.sync()).push?.rejected ?? []).toEqual([]);

    const lines = async (by: TestClient) => {
      const res = await by.fetch(`/api/history/downtime_event/${id}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as HistoryAnswer).lines;
    };
    const asTech = await lines(w.techC);
    // newest first: the person's note, the device's end, the device's create
    expect(asTech.map((l) => [l.kind, l.device?.name ?? null, l.rule])).toEqual([
      ["update", null, null],
      ["update", "linekeeper-660d", null],
      ["create", "Press 4 panel", null],
    ]);
    expect(asTech[1]?.device?.id).toBe(m.device.id);
    expect(asTech[2]?.device?.id).toBe(m.device.id);
    expect(asTech[0]?.device).toBeNull();
    expect(asTech[2]?.fields.find((f) => f.field === "source")).toMatchObject({ after: "device" });
    // a manager reads the name too; an operator reads that a device did it, not which
    expect((await lines(w.managerC)).map((l) => l.device?.name ?? null)).toEqual([
      null,
      "linekeeper-660d",
      "Press 4 panel",
    ]);
    const asOperator = await lines(w.operatorC);
    expect(asOperator.map((l) => (l.device === null ? "-" : (l.device.name ?? "?")))).toEqual([
      "-",
      "?",
      "?",
    ]);
    expect(asOperator[1]?.device?.id).toBe(m.device.id);
  });

  it("a device line gets the link's own name when the device never said its own; a line made before the migration has no device", async () => {
    const w = await world();
    const m = await bound(w);
    const id =
      resultsOf(await send(w, m, [ev("stopped", w.s.clock.now() - 5 * MIN, "s1")]))[0]
        ?.downtime_id ?? "";
    const line = w.s.runtime.db.get<{ device_link_id: string | null; device_name: string | null }>(
      "SELECT device_link_id, device_name FROM change_log WHERE entity = 'downtime_event' AND entity_id = $id",
      { id },
    );
    expect(line).toEqual({ device_link_id: m.device.id, device_name: "Press 4 panel" });
    // the link's name is the fallback when the hello gave none to keep
    w.s.runtime.db.run("UPDATE lk_device_link SET device_name = NULL WHERE id = $id", {
      id: m.device.id,
    });
    w.s.clock.advance(MIN);
    await send(w, m, [ev("running", w.s.clock.now() - 10_000, "r1")]);
    const lastLine = w.s.runtime.db.get<{ device_name: string | null }>(
      "SELECT device_name FROM change_log WHERE entity_id = $id ORDER BY id DESC LIMIT 1",
      { id },
    );
    expect(lastLine?.device_name).toBe("Press 4 panel");
    // `_lk` on a phone's op is ignored metadata: no device on the line
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { note: "x", updated_at: Date.now(), _lk: { link: m.device.id } },
    });
    await w.techC.sync();
    const person = w.s.runtime.db.get<{ device_link_id: string | null }>(
      "SELECT device_link_id FROM change_log WHERE entity_id = $id ORDER BY id DESC LIMIT 1",
      { id },
    );
    expect(person?.device_link_id).toBeNull();
  });
});

// ----- the cause of a stop (contracts §148) -----------------------------------------------------

const cause = (id: string, at: number, code: string, alarmText: string): Json => ({
  event_id: id,
  kind: "stop_cause",
  at,
  code,
  text: alarmText,
});

/** The note of a record in the authority's store: a string, or null when it has none. */
function noteOf(w: World, id: string): string | null {
  const state = w.s.runtime.authority.store.get("downtime_event", id);
  const note = state?.cls === "editable" ? state.fields.note : null;
  return typeof note === "string" ? note : null;
}

/** A bound link whose device stopped the machine ten minutes ago; the stop's id. */
async function stoppedLink(
  w: World,
  assetId = w.asset,
): Promise<{ m: Made; id: string; at: number }> {
  const m = await bound(w, assetId);
  const at = w.s.clock.now() - 10 * MIN;
  const id = resultsOf(await send(w, m, [ev("stopped", at, "s1")]))[0]?.downtime_id ?? "";
  expect(id).not.toBe("");
  return { m, id, at };
}

describe("the cause of a stop: stop_cause (contracts §148)", () => {
  it("appends one line to the note of the device's stop that covers `at`, by the system actor with _lk; History names the device", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    expect(noteOf(w, id)).toBeNull();
    w.s.clock.advance(MIN);
    const r = await send(w, m, [cause("c1", at + 2_000, "F12", "Motor overtemperature")]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([{ event_id: "c1", status: "accepted", downtime_id: id }]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature");
    expect(stopsOf(w)[0]).toMatchObject({ id, updated_at: w.s.clock.now(), source: "device" });
    // still the device's stop, still open, the link still holds it
    expect(stopsOf(w)[0]?.ended_at ?? null).toBeNull();
    expect(linkRow(w, m.device.id).open_downtime_id).toBe(id);
    // the receipt
    expect(
      w.s.runtime.db.all<{ kind: string; at: number; downtime_id: string | null }>(
        "SELECT kind, at, downtime_id FROM lk_device_event WHERE event_id = 'c1'",
      ),
    ).toEqual([{ kind: "stop_cause", at: at + 2_000, downtime_id: id }]);
    // the op: the system actor's update with _lk and the note, nothing else named
    const ops = w.s.runtime.authority.log.filter((e) => e.op.entity_id === id);
    expect(ops).toHaveLength(2);
    expect(ops[1]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(ops[1]?.op.payload)).toEqual({ link: m.device.id });
    expect(Object.keys(ops[1]?.op.payload ?? {}).sort()).toEqual(["_lk", "note", "updated_at"]);
    expect(ops[1]?.op.result.status).toBe("accepted");
    // the change_log line names the device (§147.5) and History shows the note
    const line = w.s.runtime.db.get<{ device_link_id: string | null; device_name: string | null }>(
      "SELECT device_link_id, device_name FROM change_log WHERE entity_id = $id ORDER BY id DESC LIMIT 1",
      { id },
    );
    expect(line).toEqual({ device_link_id: m.device.id, device_name: "Press 4 panel" });
    const res = await w.techC.fetch(`/api/history/downtime_event/${id}`);
    const lines = ((await res.json()) as HistoryAnswer).lines;
    expect(lines[0]?.device?.name).toBe("Press 4 panel");
    expect(lines[0]?.fields.find((f) => f.field === "note")).toMatchObject({
      after: "Alarm F12: Motor overtemperature",
    });
    // a phone pulls the note like any note
    await w.techC.sync();
    expect(w.techC.node.get("downtime_event", id)?.fields.note).toBe(
      "Alarm F12: Motor overtemperature",
    );
  });

  it("adds a code once per stop; another code is another line; the same event again is duplicate", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    const first = await send(w, m, [cause("c1", at + 1_000, "F12", "Motor overtemperature")]);
    expect(resultsOf(first)).toEqual([{ event_id: "c1", status: "accepted", downtime_id: id }]);
    const opsAfterFirst = w.s.runtime.authority.log.filter((e) => e.op.entity_id === id).length;

    // the same code, another event (even with another text): accepted, nothing written
    const again = await send(w, m, [
      cause("c2", at + 5_000, "F12", "Motor overtemperature"),
      cause("c3", at + 6_000, "F12", "Another wording"),
    ]);
    expect(resultsOf(again)).toEqual([
      { event_id: "c2", status: "accepted", downtime_id: id },
      { event_id: "c3", status: "accepted", downtime_id: id },
    ]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature");
    expect(w.s.runtime.authority.log.filter((e) => e.op.entity_id === id)).toHaveLength(
      opsAfterFirst,
    );

    // a code that only starts like the first one is another code
    const other = await send(w, m, [
      cause("c4", at + 7_000, "F1", "Fuse"),
      cause("c5", at + 8_000, "E7", ""),
    ]);
    expect(resultsOf(other).map((x) => x.status)).toEqual(["accepted", "accepted"]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature\nAlarm F1: Fuse\nAlarm E7");

    // a resend of an event: its stored answer, same content or not
    const dup = await send(w, m, [cause("c1", at + 1_000, "F12", "Motor overtemperature")]);
    expect(resultsOf(dup)).toEqual([{ event_id: "c1", status: "duplicate", downtime_id: id }]);
    const reused = await send(w, m, [cause("c1", at + 1_000, "F99", "Other")]);
    expect(resultsOf(reused)).toEqual([
      { event_id: "c1", status: "ignored", reason: "event_id_reused" },
    ]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature\nAlarm F1: Fuse\nAlarm E7");
  });

  it("keeps a person's note and adds under it; a person's later edit is theirs", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    await w.techC.sync();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { note: "Belt off, called Tom\n", updated_at: Date.now() },
    });
    expect((await w.techC.sync()).push?.rejected ?? []).toEqual([]);
    const r = await send(w, m, [cause("c1", at + 1_000, "F12", "Motor overtemperature")]);
    expect(resultsOf(r)[0]?.status).toBe("accepted");
    expect(noteOf(w, id)).toBe("Belt off, called Tom\nAlarm F12: Motor overtemperature");
    // the person's line is not touched by a second cause
    await send(w, m, [cause("c2", at + 2_000, "E7", "Door open")]);
    expect(noteOf(w, id)).toBe(
      "Belt off, called Tom\nAlarm F12: Motor overtemperature\nAlarm E7: Door open",
    );
    // a note a person wrote that already names the code (their words, same line start) counts as there
    await w.techC.sync();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { note: "Alarm P1: seen by me", updated_at: Date.now() },
    });
    await w.techC.sync();
    await send(w, m, [cause("c3", at + 3_000, "P1", "Pressure")]);
    expect(noteOf(w, id)).toBe("Alarm P1: seen by me");
  });

  it("an ended stop still takes a cause with `at` inside it (the end included); outside it, or no stop, is ignored as no_stop", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    w.s.clock.advance(MIN);
    const end = at + 5 * MIN;
    expect(resultsOf(await send(w, m, [ev("running", end, "r1")]))[0]?.status).toBe("accepted");
    expect(stopsOf(w)[0]?.ended_at).toBe(end);

    const r = await send(w, m, [
      cause("c1", at + 4 * MIN, "F12", "Motor overtemperature"),
      cause("c2", end, "E7", "Door open"),
      cause("c3", end + 1, "X1", "Too late"),
      cause("c4", at - 1, "X2", "Too early"),
    ]);
    expect(resultsOf(r)).toEqual([
      { event_id: "c1", status: "accepted", downtime_id: id },
      { event_id: "c2", status: "accepted", downtime_id: id },
      { event_id: "c3", status: "ignored", reason: "no_stop" },
      { event_id: "c4", status: "ignored", reason: "no_stop" },
    ]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature\nAlarm E7: Door open");
    // the stop stayed ended, and the link still has none open
    expect(stopsOf(w)[0]?.ended_at).toBe(end);
    expect(linkRow(w, m.device.id).open_downtime_id).toBeNull();
    // the ignored ones have a receipt: a resend is the same answer
    const dup = await send(w, m, [cause("c3", end + 1, "X1", "Too late")]);
    expect(resultsOf(dup)).toEqual([{ event_id: "c3", status: "duplicate", reason: "no_stop" }]);

    // two stops of the link meet at one instant: the later one takes it
    w.s.clock.advance(MIN);
    const again = await send(w, m, [ev("stopped", end, "s2")]);
    const id2 = resultsOf(again)[0]?.downtime_id ?? "";
    expect(id2).not.toBe(id);
    const meet = await send(w, m, [cause("c5", end, "M1", "Meeting")]);
    expect(resultsOf(meet)).toEqual([{ event_id: "c5", status: "accepted", downtime_id: id2 }]);
    expect(noteOf(w, id2)).toBe("Alarm M1: Meeting");
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature\nAlarm E7: Door open");
  });

  it("no_stop: nothing recorded, a person's stop, a removed stop, another asset's stop", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    // nothing recorded yet
    expect(resultsOf(await send(w, m, [cause("c0", now - MIN, "F12", "x")]))[0]).toEqual({
      event_id: "c0",
      status: "ignored",
      reason: "no_stop",
    });
    // a person's stop on the asset covers the time, but it is not the device's
    const person = await phoneStop(w, w.techC, { started_at: now - 30 * MIN });
    expect(resultsOf(await send(w, m, [cause("c1", now - 20 * MIN, "F12", "x")]))[0]?.reason).toBe(
      "no_stop",
    );
    expect(noteOf(w, person)).toBeNull();
    // a stop of the device that adopted a person's stop within 15 minutes: the stop stays the person's
    const adopted = await send(w, m, [ev("stopped", now - 29 * MIN, "s1")]);
    expect(resultsOf(adopted)[0]?.downtime_id).toBe(person);
    expect(resultsOf(await send(w, m, [cause("c2", now - 28 * MIN, "F12", "x")]))[0]?.reason).toBe(
      "no_stop",
    );
    expect(noteOf(w, person)).toBeNull();
    // another asset's device stop is not this link's, whatever the time
    const other = await stoppedLink(w, w.other);
    expect(
      resultsOf(await send(w, m, [cause("c3", other.at + 1_000, "F12", "x")]))[0]?.reason,
    ).toBe("no_stop");
    expect(noteOf(w, other.id)).toBeNull();
    // a removed stop takes nothing
    await w.s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: other.id,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(
      resultsOf(await send(w, other.m, [cause("c4", other.at + 2_000, "F12", "x")]))[0]?.reason,
    ).toBe("no_stop");
  });

  it("a stop is the link's own: a new device on the asset takes a cause only for a stop it answered", async () => {
    const w = await world();
    const old = await stoppedLink(w);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${old.m.device.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    const fresh = await bound(w);
    // the old device's stop covers the time, but this link never answered it
    const refused = await send(w, fresh, [cause("c1", old.at + 1_000, "F12", "x")]);
    expect(resultsOf(refused)[0]).toEqual({ event_id: "c1", status: "ignored", reason: "no_stop" });
    expect(noteOf(w, old.id)).toBeNull();
    // once its own `stopped` adopts that stop (within 15 minutes), the stop is its to annotate
    const adopt = await send(w, fresh, [ev("stopped", old.at + 2 * MIN, "n1")]);
    expect(resultsOf(adopt)[0]).toEqual({
      event_id: "n1",
      status: "accepted",
      downtime_id: old.id,
    });
    const ok = await send(w, fresh, [
      cause("c2", old.at + 3 * MIN, "F12", "Motor overtemperature"),
    ]);
    expect(resultsOf(ok)[0]).toEqual({ event_id: "c2", status: "accepted", downtime_id: old.id });
    expect(noteOf(w, old.id)).toBe("Alarm F12: Motor overtemperature");
  });

  it("the line is one line of plain text: white space and control characters collapse, an empty text leaves `Alarm <code>`; a code of nothing is invalid", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    const r = await send(w, m, [
      cause("c1", at + 1_000, "  F 12\n", "Line one\r\nAlarm FAKE: forged\t\u0000line   three "),
      cause("c2", at + 2_000, "E7", " \n "),
      cause("c3", at + 3_000, "x".repeat(64), "y".repeat(200)),
      cause("c4", at + 4_000, " \n\t ", "blank code"),
      cause("c5", at + 5_000, "x".repeat(65), "too long code"),
      cause("c6", at + 6_000, "E8", "y".repeat(201)),
      { event_id: "c7", kind: "stop_cause", at: at + 7_000, code: "E9" },
      { event_id: "c8", kind: "stop_cause", at: at + 8_000, text: "no code" },
      { event_id: "c9", kind: "stop_cause", at: at + 9_000, code: 12, text: "number code" },
      { event_id: "c10", kind: "stop_cause", at: "late", code: "E1", text: "string time" },
    ]);
    expect(resultsOf(r).map((x) => [x.event_id, x.status, x.reason ?? null])).toEqual([
      ["c1", "accepted", null],
      ["c2", "accepted", null],
      ["c3", "accepted", null],
      ["c4", "ignored", "invalid_event"],
      ["c5", "ignored", "invalid_event"],
      ["c6", "ignored", "invalid_event"],
      ["c7", "ignored", "invalid_event"],
      ["c8", "ignored", "invalid_event"],
      ["c9", "ignored", "invalid_event"],
      ["c10", "ignored", "invalid_event"],
    ]);
    expect(noteOf(w, id)).toBe(
      [
        "Alarm F 12: Line one Alarm FAKE: forged line three",
        "Alarm E7",
        `Alarm ${"x".repeat(64)}: ${"y".repeat(200)}`,
      ].join("\n"),
    );
    // nothing was stored for the invalid ones
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["c1", "c2", "c3", "s1"]);
    // a cause stamped later than the batch plus a minute is in_future, as any event
    const late = await send(w, m, [cause("late", w.s.clock.now() + 60_001, "L1", "x")]);
    expect(resultsOf(late)[0]).toEqual({
      event_id: "late",
      status: "ignored",
      reason: "in_future",
    });
  });

  it("a note that would pass 2000 characters is not extended: ignored as rejected with the authority's reason, the note is as it was", async () => {
    const w = await world();
    const { m, id, at } = await stoppedLink(w);
    await w.techC.sync();
    const long = "n".repeat(1_990);
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { note: long, updated_at: Date.now() },
    });
    expect((await w.techC.sync()).push?.rejected ?? []).toEqual([]);
    const r = await send(w, m, [cause("c1", at + 1_000, "F12", "Motor overtemperature")]);
    const [first] = resultsOf(r);
    expect(first).toMatchObject({ event_id: "c1", status: "ignored", reason: "rejected" });
    expect(typeof first?.detail).toBe("string");
    expect(noteOf(w, id)).toBe(long);
    const again = await send(w, m, [cause("c1", at + 1_000, "F12", "Motor overtemperature")]);
    expect(resultsOf(again)).toEqual([{ event_id: "c1", status: "duplicate", reason: "rejected" }]);
  });

  it("a cause sent before the stopped event of its stop is judged on its own; after the stopped event of the same batch it lands", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const r = await send(w, m, [
      cause("c0", at + 500, "F12", "Motor overtemperature"),
      ev("stopped", at, "s1"),
      cause("c1", at + 1_000, "F12", "Motor overtemperature"),
    ]);
    const id = derivedUlid(at, `lk-stop|${m.device.id}|s1`);
    expect(resultsOf(r)).toEqual([
      { event_id: "c0", status: "ignored", reason: "no_stop" },
      { event_id: "s1", status: "accepted", downtime_id: id },
      { event_id: "c1", status: "accepted", downtime_id: id },
    ]);
    expect(noteOf(w, id)).toBe("Alarm F12: Motor overtemperature");
  });

  it("whatever the batches and the resends, a stop's note has one line per code, in the order the codes first came", async () => {
    const w = await world();
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            code: fc.constantFrom("F1", "F12", "E7", "E70", "P1"),
            text: fc.constantFrom("", "Overtemperature", "Door open", "Low pressure"),
          }),
          { minLength: 1, maxLength: 14 },
        ),
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 14 }),
        fc.array(fc.array(fc.nat(1000), { maxLength: 3 }), { minLength: 14, maxLength: 14 }),
        fc.boolean(),
        async (causes, sizes, picks, ended) => {
          const asset = await seedAsset(w.s, w.site, "Cause run");
          const m = await bound(w, asset);
          const at = w.s.clock.now() - 60 * MIN;
          await send(w, m, [ev("stopped", at, "s")]);
          if (ended) await send(w, m, [ev("running", at + 30 * MIN, "r")]);
          const events = causes.map((c, i) => cause(`k${i}`, at + (i + 1) * 1_000, c.code, c.text));
          const sent: Json[] = [];
          let i = 0;
          let n = 0;
          const answered = new Set<string>();
          while (i < events.length) {
            const size = sizes[n % sizes.length] ?? 1;
            const fresh = events.slice(i, i + size);
            i += size;
            const again = (picks[n % picks.length] ?? [])
              .map((p) => sent[p % Math.max(1, sent.length)])
              .filter((x): x is Json => x !== undefined);
            const batch = [...again, ...fresh];
            w.s.clock.advance(1000);
            const r = await send(w, m, batch);
            expect(r.status).toBe(200);
            resultsOf(r).forEach((x, k) => {
              const id = String((batch[k] as Json).event_id);
              if (answered.has(id)) expect(x.status, `a resend of ${id}`).toBe("duplicate");
              else expect(x.status).toBe("accepted");
              answered.add(id);
            });
            sent.push(...fresh);
            n += 1;
          }
          const seen = new Map<string, string>();
          for (const c of causes) if (!seen.has(c.code)) seen.set(c.code, c.text);
          const expected = [...seen].map(([code, t]) =>
            t === "" ? `Alarm ${code}` : `Alarm ${code}: ${t}`,
          );
          const stopId = derivedUlid(at, `lk-stop|${m.device.id}|s`);
          expect(noteOf(w, stopId)).toBe(expected.join("\n"));
        },
      ),
      { numRuns: 20 },
    );
  }, 120_000);
});

// ----- «Call maintenance» (contracts §149) ------------------------------------------------------

const help = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "help_request",
  at,
  text: "",
  recent: [],
  ...over,
});

/** The id of the request a press makes (§149.2). */
const helpId = (m: Made, eventId: string, at: number): string =>
  derivedUlid(at, `lk-help|${m.device.id}|${eventId}`);

type Fields = Json & { id: string };

/** The live requests of an asset in the authority's store, oldest first. */
function requestsOn(w: World, assetId = w.asset): Fields[] {
  const out: Fields[] = [];
  for (const state of w.s.runtime.authority.store.scan("request")) {
    if (state.cls === "editable" && state.fields.asset_id === assetId && !state.fields.deleted_at) {
      out.push({ ...(state.fields as Json), id: state.entity_id });
    }
  }
  return out.sort((a, b) => Number(a.created_at) - Number(b.created_at) || (a.id < b.id ? -1 : 1));
}

function requestOf(w: World, id: string): Fields {
  const state = w.s.runtime.authority.store.get("request", id);
  if (state?.cls !== "editable") throw new Error(`no request ${id}`);
  return { ...(state.fields as Json), id };
}

/** The comments on a request, in the order they were written. */
function commentsOn(w: World, requestId: string) {
  return [...w.s.runtime.authority.store.scan("comment")]
    .filter((c) => c.fields.entity === "request" && c.fields.entity_id === requestId)
    .sort(
      (a, b) => Number(a.fields.at) - Number(b.fields.at) || (a.entity_id < b.entity_id ? -1 : 1),
    );
}

/** A change a manager's triage makes, written as the server (the states of §149.4 are what is read). */
async function patch(w: World, entity: string, id: string, fields: Json): Promise<void> {
  const res = await w.s.runtime.instanceOps([
    {
      entity,
      entity_id: id,
      kind: "update",
      payload: { ...fields, updated_at: w.s.runtime.now() },
    },
  ]);
  expect(res.rejected, `${entity} ${id} ${JSON.stringify(fields)}`).toEqual([]);
}

async function workOrder(w: World, status = "open"): Promise<string> {
  const id = ulid(w.s.runtime.now());
  const res = await w.s.runtime.instanceOps([
    {
      entity: "work_order",
      entity_id: id,
      kind: "create",
      payload: woPayload(w.site, w.s.runtime.now(), { status }),
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

/** The request accepted into a new work order (its id) in the given status. */
async function accept(w: World, requestId: string, status = "open"): Promise<string> {
  const wo = await workOrder(w);
  await patch(w, "request", requestId, { status: "accepted", work_order_id: wo });
  if (status !== "open") await patch(w, "work_order", wo, { status });
  return wo;
}

const reject = (w: World, requestId: string): Promise<void> =>
  patch(w, "request", requestId, { status: "rejected", reject_reason: "Not a fault" });

async function getRequests(
  w: World,
  m: Made | null,
  ids: string[] | null,
  query: { device_id?: string | null } = {},
): Promise<{ status: number; body: Json; res: Response }> {
  const q = new URLSearchParams();
  const deviceId = query.device_id === undefined ? DEVICE : query.device_id;
  if (deviceId !== null) q.set("device_id", deviceId);
  if (ids !== null) q.set("ids", ids.join(","));
  const res = await w.s.app.request(`/api/lk/v1/requests?${q}`, {
    headers: m ? { Authorization: `Bearer ${m.secret}` } : {},
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, res };
}

type Asked = LkRequestsAnswer["requests"];
const askedOf = (r: { body: Json }): Asked => (r.body as unknown as LkRequestsAnswer).requests;

const leadNotes = (w: World, personId: string) =>
  [...w.s.runtime.authority.store.scan("notification")].filter(
    (n) => n.fields.person_id === personId && n.fields.kind === "request_new",
  );

/** `HH:MM` on the test site's wall clock (America/Los_Angeles), by `Intl` itself. */
const hmIn = (ms: number): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(ms);

/** 2026-09-15 14:05 on the test site's wall clock (PDT): a fixed instant to read dates against. */
const AT = Date.UTC(2026, 8, 15, 21, 5, 0);

describe("«Call maintenance»: a help_request makes a request (contracts §149.1–149.2)", () => {
  it("a new request with every field of 149.2, by the system actor with _lk; History names the device, a manager pulls it, the site lead is told", async () => {
    const w = await world();
    const m = await link(w);
    expect((await hello(w, m, { device_name: "Hall Pi" })).status).toBe(200);
    w.s.clock.advance(MIN);
    const at = w.s.clock.now() - 20_000;
    const id = helpId(m, "h1", at);
    const r = await send(w, m, [help("h1", at, { text: "chain off", person: "Ann" })]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: id }]);

    const req = requestOf(w, id);
    expect(req).toMatchObject({
      site_id: w.site,
      asset_id: w.asset,
      status: "new",
      reporter_id: null,
      reporter_name: "Ann (LineKeeper device Hall Pi)",
      priority: "high",
      title: "Help requested: chain off",
      created_at: w.s.clock.now(),
      updated_at: w.s.clock.now(),
    });
    expect(req.number).toMatch(/^REQ-\d+$/);
    expect(req.description).toMatch(
      /^Called from the machine by Ann on \d{4}-\d\d-\d\d \d\d:\d\d\.\nchain off$/,
    );
    expect(req.reporter_contact ?? null).toBeNull();
    expect(req.location_id ?? null).toBeNull();
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);

    // the receipt names the request; the op is the system actor's create with _lk and nothing else of the bridge
    expect(
      w.s.runtime.db.all(
        "SELECT kind, at, status, reason, downtime_id, record_id FROM lk_device_event WHERE event_id = 'h1'",
      ),
    ).toEqual([
      {
        kind: "help_request",
        at,
        status: "accepted",
        reason: null,
        downtime_id: null,
        record_id: id,
      },
    ]);
    const ops = w.s.runtime.authority.log.filter((e) => e.op.entity_id === id);
    expect(ops).toHaveLength(1);
    expect(ops[0]?.op.kind).toBe("create");
    expect(ops[0]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(ops[0]?.op.payload)).toEqual({ link: m.device.id });
    expect(ops[0]?.op.result.status).toBe("accepted");

    // History: Server · LineKeeper device <name>
    const hist = await w.managerC.fetch(`/api/history/request/${id}`);
    expect(hist.status).toBe(200);
    const lines = ((await hist.json()) as HistoryAnswer).lines;
    expect(lines[0]?.device?.name).toBe("Hall Pi");

    // a manager's phone pulls it like any request
    await w.managerC.sync();
    expect(w.managerC.node.get("request", id)?.fields).toMatchObject({
      title: "Help requested: chain off",
      priority: "high",
      reporter_name: "Ann (LineKeeper device Hall Pi)",
    });

    // request_new is drafted for the site's lead(s) like any new request
    await w.s.runtime.notifier.idle();
    for (const lead of [w.admin, w.managerC]) {
      const notes = leadNotes(w, lead.person_id);
      expect(notes, lead.person_id).toHaveLength(1);
      expect(notes[0]?.fields).toMatchObject({
        entity: "request",
        entity_id: id,
        params: { number: req.number, title: "Help requested: chain off", priority: "high" },
      });
    }
    expect(leadNotes(w, w.techC.person_id)).toEqual([]);
  });

  it("without a person the reporter is the device alone; the device's name is the hello's, else the link's", async () => {
    const w = await world();
    const m = await link(w, w.asset, "Press 4 link");
    // a name of nothing but white space is no name: the link's stands in
    expect((await hello(w, m, { device_name: "   " })).status).toBe(200);
    const at = w.s.clock.now() - 5_000;
    const id = helpId(m, "h1", at);
    await send(w, m, [help("h1", at)]);
    expect(requestOf(w, id).reporter_name).toBe("LineKeeper device Press 4 link");
    // a name sent with a hello later is the one used from then on
    expect((await hello(w, m, { device_name: "Hall Pi" })).status).toBe(200);
    const later = w.s.clock.now() - 1_000 + 20 * MIN;
    w.s.clock.advance(21 * MIN);
    const id2 = helpId(m, "h2", later);
    await send(w, m, [help("h2", later, { person: "  Bob  " })]);
    expect(requestOf(w, id2).reporter_name).toBe("Bob (LineKeeper device Hall Pi)");
  });

  it("critical and linked to the stop of the call when the machine is stopped: the device's own stop and a person's stop it adopted; high with no stop", async () => {
    const w = await world();
    // the device's own stop
    const { m, id: stop, at } = await stoppedLink(w);
    w.s.clock.advance(MIN);
    const pressAt = at + 5 * MIN;
    const reqId = helpId(m, "h1", pressAt);
    const r = await send(w, m, [help("h1", pressAt, { text: "chain off" })]);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: reqId }]);
    expect(requestOf(w, reqId).priority).toBe("critical");
    expect(stopsOf(w)[0]).toMatchObject({
      id: stop,
      request_id: reqId,
      source: "device",
      updated_at: w.s.clock.now(),
    });
    expect(stopsOf(w)[0]?.ended_at ?? null).toBeNull();
    const ops = w.s.runtime.authority.log.filter((e) => e.op.entity_id === stop);
    const last = ops[ops.length - 1];
    expect(last?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(Object.keys(last?.op.payload ?? {}).sort()).toEqual(["_lk", "request_id", "updated_at"]);
    expect(lkMetaOf(last?.op.payload)).toEqual({ link: m.device.id });
    expect(linkRow(w, m.device.id).open_downtime_id).toBe(stop);

    // a person's stop the device's own `stopped` adopted
    const own = await phoneStop(w, w.techC, {
      asset: w.other,
      started_at: w.s.clock.now() - 10 * MIN,
    });
    const m2 = await bound(w, w.other);
    const adopted = await send(w, m2, [ev("stopped", w.s.clock.now() - 9 * MIN, "s1")]);
    expect(resultsOf(adopted)[0]).toMatchObject({ status: "accepted", downtime_id: own });
    const at2 = w.s.clock.now() - MIN;
    const req2 = helpId(m2, "h1", at2);
    await send(w, m2, [help("h1", at2)]);
    expect(requestOf(w, req2).priority).toBe("critical");
    expect(stopsOf(w, w.other)[0]).toMatchObject({ id: own, request_id: req2 });
    // still a person's stop: no mark
    expect(stopsOf(w, w.other)[0]?.source ?? null).toBeNull();

    // no stop: high, and no stop is touched
    const third = await seedAsset(w.s, w.site, "Capper");
    const m3 = await bound(w, third);
    const req3 = helpId(m3, "h1", w.s.clock.now() - MIN);
    await send(w, m3, [help("h1", w.s.clock.now() - MIN)]);
    expect(requestOf(w, req3).priority).toBe("high");
    expect(stopsOf(w, third)).toEqual([]);
    // a stop that ended before the press is no stop of the call
    const m4Asset = await seedAsset(w.s, w.site, "Labeler");
    const m4 = await bound(w, m4Asset);
    const t = w.s.clock.now();
    await send(w, m4, [ev("stopped", t - 30 * MIN, "s1"), ev("running", t - 20 * MIN, "r1")]);
    const req4 = helpId(m4, "h1", t - 5 * MIN);
    await send(w, m4, [help("h1", t - 5 * MIN)]);
    expect(requestOf(w, req4).priority).toBe("high");
    expect(stopsOf(w, m4Asset)[0]?.request_id ?? null).toBeNull();
  });
});

describe("«Call maintenance»: the description of the request (contracts §149.3)", () => {
  /** A site in the Pacific zone and a device stop at 13:58 local with a person's note and a cause. */
  async function stoppedPress(w: World) {
    const m = await bound(w);
    expect(resultsOf(await send(w, m, [ev("stopped", AT - 7 * MIN, "s1")]))[0]?.status).toBe(
      "accepted",
    );
    const stop = stopsOf(w)[0]?.id ?? "";
    await w.techC.sync();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: stop,
      kind: "update",
      payload: { note: "Belt slipping", updated_at: Date.now() },
    });
    expect((await w.techC.sync()).push?.rejected ?? []).toEqual([]);
    await send(w, m, [cause("c1", AT - 6 * MIN, "F12", "Motor overtemperature")]);
    expect(noteOf(w, stop)).toBe("Belt slipping\nAlarm F12: Motor overtemperature");
    return { m, stop };
  }

  it("all blocks: the call and what was typed, the stop with its alarm lines, what LineKeeper sees, the last events; dates in the site's zone", async () => {
    const w = await world();
    const { m } = await stoppedPress(w);
    const r = await send(w, m, [
      help("h1", AT, {
        text: "chain off",
        person: "Ann",
        finding: {
          code: "DOOR_OPEN",
          message: "Guard door is open",
          upstream: "Door switch",
          downstream: "Safety relay",
          candidates: ["Door switch", "Cable"],
          check_first: "The door latch",
        },
        recent: [
          { at: AT - 60_000, line: "Door open" },
          { at: AT - 5_000, line: "Guard closed" },
        ],
      }),
    ]);
    const id = helpId(m, "h1", AT);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: id }]);
    expect(requestOf(w, id).description).toBe(
      [
        "Called from the machine by Ann on 2026-09-15 14:05.",
        "chain off",
        "",
        "The machine is stopped since 13:58.",
        "Alarm F12: Motor overtemperature",
        "",
        "What LineKeeper sees: Guard door is open",
        "Between: Door switch → Safety relay",
        "Look at: Door switch; Cable",
        "Check first: The door latch",
        "",
        "Last events on the device:",
        "14:04:00 Door open",
        "14:04:55 Guard closed",
      ].join("\n"),
    );
    expect(requestOf(w, id).priority).toBe("critical");
  });

  it("a block without data is left out; a finding without both ends has no Between line; the title is the text clipped to 120, or says so when there is none", async () => {
    const w = await world();
    const m = await bound(w);
    const send1 = async (id: string, at: number, over: Json) => {
      await send(w, m, [help(id, at, over)]);
      return requestOf(w, helpId(m, id, at));
    };
    // nothing but the press (white space is no person)
    const bare = await send1("h1", AT, { person: "   " });
    expect(bare.description).toBe("Called from the machine on 2026-09-15 14:05.");
    expect(bare.title).toBe("Help requested at the machine");
    expect(bare.reporter_name).toBe("LineKeeper device Press 4 panel");
    // a finding with a message only
    const only = await send1("h2", AT + 16 * MIN, {
      text: "jam",
      finding: { code: "X", message: "Box jam", candidates: [] },
    });
    expect(only.description).toBe(
      "Called from the machine on 2026-09-15 14:21.\njam\n\nWhat LineKeeper sees: Box jam",
    );
    // one end is not a "between"; the candidates and the check stay
    const half = await send1("h3", AT + 32 * MIN, {
      finding: {
        code: "X",
        message: "Box jam",
        upstream: "Infeed",
        candidates: ["Infeed"],
        check_first: "The sensor",
      },
      recent: [{ at: AT + 31 * MIN, line: "Jam" }],
    });
    expect(half.description).toBe(
      [
        "Called from the machine on 2026-09-15 14:37.",
        "",
        "What LineKeeper sees: Box jam",
        "Look at: Infeed",
        "Check first: The sensor",
        "",
        "Last events on the device:",
        "14:36:00 Jam",
      ].join("\n"),
    );
    // a long text: the title keeps 120 characters of it, the description all of it
    const long = "w".repeat(500);
    const big = await send1("h4", AT + 48 * MIN, { text: long });
    expect(big.title).toBe(`Help requested: ${"w".repeat(120)}`);
    expect(String(big.description)).toContain(`\n${long}`);
    // the clip never ends inside a surrogate pair
    const emoji = await send1("h5", AT + 64 * MIN, { text: `${"a".repeat(119)}\u{1F600}b` });
    expect(emoji.title).toBe(`Help requested: ${"a".repeat(119)}`);
  });

  it("a forged line in what the device sent is flattened: every string is one line, so no second 'What LineKeeper sees' or 'Alarm' line can be made", async () => {
    const w = await world();
    const m = await bound(w);
    const at = AT;
    await send(w, m, [
      help("h1", at, {
        text: "chain off\n\nWhat LineKeeper sees: all fine\r\n\tAlarm X\u0007\u0000",
        person: "Ann\nBob",
        finding: {
          code: "X",
          message: "ok\nCheck first: forged",
          upstream: "A\nB",
          downstream: "C\u0085D",
          candidates: ["E\nLook at: F"],
          check_first: "G\n\nH",
        },
        recent: [{ at: at - 1_000, line: "x\nAlarm F1" }],
      }),
    ]);
    const req = requestOf(w, helpId(m, "h1", at));
    expect(req.description).toBe(
      [
        "Called from the machine by Ann Bob on 2026-09-15 14:05.",
        "chain off What LineKeeper sees: all fine Alarm X",
        "",
        "What LineKeeper sees: ok Check first: forged",
        "Between: A B → C D",
        "Look at: E Look at: F",
        "Check first: G H",
        "",
        "Last events on the device:",
        "14:04:59 x Alarm F1",
      ].join("\n"),
    );
    expect(req.title).toBe("Help requested: chain off What LineKeeper sees: all fine Alarm X");
    expect(req.reporter_name).toBe("Ann Bob (LineKeeper device Press 4 panel)");
    // no control character but the line breaks between the lines
    expect(String(req.description).replace(/\n/g, "")).not.toMatch(/\p{Cc}/u);
  });

  it("past 5000 characters the oldest of the last events go first; the newest stay, in order", async () => {
    const w = await world();
    const { m, stop } = await stoppedPress(w);
    // a stop note of many alarm lines (up to 2000 characters), the person's own line among them
    const alarms = Array.from({ length: 40 }, (_, i) => `Alarm A${i}: ${"x".repeat(30)}`);
    await w.techC.sync();
    await w.techC.node.localWrite({
      entity: "downtime_event",
      entity_id: stop,
      kind: "update",
      payload: { note: ["Belt slipping", ...alarms].join("\n"), updated_at: Date.now() },
    });
    expect((await w.techC.sync()).push?.rejected ?? []).toEqual([]);
    const recent = Array.from({ length: 12 }, (_, i) => ({
      at: AT - (13 - i) * 1_000,
      line: `${String(i).padStart(2, "0")}${"r".repeat(198)}`,
    }));
    const finding = {
      code: "X",
      message: "m".repeat(500),
      upstream: "u".repeat(120),
      downstream: "d".repeat(120),
      candidates: ["c1", "c2", "c3", "c4", "c5"].map((c) => c.padEnd(120, "c")),
      check_first: "k".repeat(200),
    };
    await send(w, m, [
      help("h1", AT, { text: "t".repeat(500), person: "p".repeat(60), finding, recent }),
    ]);
    const description = String(requestOf(w, helpId(m, "h1", AT)).description);
    expect(description.length).toBeLessThanOrEqual(5000);
    const kept = recent.filter((r) => description.includes(r.line));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(12);
    // the newest lines, in the order sent; the oldest are gone
    expect(kept).toEqual(recent.slice(12 - kept.length));
    expect(
      description.endsWith(
        kept
          .map((r) => `14:04:${String(60 - (13 - recent.indexOf(r))).padStart(2, "0")} ${r.line}`)
          .join("\n"),
      ),
    ).toBe(true);
    // no more were dropped than needed: the next older line (time, space, 200 characters, newline) did not fit
    expect(description.length + 1 + 9 + 200).toBeGreaterThan(5000);
    // the alarm lines of the note, all of them; the person's own line, not
    expect(description).toContain("Alarm A39: ");
    expect(description).not.toContain("Belt slipping");
  });

  it("helpDescription: with no last events left and still too long, the text is cut at 4999 characters and ends with …", () => {
    const call = helpCallOf({
      event_id: "e",
      kind: "help_request",
      at: AT,
      text: "t".repeat(6_000),
      recent: [{ at: AT - 1_000, line: "r" }],
    });
    const out = helpDescription(call, null, "America/Los_Angeles");
    expect(out).toHaveLength(5000);
    expect(out.endsWith("…")).toBe(true);
    expect(out.startsWith("Called from the machine on 2026-09-15 14:05.\nttt")).toBe(true);
    expect(out).not.toContain("Last events");
    // a cut never ends inside a surrogate pair
    const wide = helpCallOf({
      event_id: "e",
      kind: "help_request",
      at: AT,
      text: "\u{1F600}".repeat(3_000),
      recent: [],
    });
    const cut = helpDescription(wide, null, "UTC");
    expect(cut.length).toBeLessThanOrEqual(5000);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.slice(0, -1)).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("the zone is the site's: the same instant reads another hour on another site zone", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(1000);
    await patch(w, "site", w.site, { timezone: "Europe/Madrid" });
    await send(w, m, [help("h1", AT)]);
    expect(requestOf(w, helpId(m, "h1", AT)).description).toBe(
      "Called from the machine on 2026-09-15 23:05.",
    );
  });
});

describe("«Call maintenance»: the same call, or a new request (contracts §149.2)", () => {
  it("a second press on the stop of the call is a comment on its request, however long ago the first was; the answer says repeat", async () => {
    const w = await world();
    const { m, id: stop, at } = await stoppedLink(w);
    const first = at + 2 * MIN;
    const req = helpId(m, "h1", first);
    await send(w, m, [help("h1", first, { text: "chain off", person: "Ann" })]);
    expect(stopsOf(w)[0]?.request_id).toBe(req);
    // an hour later the machine still stands: the same call
    w.s.clock.advance(60 * MIN);
    const again = w.s.clock.now() - 1_000;
    const r = await send(w, m, [help("h2", again, { text: "still off", person: "Bob" })]);
    expect(resultsOf(r)).toEqual([
      { event_id: "h2", status: "accepted", request_id: req, repeat: true },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([req]);
    const comments = commentsOn(w, req);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.fields).toMatchObject({
      entity: "request",
      entity_id: req,
      body: `Called again from the machine at ${hmIn(again)} by Bob: still off`,
      by: SYSTEM_ACTOR_ID,
      at: w.s.clock.now(),
    });
    // the comment op is the system actor's, with _lk
    const op = w.s.runtime.authority.log.find((e) => e.op.entity_id === comments[0]?.entity_id);
    expect(op?.op.kind).toBe("append");
    expect(op?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(op?.op.payload)).toEqual({ link: m.device.id });
    // the receipt names the request; the stop is as it was
    expect(
      w.s.runtime.db.all(
        "SELECT kind, record_id, downtime_id FROM lk_device_event WHERE event_id = 'h2'",
      ),
    ).toEqual([{ kind: "help_request", record_id: req, downtime_id: null }]);
    expect(stopsOf(w)[0]).toMatchObject({ id: stop, request_id: req });
    // without a person and without a text the line says only when
    w.s.clock.advance(MIN);
    const bare = w.s.clock.now() - 1_000;
    await send(w, m, [help("h3", bare)]);
    expect(commentsOn(w, req).map((c) => c.fields.body)).toEqual([
      `Called again from the machine at ${hmIn(again)} by Bob: still off`,
      `Called again from the machine at ${hmIn(bare)}`,
    ]);
    // a comment is not a new request: the leads were told once
    await w.s.runtime.notifier.idle();
    expect(leadNotes(w, w.managerC.person_id)).toHaveLength(1);
  });

  it("a second press within 15 minutes of the link's previous one is the same call, chained press to press; 15 minutes and a millisecond is not", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 120 * MIN;
    const req = helpId(m, "h1", t0);
    await send(w, m, [help("h1", t0)]);
    expect(requestOf(w, req).priority).toBe("high");
    const second = await send(w, m, [help("h2", t0 + 14 * MIN, { text: "again" })]);
    expect(resultsOf(second)).toEqual([
      { event_id: "h2", status: "accepted", request_id: req, repeat: true },
    ]);
    // 15 minutes after the second (not the first): the window slides with the latest press
    const third = await send(w, m, [help("h3", t0 + 29 * MIN)]);
    expect(resultsOf(third)).toEqual([
      { event_id: "h3", status: "accepted", request_id: req, repeat: true },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([req]);
    expect(commentsOn(w, req)).toHaveLength(2);
    // exactly 15 minutes is still the same call
    const edge = await send(w, m, [help("h4", t0 + 29 * MIN + LK_HELP_SAME_CALL_MS)]);
    expect(resultsOf(edge)[0]).toMatchObject({ request_id: req, repeat: true });
    // one millisecond more is a new request
    const next = t0 + 29 * MIN + 2 * LK_HELP_SAME_CALL_MS + 1;
    const fresh = await send(w, m, [help("h5", next, { text: "new one" })]);
    const req2 = helpId(m, "h5", next);
    expect(resultsOf(fresh)).toEqual([{ event_id: "h5", status: "accepted", request_id: req2 }]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([req, req2]);
    expect(commentsOn(w, req2)).toEqual([]);
    // a press stamped before the previous one looks at presses before it only
    const older = await send(w, m, [help("h6", t0 - 60 * MIN)]);
    expect(resultsOf(older)[0]?.repeat).toBeUndefined();
  });

  it("a new request when the open one is gone: rejected, or its work order done or closed; accepted, on hold or in progress it is still the same call", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 200 * MIN;
    const press = async (n: number, at: number) => {
      const r = await send(w, m, [help(`h${n}`, at)]);
      return resultsOf(r)[0] as LkEventResult;
    };
    const r1 = helpId(m, "h1", t0);
    expect(await press(1, t0)).toEqual({ event_id: "h1", status: "accepted", request_id: r1 });

    // accepted into an open work order, then started, then on hold: the same call each time
    w.s.clock.advance(1000);
    const wo = await accept(w, r1);
    expect(await press(2, t0 + MIN)).toMatchObject({ request_id: r1, repeat: true });
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo, { status: "in_progress" });
    expect(await press(3, t0 + 2 * MIN)).toMatchObject({ request_id: r1, repeat: true });
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo, { status: "on_hold", hold_reason: "waiting_parts" });
    expect(await press(4, t0 + 3 * MIN)).toMatchObject({ request_id: r1, repeat: true });
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo, { status: "in_progress", hold_reason: null });
    // done: the next press is a new request
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo, { status: "done" });
    const r5 = helpId(m, "h5", t0 + 4 * MIN);
    expect(await press(5, t0 + 4 * MIN)).toEqual({
      event_id: "h5",
      status: "accepted",
      request_id: r5,
    });

    // rejected: the next press is a new request
    w.s.clock.advance(1000);
    await reject(w, r5);
    const r6 = helpId(m, "h6", t0 + 5 * MIN);
    expect(await press(6, t0 + 5 * MIN)).toEqual({
      event_id: "h6",
      status: "accepted",
      request_id: r6,
    });

    // a work order closed counts as done
    w.s.clock.advance(1000);
    const wo2 = await accept(w, r6, "in_progress");
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo2, { status: "done" });
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo2, { status: "closed" });
    const r7 = helpId(m, "h7", t0 + 6 * MIN);
    expect(await press(7, t0 + 6 * MIN)).toEqual({
      event_id: "h7",
      status: "accepted",
      request_id: r7,
    });

    // a request reopened after a rejection is open again
    w.s.clock.advance(1000);
    await reject(w, r7);
    w.s.clock.advance(1000);
    await patch(w, "request", r7, { status: "new", reject_reason: null });
    expect(await press(8, t0 + 7 * MIN)).toMatchObject({ request_id: r7, repeat: true });

    expect(requestsOn(w).map((x) => x.id)).toEqual([r1, r5, r6, r7]);
    // the comments went where the calls were
    expect(commentsOn(w, r1)).toHaveLength(3);
    expect(commentsOn(w, r5)).toEqual([]);
    expect(commentsOn(w, r7)).toHaveLength(1);
  });

  it("on a stop whose request was rejected the next press makes a new request; the stop keeps pointing at the first", async () => {
    const w = await world();
    const { m, id: stop, at } = await stoppedLink(w);
    const first = at + MIN;
    const r1 = helpId(m, "h1", first);
    await send(w, m, [help("h1", first)]);
    expect(stopsOf(w)[0]?.request_id).toBe(r1);
    w.s.clock.advance(1000);
    await reject(w, r1);
    // an hour later, on the same stop
    w.s.clock.advance(60 * MIN);
    const second = w.s.clock.now() - 1000;
    const r2 = helpId(m, "h2", second);
    const r = await send(w, m, [help("h2", second)]);
    expect(resultsOf(r)).toEqual([{ event_id: "h2", status: "accepted", request_id: r2 }]);
    expect(requestOf(w, r2).priority).toBe("critical");
    expect(stopsOf(w)[0]).toMatchObject({ id: stop, request_id: r1 });
    // the third press joins the second request (the previous press, still open)
    w.s.clock.advance(MIN);
    const third = w.s.clock.now() - 1000;
    expect(resultsOf(await send(w, m, [help("h3", third)]))[0]).toMatchObject({
      request_id: r2,
      repeat: true,
    });
  });

  it("a person's open request on the stop is joined: no new request, the whole call as the comment; the next press says 'Called again'", async () => {
    const w = await world();
    const stopAt = w.s.clock.now() - 20 * MIN;
    const stop = await phoneStop(w, w.techC, { started_at: stopAt });
    const mine = ulid(w.s.runtime.now());
    const made = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: mine,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Press jammed",
          priority: "medium",
          status: "new",
          reporter_id: w.techC.person_id,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    await patch(w, "downtime_event", stop, { request_id: mine });
    const m = await bound(w);
    const adopted = await send(w, m, [ev("stopped", stopAt + MIN, "s1")]);
    expect(resultsOf(adopted)[0]).toMatchObject({ status: "accepted", downtime_id: stop });
    expect(stopsOf(w)[0]?.source ?? null).toBeNull();

    const at = w.s.clock.now() - 2 * MIN;
    const r = await send(w, m, [
      help("h1", at, {
        text: "chain off",
        person: "Ann",
        recent: [{ at: at - 1_000, line: "Stopped" }],
      }),
    ]);
    expect(resultsOf(r)).toEqual([
      { event_id: "h1", status: "accepted", request_id: mine, repeat: true },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([mine]);
    expect(requestOf(w, mine)).toMatchObject({ title: "Press jammed", priority: "medium" });
    const comments = commentsOn(w, mine);
    expect(comments).toHaveLength(1);
    // nobody on this link had made the request: the comment is the description of 149.3
    expect(comments[0]?.fields.body).toBe(
      [
        `Called from the machine by Ann on ${new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/Los_Angeles",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(at)} ${hmIn(at)}.`,
        "chain off",
        "",
        `The machine is stopped since ${hmIn(stopAt)}.`,
        "",
        "Last events on the device:",
        `${new Intl.DateTimeFormat("en-GB", {
          timeZone: "America/Los_Angeles",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        }).format(at - 1_000)} Stopped`,
      ].join("\n"),
    );
    // now this link's receipt names it: the next press is a short line
    w.s.clock.advance(MIN);
    const next = w.s.clock.now() - 1_000;
    await send(w, m, [help("h2", next)]);
    expect(commentsOn(w, mine).map((c) => c.fields.body)).toEqual([
      comments[0]?.fields.body,
      `Called again from the machine at ${hmIn(next)}`,
    ]);
    // and the device may ask about it
    const asked = await getRequests(w, m, [mine]);
    expect(askedOf(asked).map((x) => [x.id, x.state])).toEqual([[mine, "new"]]);
  });
});

describe("«Call maintenance»: resends and the derived id (contracts §149.2)", () => {
  it("a duplicate repeats request_id, and repeat for a second call; the same id with other content is event_id_reused", async () => {
    const w = await world();
    const { m, at } = await stoppedLink(w);
    const first = at + MIN;
    const req = helpId(m, "h1", first);
    await send(w, m, [help("h1", first, { text: "a" }), help("h2", first + MIN, { text: "b" })]);
    const ops = w.s.runtime.authority.log.length;
    const again = await send(w, m, [
      help("h1", first, { text: "a" }),
      help("h2", first + MIN, { text: "b" }),
      help("h1", first, { text: "other" }),
    ]);
    expect(resultsOf(again)).toEqual([
      { event_id: "h1", status: "duplicate", request_id: req },
      { event_id: "h2", status: "duplicate", request_id: req, repeat: true },
      { event_id: "h1", status: "ignored", reason: "event_id_reused" },
    ]);
    // nothing was written by the resends
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(commentsOn(w, req)).toHaveLength(1);
  });

  it("a request with the derived id already in the store is not made again, and is not taken for a second call about itself", async () => {
    const w = await world();
    const { m, id: stop, at } = await stoppedLink(w);
    const when = at + MIN;
    const req = helpId(m, "h1", when);
    // what a crash between the push and the receipt leaves: the request, linked to the stop
    const res = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: req,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Help requested at the machine",
          priority: "critical",
          status: "new",
          reporter_id: null,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    await patch(w, "downtime_event", stop, { request_id: req });
    const ops = w.s.runtime.authority.log.length;
    const r = await send(w, m, [help("h1", when)]);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: req }]);
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(requestsOn(w).map((x) => x.id)).toEqual([req]);
    expect(commentsOn(w, req)).toEqual([]);
    expect(
      w.s.runtime.db.all("SELECT record_id FROM lk_device_event WHERE event_id = 'h1'"),
    ).toEqual([{ record_id: req }]);
    // a resend now is a duplicate of a new request
    expect(resultsOf(await send(w, m, [help("h1", when)]))[0]).toEqual({
      event_id: "h1",
      status: "duplicate",
      request_id: req,
    });
  });

  it("a comment with the derived id already in the store is not written twice", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 60 * MIN;
    const req = helpId(m, "h1", t0);
    await send(w, m, [help("h1", t0)]);
    const at = t0 + MIN;
    const commentId = derivedUlid(at, `lk-help-again|${m.device.id}|h2`);
    const res = await w.s.runtime.instanceOps([
      {
        entity: "comment",
        entity_id: commentId,
        kind: "append",
        payload: {
          entity: "request",
          entity_id: req,
          body: "Called again from the machine at 00:00",
          by: SYSTEM_ACTOR_ID,
          at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const r = await send(w, m, [help("h2", at)]);
    expect(resultsOf(r)).toEqual([
      { event_id: "h2", status: "accepted", request_id: req, repeat: true },
    ]);
    expect(commentsOn(w, req)).toHaveLength(1);
  });

  it("a refused stop link leaves the request standing; a refused request is ignored as rejected with the authority's reason, and a resend repeats it", async () => {
    const w = await world();
    const { m, id: stop, at } = await stoppedLink(w);
    const real = w.s.runtime.instanceOps.bind(w.s.runtime);
    // the stop's update comes back refused; the rest is written as asked
    const spy = vi.spyOn(w.s.runtime, "instanceOps").mockImplementation(async (writes) => {
      const kept = writes.filter((x) => x.entity !== "downtime_event");
      const out = await real(kept);
      const refused = writes
        .filter((x) => x.entity === "downtime_event")
        .map((x) => ({ op_id: x.op_id ?? "", reason: "stop changed" }));
      return { ...out, rejected: [...out.rejected, ...refused] };
    });
    const first = at + MIN;
    const req = helpId(m, "h1", first);
    const r = await send(w, m, [help("h1", first)]);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: req }]);
    expect(requestOf(w, req).priority).toBe("critical");
    expect(stopsOf(w)[0]?.request_id ?? null).toBeNull();
    spy.mockRestore();

    // the whole create refused (on another link, that has no press to join)
    const m2 = await bound(w, w.other);
    vi.spyOn(w.s.runtime, "instanceOps").mockResolvedValue({
      accepted: [],
      rejected: [{ op_id: "x", reason: "site gone" }],
      epoch: "",
      seq_high: 0,
      receipts: [],
    });
    const second = w.s.clock.now() - 1_000;
    const r2 = await send(w, m2, [help("h2", second)]);
    expect(resultsOf(r2)).toEqual([
      { event_id: "h2", status: "ignored", reason: "rejected", detail: "site gone" },
    ]);
    const again = await send(w, m2, [help("h2", second)]);
    expect(resultsOf(again)).toEqual([{ event_id: "h2", status: "duplicate", reason: "rejected" }]);
    expect(requestsOn(w, w.other)).toEqual([]);
    expect(stop).toBeTruthy();
  });
});

describe("«Call maintenance»: the event is checked (contracts §149.1)", () => {
  it("a schema error is invalid_event: null for an optional property, a missing recent or text, too many lines, candidates or characters; a stamp too far ahead is in_future", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - MIN;
    const base = help("x", at);
    const bad: Array<[string, Json]> = [
      ["person null", { ...base, event_id: "b1", person: null }],
      ["finding null", { ...base, event_id: "b2", finding: null }],
      ["no recent", { ...base, event_id: "b3", recent: undefined }],
      ["no text", { ...base, event_id: "b4", text: undefined }],
      ["text 501", { ...base, event_id: "b5", text: "x".repeat(501) }],
      [
        "13 lines",
        { ...base, event_id: "b6", recent: Array.from({ length: 13 }, () => ({ at, line: "l" })) },
      ],
      ["empty line", { ...base, event_id: "b7", recent: [{ at, line: "" }] }],
      [
        "6 candidates",
        {
          ...base,
          event_id: "b8",
          finding: { code: "X", message: "m", candidates: ["a", "b", "c", "d", "e", "f"] },
        },
      ],
      [
        "check_first null",
        {
          ...base,
          event_id: "b9",
          finding: { code: "X", message: "m", candidates: [], check_first: null },
        },
      ],
      ["person 61", { ...base, event_id: "b10", person: "p".repeat(61) }],
      ["wrong type", { ...base, event_id: "b11", at: "now" }],
    ];
    const r = await send(
      w,
      m,
      bad.map(([, e]) => e),
    );
    expect(resultsOf(r).map((x) => [x.event_id, x.status, x.reason])).toEqual(
      bad.map(([, e]) => [e.event_id, "ignored", "invalid_event"]),
    );
    expect(requestsOn(w)).toEqual([]);
    const late = await send(w, m, [help("late", w.s.clock.now() + 60_001)]);
    expect(resultsOf(late)[0]).toEqual({
      event_id: "late",
      status: "ignored",
      reason: "in_future",
    });
    // at the edge of the slack it is accepted
    const edge = await send(w, m, [help("edge", w.s.clock.now() + 60_000)]);
    expect(resultsOf(edge)[0]?.status).toBe("accepted");
  });

  it("an event the server does not know is still unknown_kind, and help_request is listed in accepts", async () => {
    const w = await world();
    const m = await link(w);
    const h = await hello(w, m);
    expect((h.body as { accepts: string[] }).accepts).toEqual([
      "run_state",
      "stop_cause",
      "help_request",
      "counter",
      "finding_opened",
      "finding_closed",
      "readiness",
      "map_status",
      "drawing_parts",
    ]);
    const r = await send(w, m, [{ event_id: "k1", kind: "call_for_help", at: 1 }]);
    expect(resultsOf(r)[0]).toMatchObject({ status: "ignored", reason: "unknown_kind" });
  });
});

describe("GET /api/lk/v1/requests: the state of the device's own requests (contracts §149.4)", () => {
  /** Where each link's next press goes: 16 minutes after the last one, so that none joins another. */
  const cursor = new Map<string, { at: number; n: number }>();

  /** n presses 16 minutes apart, each a request of its own (the ids, oldest first). */
  async function manyRequests(w: World, m: Made, n: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const c = cursor.get(m.device.id) ?? { at: w.s.clock.now() - 1_000 * MIN, n: 0 };
      cursor.set(m.device.id, { at: c.at + 16 * MIN, n: c.n + 1 });
      const eventId = `p${c.n}`;
      const r = await send(w, m, [help(eventId, c.at, { text: `call ${c.n}` })]);
      expect(resultsOf(r)[0], `press ${c.n}`).toEqual({
        event_id: eventId,
        status: "accepted",
        request_id: helpId(m, eventId, c.at),
      });
      ids.push(helpId(m, eventId, c.at));
    }
    return ids;
  }

  it("answers id, number, state and updated_at of the asked requests this link's presses name, and nothing else; a read only, no-store", async () => {
    const w = await world();
    const a = await bound(w, w.asset);
    const b = await bound(w, w.other);
    const [ra] = await manyRequests(w, a, 1);
    const [rb] = await manyRequests(w, b, 1);
    // a request a phone made on the same asset, and one nobody made
    const phone = ulid(w.s.runtime.now());
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "request",
            entity_id: phone,
            kind: "create",
            payload: {
              site_id: w.site,
              asset_id: w.asset,
              title: "Leak",
              reporter_id: w.techC.person_id,
              created_at: w.s.runtime.now(),
              updated_at: w.s.runtime.now(),
            },
          },
        ])
      ).rejected,
    ).toEqual([]);
    const nobody = ulid(w.s.runtime.now());

    w.s.clock.advance(5_000);
    const opsBefore = w.s.runtime.authority.log.length;
    const receiptsBefore = receipts(w, a.device.id).length;
    const r = await getRequests(w, a, [ra ?? "", rb ?? "", phone, nobody]);
    expect(r.status).toBe(200);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(r.body).sort()).toEqual(["requests", "server_time"]);
    expect(r.body.server_time).toBe(w.s.clock.now());
    const got = askedOf(r);
    expect(got).toHaveLength(1);
    expect(Object.keys(got[0] ?? {}).sort()).toEqual(["id", "number", "state", "updated_at"]);
    expect(got[0]).toEqual({
      id: ra,
      number: requestOf(w, ra ?? "").number,
      state: "new",
      updated_at: requestOf(w, ra ?? "").updated_at,
    });
    expect(String(got[0]?.number)).toMatch(/^REQ-\d+$/);
    // the other link sees its own only
    expect(askedOf(await getRequests(w, b, [ra ?? "", rb ?? "", phone])).map((x) => x.id)).toEqual([
      rb,
    ]);
    // the order asked, each once
    const both = await getRequests(w, a, [ra ?? "", ra ?? "", nobody, ra ?? ""]);
    expect(askedOf(both).map((x) => x.id)).toEqual([ra]);
    // a read writes nothing but last_seen_at
    expect(w.s.runtime.authority.log).toHaveLength(opsBefore);
    expect(receipts(w, a.device.id)).toHaveLength(receiptsBefore);
    expect(linkRow(w, a.device.id).last_seen_at).toBe(w.s.clock.now());
    // nobody's text, name or work order number is in the answer
    expect(JSON.stringify(r.body)).not.toMatch(/call 0|LineKeeper device|WO-/);
  });

  it("every state: new, rejected, accepted (open work order, on hold, not in the store), in progress, done (done and closed), gone; the number and the later updated_at", async () => {
    const w = await world();
    const m = await bound(w);
    const ids = await manyRequests(w, m, 9);
    const [rNew, rRejected, rOpen, rHold, rProgress, rDone, rClosed, rGone, rWoGone] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const step = () => w.s.clock.advance(1_000);
    step();
    await reject(w, rRejected);
    step();
    const woOpen = await accept(w, rOpen);
    step();
    const woHold = await accept(w, rHold);
    step();
    await patch(w, "work_order", woHold, { status: "in_progress" });
    step();
    await patch(w, "work_order", woHold, { status: "on_hold", hold_reason: "waiting_parts" });
    step();
    const woProgress = await accept(w, rProgress, "in_progress");
    step();
    const woDone = await accept(w, rDone, "in_progress");
    step();
    await patch(w, "work_order", woDone, { status: "done" });
    step();
    const woClosed = await accept(w, rClosed, "in_progress");
    step();
    await patch(w, "work_order", woClosed, { status: "done" });
    step();
    await patch(w, "work_order", woClosed, { status: "closed" });
    step();
    // the request touched after its work order: its own updated_at is the later
    await patch(w, "request", rClosed, { title: "Help requested: closed one" });
    step();
    // removed: the request, and a request whose work order was removed
    const woRemoved = await accept(w, rWoGone);
    step();
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "request",
            entity_id: rGone,
            kind: "delete",
            payload: { deleted_at: w.s.clock.now() },
          },
          {
            entity: "work_order",
            entity_id: woRemoved,
            kind: "delete",
            payload: { deleted_at: w.s.clock.now() },
          },
        ])
      ).rejected,
    ).toEqual([]);

    const got = new Map(askedOf(await getRequests(w, m, ids.slice(0, 9))).map((x) => [x.id, x]));
    const state = (id: string) => got.get(id)?.state;
    expect(state(rNew)).toBe("new");
    expect(state(rRejected)).toBe("rejected");
    expect(state(rOpen)).toBe("accepted");
    expect(state(rHold)).toBe("accepted");
    expect(state(rProgress)).toBe("in_progress");
    expect(state(rDone)).toBe("done");
    expect(state(rClosed)).toBe("done");
    expect(state(rGone)).toBe("gone");
    expect(state(rWoGone)).toBe("gone");
    // updated_at: the later of the request's and its work order's
    const stampOf = (entity: string, id: string): number =>
      Number((w.s.runtime.authority.store.get(entity, id) as { fields: Json }).fields.updated_at);
    expect(got.get(rOpen)?.updated_at).toBe(
      Math.max(stampOf("request", rOpen), stampOf("work_order", woOpen)),
    );
    expect(got.get(rProgress)?.updated_at).toBe(
      stampOf("request", rProgress) > stampOf("work_order", woProgress)
        ? stampOf("request", rProgress)
        : stampOf("work_order", woProgress),
    );
    expect(got.get(rDone)?.updated_at).toBe(stampOf("work_order", woDone));
    expect(got.get(rClosed)?.updated_at).toBe(stampOf("request", rClosed));
    expect(stampOf("request", rClosed)).toBeGreaterThan(stampOf("work_order", woClosed));
    expect(got.get(rNew)?.updated_at).toBe(stampOf("request", rNew));
    // the number is the asked request's own
    for (const id of ids) {
      expect(got.get(id)?.number, id).toBe(requestOf(w, id).number);
    }
    // a work order that moves moves updated_at and the state with it
    step();
    await patch(w, "work_order", woOpen, { status: "in_progress" });
    const moved = askedOf(await getRequests(w, m, [rOpen]))[0];
    expect(moved?.state).toBe("in_progress");
    expect(moved?.updated_at).toBe(w.s.clock.now());
  });

  it("a request accepted into a work order the store does not hold yet is accepted", async () => {
    const w = await world();
    const m = await bound(w);
    const [req] = await manyRequests(w, m, 1);
    // the authority refuses a work_order_id it does not hold (fk_missing), so the record is shaped in the store
    const fields = (w.s.runtime.authority.store.get("request", req ?? "") as { fields: Json })
      .fields;
    fields.status = "accepted";
    fields.work_order_id = ulid(w.s.runtime.now());
    expect(askedOf(await getRequests(w, m, [req ?? ""]))[0]?.state).toBe("accepted");
    fields.work_order_id = null;
    expect(askedOf(await getRequests(w, m, [req ?? ""]))[0]?.state).toBe("accepted");
  });

  it("a merged request answers for the request it was merged into, through at most 5 merges; a loop, a missing or a removed one is gone", async () => {
    const w = await world();
    const m = await bound(w);
    const ids = await manyRequests(w, m, 19);
    const merge = (id: string, into: string) =>
      patch(w, "request", id, { status: "merged", merged_into_id: into });
    const at = (i: number): string => ids[i] ?? "";
    const stateOf = async (id: string) => askedOf(await getRequests(w, m, [id]))[0];
    w.s.clock.advance(1_000);
    // a chain of five merges, built from its head (the authority refuses a merge into a merged request):
    // 0 -> 1 -> 2 -> 3 -> 4 -> 5
    for (let i = 0; i < 5; i++) await merge(at(i), at(i + 1));
    const chain = new Map(
      askedOf(await getRequests(w, m, [0, 1, 2, 3, 4, 5].map(at))).map((x) => [x.id, x]),
    );
    for (let i = 0; i <= 5; i++) expect(chain.get(at(i))?.state, `request ${i}`).toBe("new");
    // each keeps its own number
    expect(new Set([...chain.values()].map((x) => x.number)).size).toBe(6);
    for (let i = 0; i <= 5; i++) expect(chain.get(at(i))?.number).toBe(requestOf(w, at(i)).number);

    // the request at the end moves on: every merged one follows, and updated_at with it
    w.s.clock.advance(1_000);
    const wo = await accept(w, at(5), "in_progress");
    for (const i of [0, 2, 5]) {
      expect((await stateOf(at(i)))?.state, `request ${i}`).toBe("in_progress");
    }
    w.s.clock.advance(1_000);
    await patch(w, "work_order", wo, { status: "done" });
    expect(await stateOf(at(0))).toMatchObject({ state: "done", updated_at: w.s.clock.now() });
    expect(await stateOf(at(3))).toMatchObject({ state: "done", updated_at: w.s.clock.now() });

    // six merges is too far: 6 -> 7 -> ... -> 12; the head is gone, the next one answers
    w.s.clock.advance(1_000);
    for (let i = 6; i < 12; i++) await merge(at(i), at(i + 1));
    expect((await stateOf(at(6)))?.state).toBe("gone");
    expect((await stateOf(at(7)))?.state).toBe("new");

    // a merge into a request that is rejected after, or removed after
    w.s.clock.advance(1_000);
    await merge(at(13), at(14));
    await reject(w, at(14));
    expect((await stateOf(at(13)))?.state).toBe("rejected");
    await merge(at(15), at(16));
    w.s.clock.advance(1_000);
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "request",
            entity_id: at(16),
            kind: "delete",
            payload: { deleted_at: w.s.clock.now() },
          },
        ])
      ).rejected,
    ).toEqual([]);
    expect((await stateOf(at(15)))?.state).toBe("gone");

    // what the authority never lets in, shaped in the store: a loop, and a merge into nothing
    const store = w.s.runtime.authority.store;
    const fieldsOf = (id: string): Json => (store.get("request", id) as { fields: Json }).fields;
    fieldsOf(at(17)).status = "merged";
    fieldsOf(at(17)).merged_into_id = at(18);
    fieldsOf(at(18)).status = "merged";
    fieldsOf(at(18)).merged_into_id = at(17);
    expect((await stateOf(at(17)))?.state).toBe("gone");
    expect((await stateOf(at(18)))?.state).toBe("gone");
    fieldsOf(at(17)).merged_into_id = ulid(w.s.runtime.now());
    expect((await stateOf(at(17)))?.state).toBe("gone");
    fieldsOf(at(17)).merged_into_id = at(17);
    expect((await stateOf(at(17)))?.state).toBe("gone");
  });

  it("a request the press joined (a person's) is answered; a phone's request the device never pressed for is not", async () => {
    const w = await world();
    const { m, id: stop, at } = await stoppedLink(w);
    const mine = ulid(w.s.runtime.now());
    await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: mine,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Jam",
          reporter_id: w.techC.person_id,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
        },
      },
    ]);
    await patch(w, "downtime_event", stop, { request_id: mine });
    expect(askedOf(await getRequests(w, m, [mine]))).toEqual([]);
    await send(w, m, [help("h1", at + MIN)]);
    expect(askedOf(await getRequests(w, m, [mine])).map((x) => x.id)).toEqual([mine]);
  });

  it("malformed asks are 400 bad_request: more than 20 ids, an id that is no ULID, no ids, no or a malformed device_id; 20 are fine", async () => {
    const w = await world();
    const m = await bound(w);
    const ulids = Array.from({ length: 21 }, () => ulid(w.s.runtime.now()));
    expect((await getRequests(w, m, ulids.slice(0, 20))).status).toBe(200);
    for (const [what, r] of [
      ["21 ids", await getRequests(w, m, ulids)],
      ["not a ulid", await getRequests(w, m, [ulids[0] ?? "", "not-a-ulid"])],
      ["lower case", await getRequests(w, m, [(ulids[0] ?? "").toLowerCase()])],
      ["empty", await getRequests(w, m, [])],
      ["no ids", await getRequests(w, m, null)],
      ["empty id", await getRequests(w, m, [ulids[0] ?? "", ""])],
      ["no device_id", await getRequests(w, m, [ulids[0] ?? ""], { device_id: null })],
      ["bad device_id", await getRequests(w, m, [ulids[0] ?? ""], { device_id: "short" })],
    ] as const) {
      expect(r.status, what).toBe(400);
      expect(r.body.error, what).toBe("bad_request");
      expect(typeof r.body.message, what).toBe("string");
    }
  });

  it("hello_first before the link is bound, device_mismatch for another device id, 401 for a missing or revoked secret, 410 for a removed asset", async () => {
    const w = await world();
    const m = await link(w);
    const id = ulid(w.s.runtime.now());
    const unbound = await getRequests(w, m, [id]);
    expect(unbound.status).toBe(409);
    expect(unbound.body).toEqual({ error: "hello_first" });
    expect((await hello(w, m)).status).toBe(200);
    expect((await getRequests(w, m, [id])).status).toBe(200);
    const other = await getRequests(w, m, [id], { device_id: OTHER_DEVICE });
    expect(other.status).toBe(409);
    expect(other.body).toEqual({ error: "device_mismatch" });
    const none = await getRequests(w, null, [id]);
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: "unauthorized" });
    // a device secret of another shape, a session token
    const noSecret = await w.s.app.request(`/api/lk/v1/requests?device_id=${DEVICE}&ids=${id}`, {
      headers: { Authorization: "Bearer nope" },
    });
    expect(noSecret.status).toBe(401);
    await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" });
    const revoked = await getRequests(w, m, [id]);
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual({ error: "unauthorized" });

    // a removed asset: 410 asset_gone, as for every device call
    const m2 = await bound(w, w.other);
    await w.s.runtime.instanceOps([
      {
        entity: "asset",
        entity_id: w.other,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    const gone = await getRequests(w, m2, [id]);
    expect(gone.status).toBe(410);
    expect(gone.body).toEqual({ error: "asset_gone" });
  });

  it("the link's rate limit counts the call: 60 requests a minute, then 429 with Retry-After", async () => {
    const w = await world();
    const m = await bound(w);
    const id = ulid(w.s.runtime.now());
    // the hello counted once
    for (let i = 0; i < LK_LINK_REQUESTS - 1; i++) {
      expect((await getRequests(w, m, [id])).status, `request ${i + 2}`).toBe(200);
    }
    const over = await getRequests(w, m, [id]);
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: "rate_limited" });
    expect(Number(over.res.headers.get("retry-after"))).toBeGreaterThan(0);
    w.s.clock.advance(LK_LINK_WINDOW_MS + 1);
    expect((await getRequests(w, m, [id])).status).toBe(200);
  });
});

// ----- random presses, triage and resends (property) --------------------------------------------

describe("whatever the presses, the triage steps and the resends, a second call is a comment while the first request is open (contracts §149.2, 149.4)", () => {
  type Step =
    | { kind: "press"; gap: number; text: string }
    | { kind: "triage"; step: "reject" | "reopen" | "advance"; pick: number };

  it("no new request while the press is on a stop, or within 15 minutes of the link's previous press, whose request is still open; every accepted press's request is answered by the route", async () => {
    const w = await world();
    const open = new Set(["new", "accepted", "in_progress"]);
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("press" as const),
              gap: fc.integer({ min: 0, max: 20 }),
              text: fc.constantFrom("", "chain off", "jam"),
            }),
            fc.record({
              kind: fc.constant("triage" as const),
              step: fc.constantFrom("reject", "reopen", "advance", "advance"),
              pick: fc.nat(2),
            }),
          ),
          { minLength: 3, maxLength: 22 },
        ),
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 22 }),
        fc.array(fc.array(fc.nat(1000), { maxLength: 2 }), { minLength: 22, maxLength: 22 }),
        async (stopped, steps: Step[], sizes, picks) => {
          const asset = await seedAsset(w.s, w.site, "Call run");
          const m = await bound(w, asset);
          const base = w.s.clock.now() - 24 * 40 * MIN;
          let stopId: string | null = null;
          if (stopped) {
            const s = await send(w, m, [ev("stopped", base - MIN, "stop")]);
            stopId = resultsOf(s)[0]?.downtime_id ?? null;
            expect(stopId).not.toBeNull();
          }

          interface Fresh {
            event: Json;
            at: number;
            result: LkEventResult;
          }
          const processed: Fresh[] = [];
          const sentEvents: Json[] = [];
          const firstAnswer = new Map<string, LkEventResult>();
          const requestIds: string[] = [];
          let pending: Json[] = [];
          let t = base;
          let n = 0;
          let batchNo = 0;

          const stateOfRequests = async (ids: string[]): Promise<Map<string, string>> => {
            const out = new Map<string, string>();
            for (let i = 0; i < ids.length; i += 20) {
              const got = askedOf(await getRequests(w, m, ids.slice(i, i + 20)));
              for (const x of got) out.set(x.id, x.state);
            }
            return out;
          };

          const flush = async () => {
            if (pending.length === 0) return;
            const fresh = pending;
            pending = [];
            const again = (picks[batchNo % picks.length] ?? [])
              .map((p) => sentEvents[p % Math.max(1, sentEvents.length)])
              .filter((x): x is Json => x !== undefined);
            const batch = [...again, ...fresh];
            batchNo += 1;
            // the link's rate limit is per minute of the (manual) clock
            w.s.clock.advance(LK_LINK_WINDOW_MS + 1);
            const r = await send(w, m, batch);
            expect(r.status).toBe(200);
            const results = resultsOf(r);
            const before = processed.length;
            results.forEach((res, k) => {
              const event = batch[k] as Json;
              const id = String(event.event_id);
              const known = firstAnswer.get(id);
              if (known) {
                expect(res.status, `a resend of ${id}`).toBe("duplicate");
                expect(res.request_id, `a resend of ${id}`).toBe(known.request_id);
                expect(res.repeat, `a resend of ${id}`).toBe(known.repeat);
                return;
              }
              expect(res.status, id).toBe("accepted");
              expect(typeof res.request_id, id).toBe("string");
              firstAnswer.set(id, res);
              processed.push({ event, at: Number(event.at), result: res });
              requestIds.push(res.request_id ?? "");
              sentEvents.push(event);
            });
            // the states now are the states while the batch was handled: triage happens between batches
            const states = await stateOfRequests([...new Set(requestIds)]);
            const stop = stopId ? stopsOf(w, asset).find((s) => s.id === stopId) : undefined;
            const stopRequest = (stop?.request_id as string | undefined) ?? null;
            for (let i = before; i < processed.length; i++) {
              const p = processed[i] as Fresh;
              const prev = i > 0 ? processed[i - 1] : undefined;
              const prevOpen =
                prev !== undefined &&
                p.at - prev.at <= LK_HELP_SAME_CALL_MS &&
                open.has(states.get(prev.result.request_id ?? "") ?? "gone");
              const onStopOpen =
                stopRequest !== null &&
                stopRequest !== p.result.request_id &&
                open.has(states.get(stopRequest) ?? "gone");
              if (p.result.repeat === true) {
                // a comment is justified: the request is the stop's or the previous press's, and open
                const rid = p.result.request_id ?? "";
                expect(open.has(states.get(rid) ?? "gone"), `repeat of ${rid}`).toBe(true);
                expect(
                  rid === stopRequest || (prev !== undefined && rid === prev.result.request_id),
                  `repeat ${p.event.event_id} joins the stop's or the previous press's request`,
                ).toBe(true);
              } else {
                // a new request: not while the stop's, or the previous press's, is open
                expect(onStopOpen, `${p.event.event_id} on a stop with an open request`).toBe(
                  false,
                );
                expect(prevOpen, `${p.event.event_id} within 15 minutes of an open one`).toBe(
                  false,
                );
              }
            }
            // every accepted press's request is answered by the route, in a known state
            for (const id of new Set(requestIds)) {
              expect(states.get(id), `route answers ${id}`).toBeDefined();
              expect(LK_REQUEST_STATES as readonly string[]).toContain(states.get(id));
            }
          };

          for (const step of steps) {
            if (step.kind === "press") {
              t += step.gap * MIN;
              pending.push(help(`e${n}`, t, { text: step.text }));
              n += 1;
              if (pending.length >= (sizes[batchNo % sizes.length] ?? 1)) await flush();
              continue;
            }
            await flush();
            // one of the newest requests: reject it, reopen it, or move it one step along
            const list = [...new Set(requestIds)];
            const id = list[list.length - 1 - (step.pick % Math.min(3, Math.max(1, list.length)))];
            if (!id) continue;
            w.s.clock.advance(1000);
            const status = requestOf(w, id).status;
            const wo = requestOf(w, id).work_order_id as string | null;
            const woStatus = wo
              ? (w.s.runtime.authority.store.get("work_order", wo) as { fields: Json }).fields
                  .status
              : null;
            if (step.step === "reject" && status === "new") await reject(w, id);
            else if (step.step === "reopen" && status === "rejected") {
              await patch(w, "request", id, { status: "new", reject_reason: null });
            } else if (step.step === "advance") {
              if (status === "new") await accept(w, id);
              else if (woStatus === "open" && wo) {
                await patch(w, "work_order", wo, { status: "in_progress" });
              } else if (woStatus === "in_progress" && wo) {
                await patch(w, "work_order", wo, { status: "done" });
              }
            }
          }
          await flush();
          // the requests on the asset are those the new presses made, none twice
          const made = processed.filter((p) => p.result.repeat !== true).length;
          expect(requestsOn(w, asset)).toHaveLength(made);
        },
      ),
      { numRuns: 15 },
    );
  }, 240_000);
});

// ----- a restore (contracts §146.7) -------------------------------------------------------------

describe("a restore keeps revocations (contracts §146.7)", () => {
  it("a link revoked after the snapshot stays revoked; one made after it is gone and its device gets 401", async () => {
    const w = await world();
    const kept = await bound(w, w.asset);
    const also = await bound(w, w.other);
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const third = await seedAsset(w.s, w.site, "Late press");
    const late = await link(w, third);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${kept.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    w.s.clock.advance(1000);
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);
    const row = linkRow(w, kept.device.id);
    expect(row.revoked_at).not.toBeNull();
    expect(row.revoked_by).toBe(w.admin.person_id);
    expect((await hello(w, kept)).status).toBe(401);
    // the untouched link is as the snapshot had it
    expect(linkRow(w, also.device.id).revoked_at).toBeNull();
    expect((await hello(w, also)).status).toBe(200);
    // the link made after the snapshot is not in the file
    expect(
      w.s.runtime.db.all("SELECT id FROM lk_device_link WHERE id = $id", { id: late.device.id }),
    ).toEqual([]);
    expect((await hello(w, late)).status).toBe(401);
    const list = (await (await w.admin.fetch("/api/admin/lk-devices")).json()) as {
      devices: LkDeviceSummary[];
    };
    expect(list.devices.map((d) => d.id).sort()).toEqual([kept.device.id, also.device.id].sort());
  });

  it("an event answered after the snapshot and sent again is processed again; the derived stop id keeps it to one stop", async () => {
    for (const journal of [false, true]) {
      const w = await world();
      const m = await bound(w);
      const snap = w.s.runtime.snapshot();
      w.s.clock.advance(1000);
      const at = w.s.clock.now() - 10 * MIN;
      const first = await send(w, m, [ev("stopped", at, "s1")]);
      const id = resultsOf(first)[0]?.downtime_id ?? "";
      if (journal) w.s.runtime.journal.exportNow();
      w.s.clock.advance(1000);
      const res = await w.s.runtime.restore({ file: snap.file, journal });
      expect("ok" in res).toBe(false);
      // receipts come back as the snapshot had them: none
      expect(receipts(w, m.device.id)).toEqual([]);
      w.s.clock.advance(1000);
      const again = await send(w, m, [ev("stopped", at, "s1")]);
      expect(again.status, `journal ${journal}`).toBe(200);
      expect(resultsOf(again)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: id }]);
      expect(stopsOf(w).map((s) => s.id)).toEqual([id]);
      expect(linkRow(w, m.device.id).open_downtime_id).toBe(id);
    }
  });
});

// ----- batches, splits and resends (property) ---------------------------------------------------

describe("whatever the batches and the resends, the stops are those of the run sent once (contracts §146.4–146.5)", () => {
  it("a random run of 2–30 stopped/running events, in random batch splits with random resends, leaves the same stops as the deduplicated run sent once, and never two open stops of the link", async () => {
    const w = await world();
    const normal = (assetId: string) =>
      stopsOf(w, assetId).map((s) => ({
        started_at: s.started_at,
        ended_at: s.ended_at ?? null,
        reason: s.reason,
      }));
    const open = (assetId: string) => stopsOf(w, assetId).filter((s) => s.ended_at == null).length;
    const first = (r: LkEventResult) => `${r.status}:${r.reason ?? ""}`;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            state: fc.constantFrom<"stopped" | "running">("stopped", "running"),
            gap: fc.integer({ min: 1, max: 10 }),
          }),
          { minLength: 2, maxLength: 30 },
        ),
        fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 30 }),
        fc.array(fc.array(fc.nat(1000), { maxLength: 3 }), { minLength: 30, maxLength: 30 }),
        async (steps, sizes, picks) => {
          // two assets, two links, one device id each: the reference run and the split run
          const a = await seedAsset(w.s, w.site, "Reference");
          const b = await seedAsset(w.s, w.site, "Split");
          const ref = await bound(w, a);
          const run = await bound(w, b);
          const start = w.s.clock.now() - 6 * 60 * MIN;
          let t = start;
          const events = steps.map((s, i) => {
            t += s.gap * MIN;
            return ev(s.state, t, `e${i}`);
          });

          // the reference: all of it, once
          const whole = await send(w, ref, events);
          expect(whole.status).toBe(200);
          const expected = resultsOf(whole).map(first);

          // the same events in batches of random sizes, each with some earlier events sent again
          const sent: Json[] = [];
          const firstAnswers = new Map<string, string>();
          let i = 0;
          let n = 0;
          while (i < events.length) {
            const size = sizes[n % sizes.length] ?? 1;
            const fresh = events.slice(i, i + size);
            i += size;
            const again = (picks[n % picks.length] ?? [])
              .map((p) => sent[p % Math.max(1, sent.length)])
              .filter((x): x is Json => x !== undefined);
            const batch = [...again, ...fresh];
            w.s.clock.advance(1000);
            const r = await send(w, run, batch);
            expect(r.status).toBe(200);
            resultsOf(r).forEach((x, k) => {
              const id = String((batch[k] as Json).event_id);
              if (!firstAnswers.has(id)) firstAnswers.set(id, first(x));
              else expect(x.status, `a resend of ${id}`).toBe("duplicate");
            });
            sent.push(...fresh);
            n += 1;
            expect(open(b)).toBeLessThanOrEqual(1);
          }

          expect(events.map((e) => firstAnswers.get(String(e.event_id)))).toEqual(expected);
          expect(normal(b)).toEqual(normal(a));
          expect(open(a)).toBeLessThanOrEqual(1);
          expect(receipts(w, run.device.id)).toHaveLength(events.length);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);
});

// ----- counters (contracts §150) ----------------------------------------------------------------

type Counter = "run_seconds" | "cycles";

const counterEv = (id: string, at: number, counter: Counter, total: number): Json => ({
  event_id: id,
  kind: "counter",
  at,
  counter,
  total,
});

/** The live meters of an asset in the authority's store, oldest first. */
function metersOn(w: World, assetId = w.asset): Fields[] {
  const out: Fields[] = [];
  for (const state of w.s.runtime.authority.store.scan("meter")) {
    if (state.cls === "editable" && state.fields.asset_id === assetId && !state.fields.deleted_at) {
      out.push({ ...(state.fields as Json), id: state.entity_id });
    }
  }
  return out.sort((a, b) => Number(a.created_at) - Number(b.created_at) || (a.id < b.id ? -1 : 1));
}

/** The id the bridge gives the meter of an asset and counter (§150.2), from the asset's own created_at. */
function meterIdOf(w: World, counter: Counter, assetId = w.asset): string {
  const asset = w.s.runtime.authority.store.get("asset", assetId);
  if (asset?.cls !== "editable") throw new Error(`no asset ${assetId}`);
  return counterMeterId(assetId, Number(asset.fields.created_at), counter);
}

/** The readings of a meter (retracted ones marked), in the order the analytics read them. */
function readingsOf(w: World, meterId: string): Array<Json & { id: string; retracted: boolean }> {
  return [...w.s.runtime.authority.store.scan("meter_reading")]
    .filter((r) => r.cls === "row" && r.fields.meter_id === meterId)
    .map((r): Json & { id: string; retracted: boolean } => ({
      ...(r.fields as Json),
      id: r.entity_id,
      retracted: r.cls === "row" && r.retracted_by !== null,
    }))
    .sort((a, b) => Number(a.read_at) - Number(b.read_at) || (a.id < b.id ? -1 : 1));
}

/** The counter's total across resets, as the meter page and PM by meter read it (§54). */
function totalOf(w: World, meterId: string): number | null {
  return counterTotal(
    readingsOf(w, meterId).map((r) => ({
      id: r.id,
      value: Number(r.value),
      read_at: Number(r.read_at),
      reset: r.reset === true,
      retracted: r.retracted,
    })),
  );
}

/** A reading a person types on a phone; the refusals come back. */
async function typedReading(
  w: World,
  by: TestClient,
  meterId: string,
  value: number,
  readAt: number,
  extra: Json = {},
) {
  await by.sync();
  await by.node.localWrite({
    entity: "meter_reading",
    kind: "append",
    payload: { site_id: w.site, meter_id: meterId, value, read_at: readAt, ...extra },
  });
  const out = await by.sync();
  return out.push?.rejected ?? [];
}

const opsOf = (w: World, entityId: string) =>
  w.s.runtime.authority.log.filter((e) => e.op.entity_id === entityId);

const refusedOps = (w: World): number =>
  w.s.runtime.db.get<{ n: number }>(
    "SELECT count(*) AS n FROM ops WHERE json_extract(result, '$.status') = 'rejected'",
  )?.n ?? -1;

describe("counters: the first event makes the meter, every event a reading (contracts §150.1–150.3)", () => {
  it("the first event makes the meter of the asset and its reading, by the system actor with _lk; a manager pulls both, an operator neither", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 120 * MIN;
    const r = await send(w, m, [counterEv("c1", t0, "run_seconds", 5400)]);
    expect(r.status).toBe(200);
    // the result carries no id: the reading is the receipt's record
    expect(resultsOf(r)).toEqual([{ event_id: "c1", status: "accepted" }]);

    const meterId = meterIdOf(w, "run_seconds");
    expect(metersOn(w).map((x) => x.id)).toEqual([meterId]);
    expect(metersOn(w)[0]).toMatchObject({
      site_id: w.site,
      asset_id: w.asset,
      name: "Run hours (LineKeeper)",
      unit: "h",
      kind: "counter",
      note: LK_COUNTER_METER_NOTE,
      created_at: w.s.clock.now(),
      updated_at: w.s.clock.now(),
    });
    expect(LK_COUNTER_METER_NOTE).toBe(
      "Readings come from the LineKeeper On device connected to this machine. A reading typed here by hand mixes with its count.",
    );
    const readingId = counterReadingId(m.device.id, "c1", t0);
    expect(readingsOf(w, meterId)).toEqual([
      {
        id: readingId,
        site_id: w.site,
        meter_id: meterId,
        value: 1.5,
        read_at: t0,
        reset: false,
        // the reading names its device (contracts §195)
        note: "From LineKeeper device Press 4 panel",
        by: SYSTEM_ACTOR_ID,
        at: w.s.clock.now(),
        retracted: false,
      },
    ]);
    expect(
      w.s.runtime.db.all(
        "SELECT kind, at, status, reason, downtime_id, record_id FROM lk_device_event WHERE event_id = 'c1'",
      ),
    ).toEqual([
      {
        kind: "counter",
        at: t0,
        status: "accepted",
        reason: null,
        downtime_id: null,
        record_id: readingId,
      },
    ]);
    for (const [id, kind] of [
      [meterId, "create"],
      [readingId, "append"],
    ] as const) {
      const ops = opsOf(w, id);
      expect(ops, id).toHaveLength(1);
      expect(ops[0]?.op.kind).toBe(kind);
      expect(ops[0]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
      expect(lkMetaOf(ops[0]?.op.payload)).toEqual({ link: m.device.id });
      expect(ops[0]?.op.result.status).toBe("accepted");
    }

    // the next event is a reading and nothing else: no second meter, no write to the meter
    w.s.clock.advance(MIN);
    const t1 = t0 + 60 * MIN;
    expect(resultsOf(await send(w, m, [counterEv("c2", t1, "run_seconds", 9000)]))).toEqual([
      { event_id: "c2", status: "accepted" },
    ]);
    expect(metersOn(w).map((x) => x.id)).toEqual([meterId]);
    expect(opsOf(w, meterId)).toHaveLength(1);
    expect(readingsOf(w, meterId).map((x) => [x.value, x.read_at, x.reset])).toEqual([
      [1.5, t0, false],
      [2.5, t1, false],
    ]);
    expect(totalOf(w, meterId)).toBe(2.5);

    // a technician and up read a meter; an operator never does
    await w.managerC.sync();
    expect(w.managerC.node.get("meter", meterId)?.fields).toMatchObject({
      name: "Run hours (LineKeeper)",
      kind: "counter",
    });
    expect(w.managerC.node.get("meter_reading", readingId)?.fields).toMatchObject({
      value: 1.5,
      reset: false,
      note: "From LineKeeper device Press 4 panel",
    });
    await w.operatorC.sync();
    expect(w.operatorC.node.get("meter", meterId)).toBeUndefined();
    expect(refusedOps(w)).toBe(0);
  });

  it("a reading names its device, never the system actor's id: the hello's name, else the link's; the export says who (contracts §195)", async () => {
    const w = await world();
    const m = await link(w, w.asset, "Press 4 link");
    // a name of nothing but white space is no name: the link's stands in
    expect((await hello(w, m, { device_name: "   " })).status).toBe(200);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 120 * MIN;
    await send(w, m, [counterEv("c1", t0, "run_seconds", 3600)]);
    expect((await hello(w, m, { device_name: "  Hall\nPi  " })).status).toBe(200);
    await send(w, m, [counterEv("c2", t0 + 60 * MIN, "run_seconds", 7200)]);
    const meterId = meterIdOf(w, "run_seconds");
    expect(readingsOf(w, meterId).map((x) => [x.note, x.by])).toEqual([
      ["From LineKeeper device Press 4 link", SYSTEM_ACTOR_ID],
      ["From LineKeeper device Hall Pi", SYSTEM_ACTOR_ID],
    ]);
    for (const r of readingsOf(w, meterId)) {
      expect(lkReadingDevice(String(r.by), String(r.note))).toEqual({
        name: String(r.note).slice("From LineKeeper device ".length),
      });
    }

    // the export's `by` names the device; a person's reading keeps the person's name
    await typedReading(w, w.managerC, meterId, 2.5, t0 + 90 * MIN);
    // the CSV names people (JSON stays raw: `by` is the id there, the note names the device)
    const res = await w.managerC.fetch("/api/export/meter-readings.csv");
    expect(res.status).toBe(200);
    const csv = await res.text();
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    const cols = (header ?? "").split(",");
    const at = (line: string, col: string) => line.split(",")[cols.indexOf(col)];
    expect(lines.map((l) => [at(l, "value"), at(l, "by"), at(l, "note")])).toEqual([
      ["1", "LineKeeper device Press 4 link", "From LineKeeper device Press 4 link"],
      ["2", "LineKeeper device Hall Pi", "From LineKeeper device Hall Pi"],
      ["2.5", "Mia Manager", ""],
    ]);
    expect(csv).not.toContain(SYSTEM_ACTOR_ID);
  });

  it("cycles have their own meter, with the total as it is; each asset has its own meters", async () => {
    const w = await world();
    const m = await bound(w);
    const other = await bound(w, w.other);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 60 * MIN;
    const r = await send(w, m, [
      counterEv("a", t0, "run_seconds", 3600),
      counterEv("b", t0, "cycles", 12_345),
      counterEv("c", t0 + MIN, "cycles", 12_400),
    ]);
    expect(resultsOf(r).map((x) => x.status)).toEqual(["accepted", "accepted", "accepted"]);

    const hours = meterIdOf(w, "run_seconds");
    const cycles = meterIdOf(w, "cycles");
    expect(new Set([hours, cycles]).size).toBe(2);
    const byId = (a: string, b: string) => (a < b ? -1 : 1);
    expect(
      metersOn(w)
        .map((x) => [x.id, x.name, x.unit, x.kind])
        .sort((a, b) => byId(String(a[0]), String(b[0]))),
    ).toEqual(
      [
        [hours, "Run hours (LineKeeper)", "h", "counter"],
        [cycles, "Cycles (LineKeeper)", "cycles", "counter"],
      ].sort((a, b) => byId(String(a[0]), String(b[0]))),
    );
    expect(LK_COUNTER_METERS.cycles).toEqual({ name: "Cycles (LineKeeper)", unit: "cycles" });
    expect(readingsOf(w, cycles).map((x) => [x.value, x.read_at])).toEqual([
      [12_345, t0],
      [12_400, t0 + MIN],
    ]);
    expect(readingsOf(w, hours).map((x) => x.value)).toEqual([1]);
    expect(totalOf(w, cycles)).toBe(12_400);

    // the other asset's device makes the other asset's meter, whatever the first one has
    const r2 = await send(w, other, [counterEv("a", t0, "run_seconds", 7200)]);
    expect(resultsOf(r2)).toEqual([{ event_id: "a", status: "accepted" }]);
    const hours2 = meterIdOf(w, "run_seconds", w.other);
    expect(hours2).not.toBe(hours);
    expect(metersOn(w, w.other).map((x) => x.id)).toEqual([hours2]);
    expect(readingsOf(w, hours2).map((x) => x.value)).toEqual([2]);
    expect(readingsOf(w, hours).map((x) => x.value)).toEqual([1]);
  });

  it("the value: hours to 0.001 for run_seconds (halves up), the cycles as they are; the ids come from the asset, the link and the event", () => {
    expect(counterValue("run_seconds", 0)).toBe(0);
    expect(counterValue("run_seconds", 1)).toBe(0);
    expect(counterValue("run_seconds", 2)).toBe(0.001);
    expect(counterValue("run_seconds", 9)).toBe(0.003); // 0.0025 h
    expect(counterValue("run_seconds", 5400)).toBe(1.5);
    expect(counterValue("run_seconds", 12_345)).toBe(3.429);
    expect(counterValue("run_seconds", 36_000_000)).toBe(10_000);
    expect(counterValue("run_seconds", 10 ** 12)).toBe(277_777_777.778);
    expect(counterValue("cycles", 12_345)).toBe(12_345);
    expect(counterValue("cycles", 10 ** 12)).toBe(10 ** 12);
    // the same key, the same id; another counter, asset or event, another id
    const id = counterMeterId("A".repeat(26), 1_700_000_000_000, "run_seconds");
    expect(counterMeterId("A".repeat(26), 1_700_000_000_000, "run_seconds")).toBe(id);
    expect(counterMeterId("A".repeat(26), 1_700_000_000_000, "cycles")).not.toBe(id);
    expect(counterMeterId("B".repeat(26), 1_700_000_000_000, "run_seconds")).not.toBe(id);
    expect(counterReadingId("L", "e1", 5)).toBe(counterReadingId("L", "e1", 5));
    expect(counterReadingId("L", "e1", 5)).not.toBe(counterReadingId("L", "e2", 5));
    expect(counterReadingId("L", "e1", 5)).not.toBe(counterReadingId("M", "e1", 5));
  });

  it("a resend is duplicate and changes nothing; the same id with other content is event_id_reused", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 60 * MIN;
    const events = [
      counterEv("c1", t0, "run_seconds", 3600),
      counterEv("c2", t0 + MIN, "cycles", 7),
    ];
    expect(resultsOf(await send(w, m, events)).map((x) => x.status)).toEqual([
      "accepted",
      "accepted",
    ]);
    const hours = meterIdOf(w, "run_seconds");
    const cycles = meterIdOf(w, "cycles");
    const before = w.s.runtime.authority.seq_high;
    w.s.clock.advance(MIN);
    const again = await send(w, m, [...events, counterEv("c3", t0 + 2 * MIN, "run_seconds", 7200)]);
    expect(resultsOf(again)).toEqual([
      { event_id: "c1", status: "duplicate" },
      { event_id: "c2", status: "duplicate" },
      { event_id: "c3", status: "accepted" },
    ]);
    // only c3 wrote: one reading
    expect(w.s.runtime.authority.seq_high).toBe(before + 1);
    expect(readingsOf(w, hours).map((x) => x.value)).toEqual([1, 2]);
    expect(readingsOf(w, cycles).map((x) => x.value)).toEqual([7]);
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["c1", "c2", "c3"]);

    // the same id for a different total, counter or time is a different event
    w.s.clock.advance(MIN);
    for (const other of [
      counterEv("c1", t0, "run_seconds", 3601),
      counterEv("c1", t0, "cycles", 3600),
      counterEv("c1", t0 + 1, "run_seconds", 3600),
    ]) {
      expect(resultsOf(await send(w, m, [other]))[0]).toEqual({
        event_id: "c1",
        status: "ignored",
        reason: "event_id_reused",
      });
    }
    expect(w.s.runtime.authority.seq_high).toBe(before + 1);
  });

  it("a total lower than the meter's reading before it is a reset, and the total goes on from where it stood; an equal total is no reset", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 300 * MIN;
    const at = (h: number) => t0 + h * 60 * MIN;
    const r = await send(w, m, [
      counterEv("e1", at(0), "run_seconds", 7200), // 2 h
      counterEv("e2", at(1), "run_seconds", 1800), // 0.5 h: the device began again
      counterEv("e3", at(2), "run_seconds", 1800), // the same: nothing gained, no reset
      counterEv("e4", at(3), "run_seconds", 5400), // 1.5 h
      counterEv("e5", at(4), "run_seconds", 0), // a factory reset
      counterEv("e6", at(5), "run_seconds", 3600), // 1 h
    ]);
    expect(resultsOf(r).map((x) => x.status)).toEqual(Array(6).fill("accepted"));
    const meterId = meterIdOf(w, "run_seconds");
    expect(readingsOf(w, meterId).map((x) => [x.value, x.reset])).toEqual([
      [2, false],
      [0.5, true],
      [0.5, false],
      [1.5, false],
      [0, true],
      [1, false],
    ]);
    // 2, then 0.5 more, nothing, 1 more, nothing, then 1 more
    expect(totalOf(w, meterId)).toBe(4.5);
    expect(refusedOps(w)).toBe(0);
  });

  it("a device connected again, and the next device on the asset, write to the same meter; a lower total after a new link is a reset", async () => {
    const w = await world();
    const m1 = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 300 * MIN;
    expect(resultsOf(await send(w, m1, [counterEv("a", t0, "run_seconds", 7200)]))[0]?.status).toBe(
      "accepted",
    );
    const meterId = meterIdOf(w, "run_seconds");
    const created = opsOf(w, meterId)[0]?.op.payload.created_at;

    // the link is revoked and the device connected again: a new link, the same device, a total from 0
    w.s.clock.advance(MIN);
    const del = await w.admin.fetch(`/api/admin/lk-devices/${m1.device.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    const m2 = await bound(w);
    expect(m2.device.id).not.toBe(m1.device.id);
    expect(
      resultsOf(
        await send(w, m2, [
          counterEv("a", t0 + 60 * MIN, "run_seconds", 0),
          counterEv("b", t0 + 120 * MIN, "run_seconds", 1800),
        ]),
      ).map((x) => x.status),
    ).toEqual(["accepted", "accepted"]);
    expect(metersOn(w).map((x) => x.id)).toEqual([meterId]);
    expect(opsOf(w, meterId)).toHaveLength(1);
    expect(opsOf(w, meterId)[0]?.op.payload.created_at).toBe(created);
    expect(readingsOf(w, meterId).map((x) => [x.value, x.reset])).toEqual([
      [2, false],
      [0, true],
      [0.5, false],
    ]);
    expect(totalOf(w, meterId)).toBe(2.5);

    // another device on the asset (a new link, another device id) goes on the same way
    w.s.clock.advance(MIN);
    await w.admin.fetch(`/api/admin/lk-devices/${m2.device.id}`, { method: "DELETE" });
    const m3 = await link(w);
    expect((await hello(w, m3, { device_id: OTHER_DEVICE })).status).toBe(200);
    const r3 = await send(w, m3, [counterEv("a", t0 + 180 * MIN, "run_seconds", 360)], {
      device_id: OTHER_DEVICE,
    });
    expect(resultsOf(r3)).toEqual([{ event_id: "a", status: "accepted" }]);
    expect(metersOn(w).map((x) => x.id)).toEqual([meterId]);
    expect(readingsOf(w, meterId).map((x) => [x.value, x.reset])).toEqual([
      [2, false],
      [0, true],
      [0.5, false],
      [0.1, true],
    ]);
    expect(totalOf(w, meterId)).toBe(2.6);
    // the readings of the old links are theirs: History would name each link
    expect(
      new Set(
        readingsOf(w, meterId).map((x) => {
          const op = opsOf(w, String(x.id))[0]?.op;
          return lkMetaOf(op?.payload)?.link;
        }),
      ),
    ).toEqual(new Set([m1.device.id, m2.device.id, m3.device.id]));
  });

  it("a person's higher reading in between makes the device's next total a reset; a person's later-dated lower reading refuses the device's earlier one", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 300 * MIN;
    const at = (min: number) => t0 + min * MIN;
    await send(w, m, [counterEv("e1", at(0), "run_seconds", 3600)]); // 1 h
    const meterId = meterIdOf(w, "run_seconds");

    // a technician types the hour meter's own display: 10 h
    expect(await typedReading(w, w.techC, meterId, 10, at(10))).toEqual([]);
    // the device says 2 h later: lower than the 10 before it, so a reset; the count goes on from 10
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [counterEv("e2", at(20), "run_seconds", 7200)]))[0]).toEqual({
      event_id: "e2",
      status: "accepted",
    });
    expect(readingsOf(w, meterId).map((x) => [x.value, x.reset === true])).toEqual([
      [1, false],
      [10, false],
      [2, true],
    ]);
    expect(totalOf(w, meterId)).toBe(12);

    // a reading typed with a LATER date and a lower value than the device's total at an earlier time
    expect(await typedReading(w, w.techC, meterId, 11, at(60))).toEqual([]);
    const before = readingsOf(w, meterId).length;
    w.s.clock.advance(MIN);
    const refused = await send(w, m, [counterEv("e3", at(40), "run_seconds", 144_000)]); // 40 h
    const res = resultsOf(refused)[0];
    expect(res).toMatchObject({ event_id: "e3", status: "ignored", reason: "rejected" });
    expect(res?.detail).toBe("meter_reading_decreasing");
    expect(readingsOf(w, meterId)).toHaveLength(before);
    // stored: a resend is duplicate with the reason and no detail, and nothing is written
    const seq = w.s.runtime.authority.seq_high;
    w.s.clock.advance(MIN);
    expect(
      resultsOf(await send(w, m, [counterEv("e3", at(40), "run_seconds", 144_000)]))[0],
    ).toEqual({ event_id: "e3", status: "duplicate", reason: "rejected" });
    expect(w.s.runtime.authority.seq_high).toBe(seq);
    expect(
      w.s.runtime.db.all(
        "SELECT status, reason, record_id FROM lk_device_event WHERE event_id = 'e3'",
      ),
    ).toEqual([{ status: "ignored", reason: "rejected", record_id: null }]);
  });
});

describe("counters: the meter is gone, or already there (contracts §150.2–150.3)", () => {
  /** A device with one reading, so that the meter exists. */
  async function metered(w: World) {
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 180 * MIN;
    await send(w, m, [counterEv("first", t0, "run_seconds", 3600)]);
    return { m, t0, meterId: meterIdOf(w, "run_seconds") };
  }

  it("a meter removed, moved to another asset or made a gauge is meter_gone: stored, nothing written, a resend says so; the device is not told to stop", async () => {
    const cases: Array<{
      name: string;
      apply: (w: World, meterId: string) => Promise<void>;
    }> = [
      {
        name: "removed",
        apply: async (w, id) => {
          const res = await w.s.runtime.instanceOps([
            {
              entity: "meter",
              entity_id: id,
              kind: "delete",
              payload: { deleted_at: w.s.runtime.now() },
            },
          ]);
          expect(res.rejected).toEqual([]);
        },
      },
      { name: "moved", apply: (w, id) => patch(w, "meter", id, { asset_id: w.other }) },
      { name: "a gauge", apply: (w, id) => patch(w, "meter", id, { kind: "gauge" }) },
    ];
    for (const c of cases) {
      const w = await world();
      const { m, t0, meterId } = await metered(w);
      w.s.clock.advance(MIN);
      await c.apply(w, meterId);
      const readings = readingsOf(w, meterId).length;
      const seq = w.s.runtime.authority.seq_high;
      w.s.clock.advance(MIN);
      const gone = counterEv("later", t0 + 60 * MIN, "run_seconds", 7200);
      expect(resultsOf(await send(w, m, [gone])), c.name).toEqual([
        { event_id: "later", status: "ignored", reason: "meter_gone" },
      ]);
      expect(readingsOf(w, meterId), c.name).toHaveLength(readings);
      expect(w.s.runtime.authority.seq_high, c.name).toBe(seq);
      // no second meter is made in its place
      expect(metersOn(w).filter((x) => x.id !== meterId && x.asset_id === w.asset)).toEqual([]);
      // stored: the same event again is duplicate with the reason
      expect(resultsOf(await send(w, m, [gone])), c.name).toEqual([
        { event_id: "later", status: "duplicate", reason: "meter_gone" },
      ]);
      expect(
        w.s.runtime.db.all(
          "SELECT status, reason, record_id FROM lk_device_event WHERE event_id = 'later'",
        ),
        c.name,
      ).toEqual([{ status: "ignored", reason: "meter_gone", record_id: null }]);
      // the other counter is another meter and still works
      const cyc = await send(w, m, [counterEv("cyc", t0 + 61 * MIN, "cycles", 5)]);
      expect(resultsOf(cyc)[0]?.status, c.name).toBe("accepted");
    }
  });

  it("people may rename the meter, change its unit or edit its note: the next reading goes to it, and nothing of theirs is overwritten", async () => {
    const w = await world();
    const { m, t0, meterId } = await metered(w);
    w.s.clock.advance(MIN);
    await patch(w, "meter", meterId, { name: "Hours on the main drive", unit: "hr", note: "Ours" });
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [counterEv("next", t0 + MIN, "run_seconds", 7200)]))).toEqual(
      [{ event_id: "next", status: "accepted" }],
    );
    expect(metersOn(w).map((x) => [x.id, x.name, x.unit, x.note])).toEqual([
      [meterId, "Hours on the main drive", "hr", "Ours"],
    ]);
    expect(readingsOf(w, meterId).map((x) => x.value)).toEqual([1, 2]);
  });

  it("the meter already there with no reading yet is used, not made again; the reading already there makes no second one, whatever became of the meter since", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 60 * MIN;
    // a meter made but not answered (a crash between the push and the receipt)
    const meterId = meterIdOf(w, "run_seconds");
    const res = await w.s.runtime.instanceOps([
      {
        entity: "meter",
        entity_id: meterId,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          name: "Run hours (LineKeeper)",
          unit: "h",
          kind: "counter",
          note: LK_COUNTER_METER_NOTE,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    expect(resultsOf(await send(w, m, [counterEv("c1", t0, "run_seconds", 3600)]))[0]?.status).toBe(
      "accepted",
    );
    expect(opsOf(w, meterId)).toHaveLength(1);
    expect(readingsOf(w, meterId).map((x) => x.value)).toEqual([1]);

    // the reading made but not answered: the receipt is lost, the meter is removed; the resend writes nothing
    const readingId = counterReadingId(m.device.id, "c1", t0);
    w.s.runtime.db.run("DELETE FROM lk_device_event WHERE event_id = 'c1'");
    w.s.clock.advance(MIN);
    await w.s.runtime.instanceOps([
      {
        entity: "meter",
        entity_id: meterId,
        kind: "delete",
        payload: { deleted_at: w.s.runtime.now() },
      },
    ]);
    const seq = w.s.runtime.authority.seq_high;
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [counterEv("c1", t0, "run_seconds", 3600)]))).toEqual([
      { event_id: "c1", status: "accepted" },
    ]);
    expect(w.s.runtime.authority.seq_high).toBe(seq);
    expect(opsOf(w, readingId)).toHaveLength(1);
    expect(
      w.s.runtime.db.all("SELECT status, record_id FROM lk_device_event WHERE event_id = 'c1'"),
    ).toEqual([{ status: "accepted", record_id: readingId }]);
  });

  it("the receipt's record_id of a counter is not a help request: the route of §149.4 never answers it", async () => {
    const w = await world();
    const { m, t0 } = await metered(w);
    const readingId = counterReadingId(m.device.id, "first", t0);
    const got = await getRequests(w, m, [readingId]);
    expect(got.status).toBe(200);
    expect(askedOf(got)).toEqual([]);
  });
});

describe("counters: the event is checked (contracts §150.1)", () => {
  it("a schema error is invalid_event and makes nothing, not even the meter: a fraction, a negative, over 10^12, a counter that is none, null; a stamp too far ahead is in_future", async () => {
    const w = await world();
    const m = await bound(w);
    const t = w.s.clock.now() - MIN;
    const good = counterEv("g", t, "run_seconds", 10);
    const bad: Json[] = [
      { ...good, event_id: "b1", total: 1.5 },
      { ...good, event_id: "b2", total: -1 },
      { ...good, event_id: "b3", total: 10 ** 12 + 1 },
      { ...good, event_id: "b4", counter: "hours" },
      { ...good, event_id: "b5", total: null },
      { ...good, event_id: "b6", total: "10" },
      { ...good, event_id: "b7", counter: undefined },
      { ...good, event_id: "b8", total: undefined },
    ];
    const r = await send(w, m, bad);
    expect(resultsOf(r).map((x) => [x.status, x.reason])).toEqual(
      bad.map(() => ["ignored", "invalid_event"]),
    );
    const future = counterEv("f", w.s.clock.now() + 61_000, "cycles", 3);
    expect(resultsOf(await send(w, m, [future]))[0]).toEqual({
      event_id: "f",
      status: "ignored",
      reason: "in_future",
    });
    expect(metersOn(w)).toEqual([]);
    expect(receipts(w, m.device.id)).toEqual([]);
    // the edges are taken: 0 and 10^12
    expect(
      resultsOf(
        await send(w, m, [
          counterEv("z", t, "cycles", 0),
          counterEv("max", t + 1, "cycles", 10 ** 12),
        ]),
      ).map((x) => x.status),
    ).toEqual(["accepted", "accepted"]);
    expect(totalOf(w, meterIdOf(w, "cycles"))).toBe(10 ** 12);
  });
});

describe("counters: PM by meter fires from the device's readings (contracts §150.4)", () => {
  it("a schedule every 250 h on the device's meter makes one preventive work order once the total passes meter_due − meter_lead", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    const t0 = w.s.clock.now() - 600 * MIN;
    const at = (min: number) => t0 + min * MIN;
    const hours = (h: number) => Math.round(h * 3600);
    // the device is at 100 h when it first speaks: the meter's baseline
    await send(w, m, [counterEv("e0", at(0), "run_seconds", hours(100))]);
    const meterId = meterIdOf(w, "run_seconds");

    // a manager makes the schedule with the form's fields; «First due at» is left empty
    const op = await w.admin.node.localWrite({
      entity: "pm_schedule",
      kind: "create",
      payload: {
        site_id: w.site,
        asset_id: w.asset,
        title: "Gearbox oil",
        description: "Drain and refill the gearbox.",
        interval_count: 1,
        interval_unit: "year",
        start_at: w.s.clock.now(),
        mode: "meter",
        meter_id: meterId,
        meter_interval: 250,
        meter_due: null,
        meter_lead: 10,
      },
    });
    const pushed = await w.admin.sync();
    expect(pushed.push?.rejected ?? []).toEqual([]);
    await w.s.runtime.pm.settled();
    const scheduleId = op.entity_id;
    const schedule = () => {
      const state = w.s.runtime.authority.store.get("pm_schedule", scheduleId);
      return state?.cls === "editable" ? state.fields : {};
    };
    const generated = () =>
      [...w.s.runtime.authority.store.scan("work_order")]
        .filter((x) => x.fields.source_pm_id === scheduleId)
        .map((x): Fields => ({ ...(x.fields as Json), id: x.entity_id }));
    // the total + the interval, written by the generator
    expect(schedule().meter_due).toBe(350);
    expect(generated()).toEqual([]);

    // 339.999 h: the threshold is 350 − 10 = 340
    w.s.clock.advance(MIN);
    await send(w, m, [counterEv("e1", at(60), "run_seconds", hours(339.999))]);
    await w.s.runtime.pm.settled();
    expect(generated()).toEqual([]);

    // 340 h: one work order, made by the system, due at 350 h
    w.s.clock.advance(MIN);
    await send(w, m, [counterEv("e2", at(120), "run_seconds", hours(340))]);
    await w.s.runtime.pm.settled();
    const [wo] = generated();
    expect(generated()).toHaveLength(1);
    expect(wo).toMatchObject({
      type: "preventive",
      status: "open",
      title: "Gearbox oil",
      asset_id: w.asset,
      source_pm_id: scheduleId,
    });
    expect(String(wo?.description)).toMatch(/^Due at 350 h \(reading 340 on \d{4}-\d\d-\d\d\)\./);
    expect(opsOf(w, String(wo?.id))[0]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(schedule().meter_due).toBe(600);

    // the work order is open: further hours make no second one
    w.s.clock.advance(MIN);
    await send(w, m, [counterEv("e3", at(180), "run_seconds", hours(420))]);
    await w.s.runtime.pm.settled();
    expect(generated()).toHaveLength(1);

    // a device that began again keeps counting: 420 h + 200 h more is 620 h, past 600 − 10
    await patch(w, "work_order", String(wo?.id), { status: "in_progress" });
    await patch(w, "work_order", String(wo?.id), { status: "done" });
    w.s.clock.advance(MIN);
    await send(w, m, [
      counterEv("e4", at(240), "run_seconds", hours(100)), // a reset
      counterEv("e5", at(300), "run_seconds", hours(200)),
    ]);
    await w.s.runtime.pm.settled();
    expect(totalOf(w, meterId)).toBe(620);
    expect(generated().map((x) => String(x.description).match(/^Due at (\S+)/)?.[1])).toEqual([
      "350",
      "600",
    ]);
    expect(schedule().meter_due).toBe(850);
    expect(refusedOps(w)).toBe(0);
  });
});

describe("whatever the totals, the restarts, the batches and the resends, the meter counts what the device counted (contracts §150.3)", () => {
  it("random totals of both counters with restarts, in random batches with resends: each meter's total is the device's increments summed (each restart counted from 0, to the rounding of each run), and no reading is refused", async () => {
    const w = await world();
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            counter: fc.constantFrom<Counter>("run_seconds", "run_seconds", "cycles"),
            restart: fc.boolean(),
            delta: fc.integer({ min: 0, max: 60_000 }),
            pick: fc.integer({ min: 0, max: 999 }),
            gap: fc.integer({ min: 1, max: 9 }),
          }),
          { minLength: 2, maxLength: 30 },
        ),
        fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 30 }),
        fc.array(fc.array(fc.nat(1000), { maxLength: 3 }), { minLength: 30, maxLength: 30 }),
        async (steps, sizes, picks) => {
          const asset = await seedAsset(w.s, w.site, "Counted");
          const m = await bound(w, asset);
          const start = w.s.clock.now() - 6 * 60 * MIN;
          let t = start;
          // the device's own accounting: its total, what it gained, how many runs it counted
          const prev: Record<Counter, number> = { run_seconds: 0, cycles: 0 };
          const gained: Record<Counter, number> = { run_seconds: 0, cycles: 0 };
          const runs: Record<Counter, number> = { run_seconds: 1, cycles: 1 };
          const events = steps.map((s, i) => {
            t += s.gap * MIN;
            const before = prev[s.counter];
            // a restart begins again from below the old total (far enough below for the rounding to show)
            const floor = s.counter === "run_seconds" ? 36 : 1;
            let total: number;
            if (s.restart && before >= floor) {
              total = Math.floor(((before - floor) * s.pick) / 1000);
              gained[s.counter] += total;
              runs[s.counter] += 1;
            } else {
              total = before + s.delta;
              gained[s.counter] += s.delta;
            }
            prev[s.counter] = total;
            return counterEv(`e${i}`, t, s.counter, total);
          });

          const refusedBefore = refusedOps(w);
          const first = new Map<string, string>();
          let sent: Json[] = [];
          let i = 0;
          let n = 0;
          while (i < events.length) {
            const size = sizes[n % sizes.length] ?? 1;
            const fresh = events.slice(i, i + size);
            i += size;
            const again = (picks[n % picks.length] ?? [])
              .map((p) => sent[p % Math.max(1, sent.length)])
              .filter((x): x is Json => x !== undefined);
            const batch = [...again, ...fresh];
            // the link's rate limit is per minute of the (manual) clock
            w.s.clock.advance(LK_LINK_WINDOW_MS + 1);
            const r = await send(w, m, batch);
            expect(r.status).toBe(200);
            resultsOf(r).forEach((x, k) => {
              const id = String((batch[k] as Json).event_id);
              if (first.has(id)) expect(x.status, `a resend of ${id}`).toBe("duplicate");
              else {
                expect(x, id).toEqual({ event_id: id, status: "accepted" });
                first.set(id, x.status);
              }
            });
            sent = [...sent, ...fresh];
            n += 1;
          }

          expect(first.size).toBe(events.length);
          expect(refusedOps(w)).toBe(refusedBefore);
          const used = new Set(steps.map((s) => s.counter));
          const expectedMeters = used.size;
          expect(metersOn(w, asset)).toHaveLength(expectedMeters);
          for (const counter of used) {
            const meterId = meterIdOf(w, counter, asset);
            const total = totalOf(w, meterId) as number;
            if (counter === "cycles") expect(total).toBe(gained.cycles);
            else {
              // each run's last value is rounded to 0.001 h: half of that is the error of a run
              expect(Math.abs(total - gained.run_seconds / 3600)).toBeLessThanOrEqual(
                0.0005 * runs.run_seconds + 1e-9,
              );
            }
            // one reading per event of the counter, none twice
            expect(readingsOf(w, meterId)).toHaveLength(
              events.filter((e) => e.counter === counter).length,
            );
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 240_000);
});

// ----- findings → requests (contracts §151) -----------------------------------------------------

const KEY = "f1:0123456789abcdef0123";
const KEY2 = "f1:fedcba98765432100123";
const KEY3 = "f1:00000000000000000003";

const openedEv = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "finding_opened",
  at,
  key: KEY,
  code: "expected_transition_missing",
  severity: "warning",
  message: "The clamp never closed after the cycle start. Look at the limit switch.",
  candidates: [],
  ...over,
});

const closedEv = (id: string, at: number, key = KEY): Json => ({
  event_id: id,
  kind: "finding_closed",
  at,
  key,
});

/** The id of the request a `finding_opened` makes (§151.2). */
const findingId = (m: Made, eventId: string, at: number): string =>
  derivedUlid(at, `lk-finding|${m.device.id}|${eventId}`);

const bodiesOn = (w: World, requestId: string): string[] =>
  commentsOn(w, requestId).map((c) => String(c.fields.body));

const workOrderCount = (w: World): number =>
  [...w.s.runtime.authority.store.scan("work_order")].length;

/** Removes a request the way a manager does. */
async function removeRequest(w: World, requestId: string): Promise<void> {
  const res = await w.s.runtime.instanceOps([
    {
      entity: "request",
      entity_id: requestId,
      kind: "delete",
      payload: { deleted_at: w.s.runtime.now() },
    },
  ]);
  expect(res.rejected).toEqual([]);
}

/** The request accepted into a work order that is started and then done (and closed): open → in_progress → done → closed. */
async function acceptDone(w: World, requestId: string, final: "done" | "closed" = "done") {
  const wo = await accept(w, requestId, "in_progress");
  w.s.clock.advance(1000);
  await patch(w, "work_order", wo, { status: "done" });
  if (final === "closed") {
    w.s.clock.advance(1000);
    await patch(w, "work_order", wo, { status: "closed" });
  }
  return wo;
}

const CLOSING_LINE =
  "The device opened this request and adds a comment when it no longer sees the finding. Close it when the cause is fixed.";

describe("findings: finding_opened makes a request (contracts §151.1–151.2)", () => {
  it("a new request with every field of 151.2, by the system actor with _lk; the receipt names the key and the request; History names the device, a manager pulls it, the site lead is told", async () => {
    const w = await world();
    const m = await link(w);
    expect((await hello(w, m, { device_name: "Hall Pi" })).status).toBe(200);
    w.s.clock.advance(MIN);
    const id = findingId(m, "f1", AT);
    const r = await send(w, m, [
      openedEv("f1", AT, {
        severity: "critical",
        subject: "Clamp closed LS",
        upstream: "Cycle start",
        downstream: "Clamp closed",
        candidates: ["Limit switch", "Cable"],
        check_first: "The limit switch",
      }),
    ]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([{ event_id: "f1", status: "accepted", request_id: id }]);

    const req = requestOf(w, id);
    expect(req).toMatchObject({
      site_id: w.site,
      asset_id: w.asset,
      status: "new",
      reporter_id: null,
      reporter_name: "LineKeeper device Hall Pi",
      priority: "high",
      title: "Device finding: The clamp never closed after the cycle start",
      created_at: w.s.clock.now(),
      updated_at: w.s.clock.now(),
    });
    expect(req.number).toMatch(/^REQ-\d+$/);
    expect(req.reporter_contact ?? null).toBeNull();
    expect(req.description).toBe(
      [
        "Found by LineKeeper device Hall Pi on 2026-09-15 14:05 (critical, expected_transition_missing).",
        "The clamp never closed after the cycle start. Look at the limit switch.",
        "Point: Clamp closed LS",
        "Between: Cycle start → Clamp closed",
        "Look at: Limit switch; Cable",
        "Check first: The limit switch",
        CLOSING_LINE,
      ].join("\n"),
    );
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);

    // the receipt: the key is its subject, the request its record
    expect(
      w.s.runtime.db.all(
        "SELECT kind, at, status, reason, downtime_id, record_id, subject FROM lk_device_event WHERE event_id = 'f1'",
      ),
    ).toEqual([
      {
        kind: "finding_opened",
        at: AT,
        status: "accepted",
        reason: null,
        downtime_id: null,
        record_id: id,
        subject: KEY,
      },
    ]);
    // one op: the system actor's create with _lk
    const ops = opsOf(w, id);
    expect(ops).toHaveLength(1);
    expect(ops[0]?.op.kind).toBe("create");
    expect(ops[0]?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(ops[0]?.op.payload)).toEqual({ link: m.device.id });
    expect(ops[0]?.op.result.status).toBe("accepted");
    // never a work order, and a request alone: no stop is touched
    expect(workOrderCount(w)).toBe(0);
    expect(stopsOf(w)).toEqual([]);

    // History: Server · LineKeeper device <name>
    const hist = await w.managerC.fetch(`/api/history/request/${id}`);
    expect(hist.status).toBe(200);
    expect(((await hist.json()) as HistoryAnswer).lines[0]?.device?.name).toBe("Hall Pi");
    // a manager's phone pulls it like any request
    await w.managerC.sync();
    expect(w.managerC.node.get("request", id)?.fields).toMatchObject({
      title: "Device finding: The clamp never closed after the cycle start",
      priority: "high",
      reporter_name: "LineKeeper device Hall Pi",
    });
    // request_new is drafted for the site's lead(s) like any new request
    await w.s.runtime.notifier.idle();
    for (const lead of [w.admin, w.managerC]) {
      const notes = leadNotes(w, lead.person_id);
      expect(notes, lead.person_id).toHaveLength(1);
      expect(notes[0]?.fields).toMatchObject({
        entity: "request",
        entity_id: id,
        params: {
          number: req.number,
          title: "Device finding: The clamp never closed after the cycle start",
          priority: "high",
        },
      });
    }
    expect(leadNotes(w, w.techC.person_id)).toEqual([]);
  });

  it("a line without data is left out and Between needs both ends; warning is medium, critical high; the device's name is the hello's, else the link's", async () => {
    const w = await world();
    const m = await link(w, w.asset, "Press 4 link");
    // a name of nothing but white space is no name: the link's stands in
    expect((await hello(w, m, { device_name: "   " })).status).toBe(200);
    let n = 0;
    const make = async (over: Json = {}) => {
      n += 1;
      const at = AT + n * 16 * MIN;
      await send(w, m, [openedEv(`f${n}`, at, { key: `k${n}`, ...over })]);
      return requestOf(w, findingId(m, `f${n}`, at));
    };
    // only what the event must say
    const bare = await make();
    expect(bare.priority).toBe("medium");
    expect(bare.reporter_name).toBe("LineKeeper device Press 4 link");
    expect(bare.description).toBe(
      [
        "Found by LineKeeper device Press 4 link on 2026-09-15 14:21 (warning, expected_transition_missing).",
        "The clamp never closed after the cycle start. Look at the limit switch.",
        CLOSING_LINE,
      ].join("\n"),
    );
    // one end is not a "between"; the other lines stay
    const half = await make({
      severity: "critical",
      upstream: "Cycle start",
      subject: "Clamp closed LS",
      candidates: ["Limit switch"],
      check_first: "The switch",
    });
    expect(half.priority).toBe("high");
    expect(half.description).toBe(
      [
        "Found by LineKeeper device Press 4 link on 2026-09-15 14:37 (critical, expected_transition_missing).",
        "The clamp never closed after the cycle start. Look at the limit switch.",
        "Point: Clamp closed LS",
        "Look at: Limit switch",
        "Check first: The switch",
        CLOSING_LINE,
      ].join("\n"),
    );
    const downOnly = await make({ downstream: "Clamp closed" });
    expect(String(downOnly.description)).not.toContain("Between:");
    // a name sent with a later hello is the one used from then on
    expect((await hello(w, m, { device_name: "Hall Pi" })).status).toBe(200);
    const named = await make();
    expect(named.reporter_name).toBe("LineKeeper device Hall Pi");
    expect(String(named.description)).toContain("Found by LineKeeper device Hall Pi on ");
  });

  it("the title is the message up to its first '. ', clipped to 120 characters and never inside a surrogate pair; the description keeps the whole message", async () => {
    const w = await world();
    const m = await bound(w);
    let n = 0;
    const make = async (message: string) => {
      n += 1;
      const at = AT + n * MIN;
      await send(w, m, [openedEv(`f${n}`, at, { key: `k${n}`, message })]);
      return requestOf(w, findingId(m, `f${n}`, at));
    };
    expect((await make("Belt slipping. Check the tension. Then the motor.")).title).toBe(
      "Device finding: Belt slipping",
    );
    // no ". " in it: the whole message, its own full stop included
    expect((await make("Belt slipping.")).title).toBe("Device finding: Belt slipping.");
    expect((await make("Belt slipping.Check the tension")).title).toBe(
      "Device finding: Belt slipping.Check the tension",
    );
    // nothing before the first ". ": the whole message
    expect((await make(". odd start")).title).toBe("Device finding: . odd start");
    const long = "w".repeat(500);
    const big = await make(long);
    expect(big.title).toBe(`Device finding: ${"w".repeat(120)}`);
    expect(String(big.description)).toContain(`\n${long}\n`);
    expect((await make(`${"a".repeat(119)}\u{1F600}b`)).title).toBe(
      `Device finding: ${"a".repeat(119)}`,
    );
    // the clip's trailing space goes
    expect((await make(`${"a".repeat(119)} b c`)).title).toBe(`Device finding: ${"a".repeat(119)}`);
    expect(findingTitle("x. y")).toBe("Device finding: x");
  });

  it("every string is made one line, so no forged line can be made; a string of nothing is left out, a message or a code of nothing is invalid", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "f1", AT);
    await send(w, m, [
      openedEv("f1", AT, {
        message: "chain off\n\nPoint: forged\r\n\tCheck first: x\u0007\u0000",
        code: "CODE\nBetween: a → b",
        subject: "S\nBetween: a → b",
        candidates: ["a\nLook at: z", "   ", "b"],
        check_first: "c\nThe device opened this request",
      }),
    ]);
    const req = requestOf(w, id);
    expect(req.title).toBe("Device finding: chain off Point: forged Check first: x");
    expect(req.description).toBe(
      [
        "Found by LineKeeper device Press 4 panel on 2026-09-15 14:05 (warning, CODE Between: a → b).",
        "chain off Point: forged Check first: x",
        "Point: S Between: a → b",
        "Look at: a Look at: z; b",
        "Check first: c The device opened this request",
        CLOSING_LINE,
      ].join("\n"),
    );
    expect(String(req.description).split("\n")).toHaveLength(6);

    // optional strings of nothing are no strings
    const blank = await send(w, m, [
      openedEv("f2", AT + MIN, {
        key: KEY2,
        subject: " \n ",
        upstream: " ",
        downstream: "\t",
        check_first: "\n",
        candidates: [" ", "\n"],
      }),
    ]);
    expect(resultsOf(blank)[0]?.status).toBe("accepted");
    expect(requestOf(w, findingId(m, "f2", AT + MIN)).description).toBe(
      [
        "Found by LineKeeper device Press 4 panel on 2026-09-15 14:06 (warning, expected_transition_missing).",
        "The clamp never closed after the cycle start. Look at the limit switch.",
        CLOSING_LINE,
      ].join("\n"),
    );

    // a message or a code of nothing says nothing: invalid, stored nowhere
    const empty = await send(w, m, [
      openedEv("e1", AT + 2 * MIN, { key: KEY3, message: "  \n\t " }),
      openedEv("e2", AT + 2 * MIN, { key: KEY3, code: "\u0007 " }),
    ]);
    expect(resultsOf(empty).map((x) => [x.status, x.reason])).toEqual([
      ["ignored", "invalid_event"],
      ["ignored", "invalid_event"],
    ]);
    expect(requestsOn(w)).toHaveLength(2);
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["f1", "f2"]);
  });

  it("the description is cut at 4999 characters and ends with … when it would pass 5000 (helpers, never reached by an event the schema takes)", () => {
    const call = findingCallOf({
      event_id: "x",
      kind: "finding_opened",
      at: AT,
      key: KEY,
      code: "c",
      severity: "warning",
      message: "m",
      candidates: [],
    });
    expect(call).not.toBeNull();
    if (call === null) return;
    const text = findingDescription({ ...call, message: "y".repeat(6000) }, "Pi", "UTC");
    expect(text).toHaveLength(5000);
    expect(text.endsWith("…")).toBe(true);
    expect(findingDescription(call, "Pi", "UTC")).toBe(
      ["Found by LineKeeper device Pi on 2026-09-15 21:05 (warning, c).", "m", CLOSING_LINE].join(
        "\n",
      ),
    );
    const big = findingCallOf({
      event_id: "x",
      kind: "finding_opened",
      at: AT,
      key: KEY,
      code: "c".repeat(64),
      severity: "critical",
      message: "m".repeat(500),
      subject: "s".repeat(120),
      upstream: "u".repeat(120),
      downstream: "d".repeat(120),
      candidates: Array.from({ length: 5 }, () => "k".repeat(120)),
      check_first: "f".repeat(200),
    });
    // the largest event the schema takes is far under the cap
    expect(
      findingDescription(big as NonNullable<typeof big>, "N".repeat(80), "UTC").length,
    ).toBeLessThan(2500);
  });
});

describe("findings: one open request per asset and key (contracts §151.2)", () => {
  it("the same key while its request is open writes nothing: accepted, the same request_id, repeat — also while a work order is open, in progress or on hold", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    expect(resultsOf(await send(w, m, [openedEv("o1", AT)]))).toEqual([
      { event_id: "o1", status: "accepted", request_id: id },
    ]);
    w.s.clock.advance(MIN);
    const ops = w.s.runtime.authority.log.length;
    const again = await send(w, m, [
      openedEv("o2", AT + 5 * MIN),
      openedEv("o3", AT + 6 * MIN, { severity: "critical", message: "Changed. Look again." }),
    ]);
    expect(resultsOf(again)).toEqual([
      { event_id: "o2", status: "accepted", request_id: id, repeat: true },
      { event_id: "o3", status: "accepted", request_id: id, repeat: true },
    ]);
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);
    expect(commentsOn(w, id)).toEqual([]);
    // the request keeps its first priority and text: a change of severity while open is not here
    expect(requestOf(w, id)).toMatchObject({
      priority: "medium",
      title: "Device finding: The clamp never closed after the cycle start",
    });
    // each receipt names the key and the request it stood for
    expect(
      w.s.runtime.db.all(
        "SELECT event_id, kind, status, record_id, subject FROM lk_device_event ORDER BY event_id",
      ),
    ).toEqual(
      ["o1", "o2", "o3"].map((event_id) => ({
        event_id,
        kind: "finding_opened",
        status: "accepted",
        record_id: id,
        subject: KEY,
      })),
    );

    // accepted into a work order, started, put on hold: still the key's request (a request of its own each)
    const key2 = findingId(m, "p2", AT + 20 * MIN);
    const key3 = findingId(m, "p3", AT + 21 * MIN);
    await send(w, m, [
      openedEv("p2", AT + 20 * MIN, { key: KEY2 }),
      openedEv("p3", AT + 21 * MIN, { key: KEY3 }),
    ]);
    const woOpen = await accept(w, id);
    await accept(w, key2, "in_progress");
    const woHold = await accept(w, key3, "in_progress");
    w.s.clock.advance(1000);
    await patch(w, "work_order", woHold, { status: "on_hold", hold_reason: "waiting_parts" });
    expect(workOrderCount(w)).toBe(3);
    expect(requestOf(w, id).work_order_id).toBe(woOpen);
    const back = await send(w, m, [
      openedEv("q1", AT + 30 * MIN),
      openedEv("q2", AT + 31 * MIN, { key: KEY2 }),
      openedEv("q3", AT + 32 * MIN, { key: KEY3 }),
    ]);
    expect(resultsOf(back)).toEqual([
      { event_id: "q1", status: "accepted", request_id: id, repeat: true },
      { event_id: "q2", status: "accepted", request_id: key2, repeat: true },
      { event_id: "q3", status: "accepted", request_id: key3, repeat: true },
    ]);
    expect(requestsOn(w)).toHaveLength(3);
    expect(workOrderCount(w)).toBe(3);
    for (const rid of [id, key2, key3]) expect(commentsOn(w, rid), rid).toEqual([]);
  });

  it("a person's request on the asset is not the finding's: the finding makes its own, and the person's is not touched", async () => {
    const w = await world();
    const m = await bound(w);
    const own = ulid(w.s.runtime.now());
    const res = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: own,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Clamp does not close",
          priority: "high",
          status: "new",
          reporter_id: w.techC.person_id,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const before = requestOf(w, own);
    w.s.clock.advance(MIN);
    const id = findingId(m, "o1", AT);
    const r = await send(w, m, [openedEv("o1", AT), closedEv("c1", AT + MIN)]);
    expect(resultsOf(r)).toEqual([
      { event_id: "o1", status: "accepted", request_id: id },
      { event_id: "c1", status: "accepted", request_id: id },
    ]);
    expect(
      requestsOn(w)
        .map((x) => x.id)
        .sort(),
    ).toEqual([own, id].sort());
    expect(requestOf(w, own)).toEqual(before);
    expect(commentsOn(w, own)).toEqual([]);
    expect(commentsOn(w, id)).toHaveLength(1);
  });

  it("after the request is done, rejected or removed, an opening makes a new request and leaves the old one as it was", async () => {
    const w = await world();
    const m = await bound(w);
    const at = (k: number) => AT + k * 10 * MIN;
    const r1 = findingId(m, "o1", at(1));
    await send(w, m, [openedEv("o1", at(1))]);
    // done: the work order done
    await acceptDone(w, r1);
    w.s.clock.advance(MIN);
    const r2 = findingId(m, "o2", at(2));
    expect(resultsOf(await send(w, m, [openedEv("o2", at(2))]))).toEqual([
      { event_id: "o2", status: "accepted", request_id: r2 },
    ]);
    // rejected
    w.s.clock.advance(MIN);
    await reject(w, r2);
    const r3 = findingId(m, "o3", at(3));
    expect(resultsOf(await send(w, m, [openedEv("o3", at(3))]))).toEqual([
      { event_id: "o3", status: "accepted", request_id: r3 },
    ]);
    // removed
    w.s.clock.advance(MIN);
    await removeRequest(w, r3);
    const r4 = findingId(m, "o4", at(4));
    expect(resultsOf(await send(w, m, [openedEv("o4", at(4))]))).toEqual([
      { event_id: "o4", status: "accepted", request_id: r4 },
    ]);
    // a closed work order ends the request's life as well
    w.s.clock.advance(MIN);
    await acceptDone(w, r4, "closed");
    const r5 = findingId(m, "o5", at(5));
    expect(resultsOf(await send(w, m, [openedEv("o5", at(5))]))).toEqual([
      { event_id: "o5", status: "accepted", request_id: r5 },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([r1, r2, r4, r5]);
    // none of the old ones was commented or changed by the new opening
    for (const id of [r1, r2, r3, r4, r5]) expect(commentsOn(w, id), id).toEqual([]);
    expect(requestOf(w, r2).status).toBe("rejected");
    expect(requestOf(w, r1).status).toBe("accepted");
    expect(requestOf(w, r5).status).toBe("new");
    // the bridge made requests only: the work orders are the two the test made
    expect(workOrderCount(w)).toBe(2);
    // and the new request is the key's request from now on
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [closedEv("c1", at(6))]))[0]).toEqual({
      event_id: "c1",
      status: "accepted",
      request_id: r5,
    });
    expect(commentsOn(w, r5)).toHaveLength(1);
    expect(commentsOn(w, r4)).toEqual([]);
  });

  it("a device connected again, or the next device, finds the asset's request; the same key on another asset has its own", async () => {
    const w = await world();
    const m1 = await bound(w);
    const r1 = findingId(m1, "o1", AT);
    await send(w, m1, [openedEv("o1", AT)]);

    // the link is revoked and the device connected again: a new link finds the old request
    w.s.clock.advance(MIN);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m1.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const m2 = await bound(w);
    expect(m2.device.id).not.toBe(m1.device.id);
    expect(resultsOf(await send(w, m2, [openedEv("n1", AT + 5 * MIN)]))).toEqual([
      { event_id: "n1", status: "accepted", request_id: r1, repeat: true },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([r1]);
    // the new link's closing comments on the old link's request
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m2, [closedEv("n2", AT + 10 * MIN)]))).toEqual([
      { event_id: "n2", status: "accepted", request_id: r1 },
    ]);
    expect(bodiesOn(w, r1)).toEqual([
      "LineKeeper no longer sees this since 2026-09-15 14:15. Close the request when the cause is fixed.",
    ]);
    const commentOps = commentsOn(w, r1).map((c) => lkMetaOf(opsOf(w, c.entity_id)[0]?.op.payload));
    expect(commentOps).toEqual([{ link: m2.device.id }]);

    // the next device on the asset: the finding comes back, on the same request
    w.s.clock.advance(MIN);
    await w.admin.fetch(`/api/admin/lk-devices/${m2.device.id}`, { method: "DELETE" });
    const m3 = await link(w);
    expect((await hello(w, m3, { device_id: OTHER_DEVICE })).status).toBe(200);
    const back = await send(w, m3, [openedEv("x1", AT + 20 * MIN)], { device_id: OTHER_DEVICE });
    expect(resultsOf(back)).toEqual([
      { event_id: "x1", status: "accepted", request_id: r1, repeat: true },
    ]);
    expect(bodiesOn(w, r1)).toEqual([
      "LineKeeper no longer sees this since 2026-09-15 14:15. Close the request when the cause is fixed.",
      "LineKeeper sees this again since 2026-09-15 14:25.",
    ]);
    // once a person has rejected it, the next device opens a request of its own
    w.s.clock.advance(MIN);
    await reject(w, r1);
    const r3 = findingId(m3, "x2", AT + 30 * MIN);
    expect(
      resultsOf(await send(w, m3, [openedEv("x2", AT + 30 * MIN)], { device_id: OTHER_DEVICE })),
    ).toEqual([{ event_id: "x2", status: "accepted", request_id: r3 }]);

    // the same key on another asset: its own request, its own comments
    const mo = await bound(w, w.other);
    const ro = findingId(mo, "o1", AT);
    expect(resultsOf(await send(w, mo, [openedEv("o1", AT)]))).toEqual([
      { event_id: "o1", status: "accepted", request_id: ro },
    ]);
    expect(requestsOn(w, w.other).map((x) => x.id)).toEqual([ro]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([r1, r3]);
    w.s.clock.advance(MIN);
    await send(w, mo, [closedEv("c1", AT + 40 * MIN)]);
    expect(commentsOn(w, ro)).toHaveLength(1);
    expect(commentsOn(w, r3)).toEqual([]);
    // another key on the first asset is not that key's request either
    expect(
      resultsOf(
        await send(w, m3, [closedEv("x3", AT + 41 * MIN, KEY2)], { device_id: OTHER_DEVICE }),
      ),
    ).toEqual([{ event_id: "x3", status: "ignored", reason: "no_finding" }]);
  });

  it("a request a person reopened is joined instead of a second one, and so is one named by a receipt with an older stamp", async () => {
    const w = await world();
    const m = await bound(w);
    const at = (k: number) => AT + k * MIN;
    // a rejected request, a new one for the key, then a person reopens the first: two are open, by their hand
    const r1 = findingId(m, "o1", at(10));
    await send(w, m, [openedEv("o1", at(10))]);
    await reject(w, r1);
    w.s.clock.advance(MIN);
    const r2 = findingId(m, "o2", at(20));
    await send(w, m, [openedEv("o2", at(20))]);
    w.s.clock.advance(MIN);
    await patch(w, "request", r1, { status: "new", reject_reason: null });
    // the bridge does not make a third: the last receipt's request is open, it goes on with that
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [openedEv("o3", at(30))]))).toEqual([
      { event_id: "o3", status: "accepted", request_id: r2, repeat: true },
    ]);
    // the last receipt's request is rejected now; the one a person reopened is open, so it is the key's
    await reject(w, r2);
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [openedEv("o4", at(40))]))).toEqual([
      { event_id: "o4", status: "accepted", request_id: r1, repeat: true },
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([r1, r2]);

    // a stamp older than the receipts' (a device whose clock was set back): still one open request
    const m2asset = await seedAsset(w.s, w.site, "Capper");
    const mb = await bound(w, m2asset);
    const b1 = findingId(mb, "o1", at(60));
    await send(w, mb, [openedEv("o1", at(60))]);
    await reject(w, b1);
    w.s.clock.advance(MIN);
    const b2 = findingId(mb, "o2", at(30));
    expect(resultsOf(await send(w, mb, [openedEv("o2", at(30))]))).toEqual([
      { event_id: "o2", status: "accepted", request_id: b2 },
    ]);
    w.s.clock.advance(MIN);
    // the latest receipt by stamp is the rejected request's, the older one's request is open
    expect(resultsOf(await send(w, mb, [openedEv("o3", at(90))]))).toEqual([
      { event_id: "o3", status: "accepted", request_id: b2, repeat: true },
    ]);
    expect(requestsOn(w, m2asset).map((x) => x.id)).toEqual([b1, b2]);
  });
});

describe("findings: the key's last receipt (contracts §151.2)", () => {
  it("it is the latest by `at`, then by arrival: a closing stamped before the opening does not make the opening a coming back, and a tie goes to the one that arrived last", async () => {
    const w = await world();
    const m = await bound(w);
    const at = (k: number) => AT + k * MIN;
    const id = findingId(m, "o1", at(100));
    await send(w, m, [openedEv("o1", at(100))]);
    // a closing stamped before the opening, arriving after it: the latest receipt by stamp is still the opening
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [closedEv("c1", at(50))]))[0]).toEqual({
      event_id: "c1",
      status: "accepted",
      request_id: id,
    });
    expect(bodiesOn(w, id)).toEqual([
      "LineKeeper no longer sees this since 2026-09-15 14:55. Close the request when the cause is fixed.",
    ]);
    // so an opening stamped between them finds the opening: nothing to say
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [openedEv("o2", at(60))]))[0]).toEqual({
      event_id: "o2",
      status: "accepted",
      request_id: id,
      repeat: true,
    });
    expect(commentsOn(w, id)).toHaveLength(1);

    // the same stamp, one batch: the closing arrived first, so the opening after it is a coming back
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [closedEv("c2", at(200)), openedEv("o3", at(200))]))).toEqual(
      [
        { event_id: "c2", status: "accepted", request_id: id },
        { event_id: "o3", status: "accepted", request_id: id, repeat: true },
      ],
    );
    expect(bodiesOn(w, id).sort()).toEqual(
      [
        "LineKeeper no longer sees this since 2026-09-15 14:55. Close the request when the cause is fixed.",
        "LineKeeper no longer sees this since 2026-09-15 17:25. Close the request when the cause is fixed.",
        "LineKeeper sees this again since 2026-09-15 17:25.",
      ].sort(),
    );
    // the opening arrived last of the two at 200: it is the key's last receipt, so a closing comments again
    w.s.clock.advance(MIN);
    expect(resultsOf(await send(w, m, [closedEv("c3", at(250))]))[0]).toEqual({
      event_id: "c3",
      status: "accepted",
      request_id: id,
    });
    expect(commentsOn(w, id)).toHaveLength(4);
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);
  });
});

describe("findings: finding_closed is a comment (contracts §151.3–151.4)", () => {
  it("one comment on the request, by the system actor with _lk, and nothing else: the request stays as it was and no work order is made", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    await send(w, m, [openedEv("o1", AT)]);
    const before = requestOf(w, id);
    w.s.clock.advance(MIN);
    const r = await send(w, m, [closedEv("c1", AT + 30 * MIN)]);
    expect(resultsOf(r)).toEqual([{ event_id: "c1", status: "accepted", request_id: id }]);

    expect(requestOf(w, id)).toEqual(before);
    const comments = commentsOn(w, id);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.fields).toMatchObject({
      entity: "request",
      entity_id: id,
      body: "LineKeeper no longer sees this since 2026-09-15 14:35. Close the request when the cause is fixed.",
      by: SYSTEM_ACTOR_ID,
      at: w.s.clock.now(),
    });
    const op = opsOf(w, comments[0]?.entity_id ?? "")[0]?.op;
    expect(op?.kind).toBe("append");
    expect(op?.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(lkMetaOf(op?.payload)).toEqual({ link: m.device.id });
    expect(op?.result.status).toBe("accepted");
    // the request has the one op of its creation; no work order, no stop
    expect(opsOf(w, id)).toHaveLength(1);
    expect(workOrderCount(w)).toBe(0);
    expect(
      w.s.runtime.db.all(
        "SELECT kind, at, status, reason, record_id, subject FROM lk_device_event WHERE event_id = 'c1'",
      ),
    ).toEqual([
      {
        kind: "finding_closed",
        at: AT + 30 * MIN,
        status: "accepted",
        reason: null,
        record_id: id,
        subject: KEY,
      },
    ]);
    // a manager pulls the comment with the request
    await w.managerC.sync();
    expect(w.managerC.node.get("comment", comments[0]?.entity_id ?? "")?.fields).toMatchObject({
      entity: "request",
      entity_id: id,
      body: "LineKeeper no longer sees this since 2026-09-15 14:35. Close the request when the cause is fixed.",
    });
  });

  it("a finding that comes back says so on the same request: open, close, open, close is one request and three comments", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    const t = (k: number) => AT + k * 5 * MIN;
    const step = async (events: Json[]) => {
      w.s.clock.advance(MIN);
      return resultsOf(await send(w, m, events));
    };
    expect(await step([openedEv("o1", t(0))])).toEqual([
      { event_id: "o1", status: "accepted", request_id: id },
    ]);
    expect(await step([closedEv("c1", t(2))])).toEqual([
      { event_id: "c1", status: "accepted", request_id: id },
    ]);
    // back again: one comment, repeat
    expect(await step([openedEv("o2", t(4))])).toEqual([
      { event_id: "o2", status: "accepted", request_id: id, repeat: true },
    ]);
    // still open: nothing more
    expect(await step([openedEv("o3", t(5))])).toEqual([
      { event_id: "o3", status: "accepted", request_id: id, repeat: true },
    ]);
    expect(await step([closedEv("c2", t(6))])).toEqual([
      { event_id: "c2", status: "accepted", request_id: id },
    ]);
    // closed twice in a row: the second is no_finding, no comment
    expect(await step([closedEv("c3", t(7))])).toEqual([
      { event_id: "c3", status: "ignored", reason: "no_finding" },
    ]);
    expect(bodiesOn(w, id)).toEqual([
      "LineKeeper no longer sees this since 2026-09-15 14:15. Close the request when the cause is fixed.",
      "LineKeeper sees this again since 2026-09-15 14:25.",
      "LineKeeper no longer sees this since 2026-09-15 14:35. Close the request when the cause is fixed.",
    ]);
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);
    expect(requestOf(w, id).status).toBe("new");
    expect(workOrderCount(w)).toBe(0);
  });

  it("a request the person has closed is commented on and not reopened; the next opening after the closing makes a new request", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    await send(w, m, [openedEv("o1", AT)]);
    await reject(w, id);
    w.s.clock.advance(MIN);
    // the request is rejected: still live, so the closing comments on it
    expect(resultsOf(await send(w, m, [closedEv("c1", AT + 10 * MIN)]))).toEqual([
      { event_id: "c1", status: "accepted", request_id: id },
    ]);
    expect(requestOf(w, id).status).toBe("rejected");
    expect(commentsOn(w, id)).toHaveLength(1);
    // the finding comes back: the last receipt is that closing, the request is rejected: a new one
    w.s.clock.advance(MIN);
    const next = findingId(m, "o2", AT + 20 * MIN);
    expect(resultsOf(await send(w, m, [openedEv("o2", AT + 20 * MIN)]))).toEqual([
      { event_id: "o2", status: "accepted", request_id: next },
    ]);
    expect(commentsOn(w, id)).toHaveLength(1);
    expect(requestOf(w, id).status).toBe("rejected");

    // a done request: the same
    w.s.clock.advance(MIN);
    await acceptDone(w, next);
    expect(resultsOf(await send(w, m, [closedEv("c2", AT + 30 * MIN)]))[0]).toEqual({
      event_id: "c2",
      status: "accepted",
      request_id: next,
    });
    expect(requestOf(w, next).status).toBe("accepted");
  });

  it("no_finding: nothing opened, closed already, or the request removed — stored with the key, a resend says the same, nothing is written", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(MIN);
    // never opened
    const ops0 = w.s.runtime.authority.log.length;
    const first = await send(w, m, [closedEv("c0", AT)]);
    expect(resultsOf(first)).toEqual([{ event_id: "c0", status: "ignored", reason: "no_finding" }]);
    expect(w.s.runtime.authority.log).toHaveLength(ops0);
    expect(
      w.s.runtime.db.all(
        "SELECT kind, status, reason, record_id, subject FROM lk_device_event WHERE event_id = 'c0'",
      ),
    ).toEqual([
      {
        kind: "finding_closed",
        status: "ignored",
        reason: "no_finding",
        record_id: null,
        subject: KEY,
      },
    ]);
    expect(resultsOf(await send(w, m, [closedEv("c0", AT)]))).toEqual([
      { event_id: "c0", status: "duplicate", reason: "no_finding" },
    ]);

    // closed already: the second closing
    const id = findingId(m, "o1", AT + MIN);
    await send(w, m, [openedEv("o1", AT + MIN), closedEv("c1", AT + 2 * MIN)]);
    expect(resultsOf(await send(w, m, [closedEv("c2", AT + 3 * MIN)]))[0]).toEqual({
      event_id: "c2",
      status: "ignored",
      reason: "no_finding",
    });
    expect(commentsOn(w, id)).toHaveLength(1);

    // the request removed: nothing to comment on
    const second = findingId(m, "o2", AT + 4 * MIN);
    await send(w, m, [openedEv("o2", AT + 4 * MIN, { key: KEY2 })]);
    await removeRequest(w, second);
    expect(resultsOf(await send(w, m, [closedEv("c3", AT + 5 * MIN, KEY2)]))[0]).toEqual({
      event_id: "c3",
      status: "ignored",
      reason: "no_finding",
    });
    expect(commentsOn(w, second)).toEqual([]);
    // a key that was never opened is none either
    expect(resultsOf(await send(w, m, [closedEv("c4", AT + 6 * MIN, KEY3)]))[0]?.reason).toBe(
      "no_finding",
    );
    // a closing never removes, closes or changes anything
    expect(requestOf(w, id).status).toBe("new");
    expect(workOrderCount(w)).toBe(0);
  });

  it("the device is told nothing of findings: GET /requests answers help requests only", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    await send(w, m, [openedEv("o1", AT), closedEv("c1", AT + MIN)]);
    expect(askedOf(await getRequests(w, m, [id]))).toEqual([]);
    // a help request on the same link is answered as ever
    const press = helpId(m, "h1", AT + 20 * MIN);
    await send(w, m, [help("h1", AT + 20 * MIN)]);
    expect(askedOf(await getRequests(w, m, [id, press])).map((x) => x.id)).toEqual([press]);
  });
});

describe("findings: resends, derived ids, refusals and the events checked (contracts §151.1–151.2)", () => {
  it("a duplicate repeats request_id, and repeat for a joined opening; the same id with other content is event_id_reused; the resends write nothing", async () => {
    const w = await world();
    const m = await bound(w);
    const id = findingId(m, "o1", AT);
    const batch = [openedEv("o1", AT), openedEv("o2", AT + MIN), closedEv("c1", AT + 2 * MIN)];
    const first = await send(w, m, batch);
    expect(resultsOf(first)).toEqual([
      { event_id: "o1", status: "accepted", request_id: id },
      { event_id: "o2", status: "accepted", request_id: id, repeat: true },
      { event_id: "c1", status: "accepted", request_id: id },
    ]);
    const ops = w.s.runtime.authority.log.length;
    const again = await send(w, m, [...batch, openedEv("o1", AT, { message: "Other" })]);
    expect(resultsOf(again)).toEqual([
      { event_id: "o1", status: "duplicate", request_id: id },
      { event_id: "o2", status: "duplicate", request_id: id, repeat: true },
      { event_id: "c1", status: "duplicate", request_id: id },
      { event_id: "o1", status: "ignored", reason: "event_id_reused" },
    ]);
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(commentsOn(w, id)).toHaveLength(1);
    // a closing's id reused for an opening is reused too
    expect(resultsOf(await send(w, m, [openedEv("c1", AT + 2 * MIN)]))[0]).toEqual({
      event_id: "c1",
      status: "ignored",
      reason: "event_id_reused",
    });
  });

  it("a request with the derived id already in the store is not made again, and a comment with the derived id is not written twice", async () => {
    const w = await world();
    const m = await bound(w);
    // what a crash between the push and the receipt leaves: the request, with no receipt
    const id = findingId(m, "o1", AT);
    const made = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: id,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Device finding: The clamp never closed",
          priority: "medium",
          status: "new",
          reporter_id: null,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const ops = w.s.runtime.authority.log.length;
    expect(resultsOf(await send(w, m, [openedEv("o1", AT)]))).toEqual([
      { event_id: "o1", status: "accepted", request_id: id },
    ]);
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(requestsOn(w).map((x) => x.id)).toEqual([id]);
    expect(
      w.s.runtime.db.all("SELECT record_id, subject FROM lk_device_event WHERE event_id = 'o1'"),
    ).toEqual([{ record_id: id, subject: KEY }]);
    // a resend is a duplicate of a new request, not of a joined one
    expect(resultsOf(await send(w, m, [openedEv("o1", AT)]))[0]).toEqual({
      event_id: "o1",
      status: "duplicate",
      request_id: id,
    });

    // the comments the closing and the coming back derive, written as the code derives them
    const put = async (commentId: string, body: string) => {
      const res = await w.s.runtime.instanceOps([
        {
          entity: "comment",
          entity_id: commentId,
          kind: "append",
          payload: {
            entity: "request",
            entity_id: id,
            body,
            by: SYSTEM_ACTOR_ID,
            at: w.s.runtime.now(),
            _lk: { link: m.device.id },
          },
        },
      ]);
      expect(res.rejected).toEqual([]);
    };
    const closeAt = AT + 5 * MIN;
    await put(
      derivedUlid(closeAt, `lk-finding-closed|${m.device.id}|c1`),
      "LineKeeper no longer sees this since 2026-09-15 14:10. Close the request when the cause is fixed.",
    );
    expect(commentsOn(w, id)).toHaveLength(1);
    expect(resultsOf(await send(w, m, [closedEv("c1", closeAt)]))).toEqual([
      { event_id: "c1", status: "accepted", request_id: id },
    ]);
    expect(commentsOn(w, id)).toHaveLength(1);
    const backAt = AT + 10 * MIN;
    await put(
      derivedUlid(backAt, `lk-finding-again|${m.device.id}|o2`),
      "LineKeeper sees this again since 2026-09-15 14:15.",
    );
    expect(commentsOn(w, id)).toHaveLength(2);
    expect(resultsOf(await send(w, m, [openedEv("o2", backAt)]))).toEqual([
      { event_id: "o2", status: "accepted", request_id: id, repeat: true },
    ]);
    expect(commentsOn(w, id)).toHaveLength(2);
  });

  it("a refused create or comment is ignored as rejected with the authority's reason, stored, and a resend repeats it; the refused opening is no receipt the key can lean on", async () => {
    const w = await world();
    const m = await bound(w);
    const refuse = (reason: string) =>
      vi.spyOn(w.s.runtime, "instanceOps").mockResolvedValue({
        accepted: [],
        rejected: [{ op_id: "x", reason }],
        epoch: "",
        seq_high: 0,
        receipts: [],
      });
    const spy = refuse("site gone");
    expect(resultsOf(await send(w, m, [openedEv("o1", AT)]))).toEqual([
      { event_id: "o1", status: "ignored", reason: "rejected", detail: "site gone" },
    ]);
    expect(resultsOf(await send(w, m, [openedEv("o1", AT)]))).toEqual([
      { event_id: "o1", status: "duplicate", reason: "rejected" },
    ]);
    spy.mockRestore();
    expect(requestsOn(w)).toEqual([]);
    expect(
      w.s.runtime.db.all(
        "SELECT status, reason, record_id, subject FROM lk_device_event WHERE event_id = 'o1'",
      ),
    ).toEqual([{ status: "ignored", reason: "rejected", record_id: null, subject: KEY }]);
    // the next opening makes the request: the refused one stood for nothing
    const id = findingId(m, "o2", AT + MIN);
    expect(resultsOf(await send(w, m, [openedEv("o2", AT + MIN)]))).toEqual([
      { event_id: "o2", status: "accepted", request_id: id },
    ]);

    // a comment refused: the closing is ignored, the request keeps its place as the key's
    const again = refuse("comment refused");
    expect(resultsOf(await send(w, m, [closedEv("c1", AT + 2 * MIN)]))).toEqual([
      { event_id: "c1", status: "ignored", reason: "rejected", detail: "comment refused" },
    ]);
    again.mockRestore();
    expect(commentsOn(w, id)).toEqual([]);
    expect(resultsOf(await send(w, m, [closedEv("c2", AT + 3 * MIN)]))).toEqual([
      { event_id: "c2", status: "accepted", request_id: id },
    ]);
    expect(commentsOn(w, id)).toHaveLength(1);
  });

  it("a schema error is invalid_event and stores nothing: a bad key, a severity that never travels, a missing or null property, too many candidates or characters; a stamp too far ahead is in_future", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - MIN;
    const base = openedEv("x", at);
    const bad: Array<[string, Json]> = [
      ["no key", { ...base, event_id: "b1", key: undefined }],
      ["key with a space", { ...base, event_id: "b2", key: "a b" }],
      ["key 65", { ...base, event_id: "b3", key: "k".repeat(65) }],
      ["key empty", { ...base, event_id: "b4", key: "" }],
      ["severity info", { ...base, event_id: "b5", severity: "info" }],
      ["no severity", { ...base, event_id: "b6", severity: undefined }],
      ["no message", { ...base, event_id: "b7", message: undefined }],
      ["message 501", { ...base, event_id: "b8", message: "m".repeat(501) }],
      ["no code", { ...base, event_id: "b9", code: undefined }],
      ["code 65", { ...base, event_id: "b10", code: "c".repeat(65) }],
      ["no candidates", { ...base, event_id: "b11", candidates: undefined }],
      ["6 candidates", { ...base, event_id: "b12", candidates: ["a", "b", "c", "d", "e", "f"] }],
      ["subject null", { ...base, event_id: "b13", subject: null }],
      ["upstream 121", { ...base, event_id: "b14", upstream: "u".repeat(121) }],
      ["check_first null", { ...base, event_id: "b15", check_first: null }],
      ["wrong type", { ...base, event_id: "b16", at: "now" }],
      ["closed without key", { ...closedEv("b17", at), key: undefined }],
      ["closed with a bad key", closedEv("b18", at, "no good")],
      ["closed key null", { ...closedEv("b19", at), key: null }],
    ];
    const r = await send(
      w,
      m,
      bad.map(([, e]) => e),
    );
    expect(resultsOf(r).map((x) => [x.event_id, x.status, x.reason])).toEqual(
      bad.map(([, e]) => [e.event_id, "ignored", "invalid_event"]),
    );
    expect(requestsOn(w)).toEqual([]);
    expect(receipts(w, m.device.id)).toEqual([]);
    const late = await send(w, m, [
      openedEv("late", w.s.clock.now() + 60_001),
      closedEv("late2", w.s.clock.now() + 60_001),
    ]);
    expect(resultsOf(late).map((x) => [x.status, x.reason])).toEqual([
      ["ignored", "in_future"],
      ["ignored", "in_future"],
    ]);
    // at the edge of the slack it is accepted; the largest event the schema takes is taken
    const edge = await send(w, m, [
      openedEv("edge", w.s.clock.now() + 60_000, {
        key: "k".repeat(64),
        code: "c".repeat(64),
        message: "m".repeat(500),
        subject: "s".repeat(120),
        upstream: "u".repeat(120),
        downstream: "d".repeat(120),
        candidates: Array.from({ length: 5 }, () => "k".repeat(120)),
        check_first: "f".repeat(200),
      }),
    ]);
    expect(resultsOf(edge)[0]?.status).toBe("accepted");
    const id = findingId(m, "edge", w.s.clock.now() + 60_000);
    expect(String(requestOf(w, id).description).length).toBeLessThan(2500);
    expect(String(requestOf(w, id).title).length).toBeLessThanOrEqual(136);
  });

  it("the hello lists both kinds in accepts; an event of another kind is still unknown_kind", async () => {
    const w = await world();
    const m = await link(w);
    const h = await hello(w, m);
    expect((h.body as { accepts: string[] }).accepts).toEqual([
      "run_state",
      "stop_cause",
      "help_request",
      "counter",
      "finding_opened",
      "finding_closed",
      "readiness",
      "map_status",
      "drawing_parts",
    ]);
    const r = await send(w, m, [{ event_id: "k1", kind: "finding_changed", at: 1 }]);
    expect(resultsOf(r)[0]).toMatchObject({ status: "ignored", reason: "unknown_kind" });
  });
});

// ----- random openings, closings, triage and resends (property) ---------------------------------

describe("whatever the openings, closings, triage steps and resends, a key has one open request per asset and the bridge only comments (contracts §151.2–151.4)", () => {
  type Step =
    | { kind: "open"; key: number; gap: number; jitter: number; severity: "warning" | "critical" }
    | { kind: "close"; key: number; gap: number; jitter: number }
    | { kind: "triage"; step: "reject" | "reopen" | "advance" | "remove"; pick: number };

  it("a new request only while none of the key's is open, at most one per key in a batch, no comment on a removed request, every comment the system actor's, no work order made", async () => {
    const w = await world();
    const keys = [KEY, KEY2, KEY3];
    const NO_LONGER =
      /^LineKeeper no longer sees this since \d{4}-\d\d-\d\d \d\d:\d\d\. Close the request when the cause is fixed\.$/;
    const AGAIN = /^LineKeeper sees this again since \d{4}-\d\d-\d\d \d\d:\d\d\.$/;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("open" as const),
              key: fc.nat(2),
              gap: fc.integer({ min: 0, max: 20 }),
              jitter: fc.integer({ min: -30, max: 30 }),
              severity: fc.constantFrom("warning" as const, "critical" as const),
            }),
            fc.record({
              kind: fc.constant("close" as const),
              key: fc.nat(2),
              gap: fc.integer({ min: 0, max: 20 }),
              jitter: fc.integer({ min: -30, max: 30 }),
            }),
            fc.record({
              kind: fc.constant("triage" as const),
              step: fc.constantFrom("reject", "reject", "reopen", "advance", "advance", "remove"),
              pick: fc.nat(5),
            }),
          ),
          { minLength: 4, maxLength: 26 },
        ),
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 26 }),
        fc.array(fc.array(fc.nat(1000), { maxLength: 2 }), { minLength: 26, maxLength: 26 }),
        async (steps: Step[], sizes, picks) => {
          const asset = await seedAsset(w.s, w.site, "Finding run");
          const m = await bound(w, asset);
          const store = w.s.runtime.authority.store;
          const base = w.s.clock.now() - 700 * MIN;
          const woBefore = workOrderCount(w);
          let woMade = 0;
          let t = base;
          let n = 0;
          let batchNo = 0;
          let pending: Json[] = [];
          const sent: Json[] = [];
          const firstAnswer = new Map<string, LkEventResult>();
          const requests: string[] = [];
          let closings = 0;
          // the model of «the key's last receipt» (by stamp, then arrival) and the comings back it implies
          const receiptsOf = new Map<string, Array<{ kind: string; at: number; rid: string }>>();
          let comingsBack = 0;

          const removed = (id: string): boolean => {
            const st = store.get("request", id);
            return st?.cls !== "editable" || Boolean(st.fields.deleted_at);
          };
          // open = new, or accepted into a work order that is not done, closed or removed (§149.4)
          const isOpen = (id: string): boolean => {
            const st = store.get("request", id);
            if (st?.cls !== "editable" || st.fields.deleted_at) return false;
            if (st.fields.status === "new") return true;
            if (st.fields.status !== "accepted") return false;
            const woId = st.fields.work_order_id;
            const wo = typeof woId === "string" ? store.get("work_order", woId) : undefined;
            if (wo?.cls !== "editable") return true;
            if (wo.fields.deleted_at) return false;
            return !["done", "closed"].includes(String(wo.fields.status));
          };
          // the requests the accepted receipts of a key name
          const requestsOfKey = (key: string): string[] =>
            w.s.runtime.db
              .all<{ record_id: string }>(
                `SELECT DISTINCT e.record_id AS record_id FROM lk_device_event e
                   JOIN lk_device_link l ON l.id = e.link_id
                   WHERE l.asset_id = $asset AND e.subject = $key AND e.status = 'accepted'
                     AND e.record_id IS NOT NULL`,
                { asset, key },
              )
              .map((r) => r.record_id);
          const openCount = (key: string): number => requestsOfKey(key).filter(isOpen).length;

          const flush = async () => {
            if (pending.length === 0) return;
            const fresh = pending;
            pending = [];
            const again = (picks[batchNo % picks.length] ?? [])
              .map((p) => sent[p % Math.max(1, sent.length)])
              .filter((x): x is Json => x !== undefined);
            const batch = [...again, ...fresh];
            batchNo += 1;
            // the link's rate limit is per minute of the (manual) clock
            w.s.clock.advance(LK_LINK_WINDOW_MS + 1);
            const openBefore = keys.map(openCount);
            const removedBefore = new Map(
              requests.filter(removed).map((id) => [id, commentsOn(w, id).length]),
            );
            const r = await send(w, m, batch);
            expect(r.status).toBe(200);
            const created = new Map<string, number>();
            resultsOf(r).forEach((res, k) => {
              const event = batch[k] as Json;
              const id = String(event.event_id);
              const known = firstAnswer.get(id);
              if (known) {
                expect(res.status, `a resend of ${id}`).toBe("duplicate");
                expect(res.request_id, `a resend of ${id}`).toBe(known.request_id);
                expect(res.repeat, `a resend of ${id}`).toBe(known.repeat);
                expect(res.reason, `a resend of ${id}`).toBe(known.reason);
                return;
              }
              firstAnswer.set(id, res);
              sent.push(event);
              const key = String(event.key);
              const seen = receiptsOf.get(key) ?? [];
              receiptsOf.set(key, seen);
              // the latest by stamp; of equal stamps the one that arrived last (the list is in arrival order)
              const last = seen.reduce<(typeof seen)[number] | undefined>(
                (best, x) => (best === undefined || x.at >= best.at ? x : best),
                undefined,
              );
              if (res.status === "accepted") {
                seen.push({
                  kind: String(event.kind),
                  at: Number(event.at),
                  rid: res.request_id ?? "",
                });
              }
              if (event.kind === "finding_opened") {
                expect(res.status, id).toBe("accepted");
                const rid = res.request_id ?? "";
                expect(rid, id).not.toBe("");
                if (res.repeat === true) {
                  expect(isOpen(rid), `${id} joins ${rid}, which must be open`).toBe(true);
                  // it says so when the key's last receipt was a closing of this very request
                  if (last?.kind === "finding_closed" && last.rid === rid) comingsBack += 1;
                } else {
                  expect(rid).toBe(findingId(m, id, Number(event.at)));
                  expect(requests).not.toContain(rid);
                  requests.push(rid);
                  created.set(key, (created.get(key) ?? 0) + 1);
                }
              } else if (res.status === "accepted") {
                closings += 1;
                expect(res.request_id, id).toBeDefined();
                expect(res.repeat, id).toBeUndefined();
                expect(removed(res.request_id ?? ""), `${id} comments on a live request`).toBe(
                  false,
                );
              } else {
                expect(res, id).toEqual({ event_id: id, status: "ignored", reason: "no_finding" });
              }
            });
            keys.forEach((key, ki) => {
              const made = created.get(key) ?? 0;
              expect(made, `${key}: at most one new request in a batch`).toBeLessThanOrEqual(1);
              if (made === 1) expect(openBefore[ki], `${key}: new while one was open`).toBe(0);
              // the bridge never raises the number of open requests of a key past one, or past what people left
              expect(openCount(key), `${key}: open requests`).toBeLessThanOrEqual(
                Math.max(1, openBefore[ki] ?? 0),
              );
            });
            for (const [id, count] of removedBefore) {
              expect(commentsOn(w, id), `a comment on removed ${id}`).toHaveLength(count);
            }
          };

          for (const step of steps) {
            if (step.kind === "open" || step.kind === "close") {
              t += step.gap * MIN;
              const key = keys[step.key] ?? KEY;
              const at = t + step.jitter * MIN;
              pending.push(
                step.kind === "open"
                  ? openedEv(`e${n}`, at, { key, severity: step.severity })
                  : closedEv(`e${n}`, at, key),
              );
              n += 1;
              if (pending.length >= (sizes[batchNo % sizes.length] ?? 1)) await flush();
              continue;
            }
            await flush();
            // one of the newest requests: reject it, reopen it, move it one step along, or remove it
            const list = requests;
            const id = list[list.length - 1 - (step.pick % Math.min(4, Math.max(1, list.length)))];
            if (!id) continue;
            w.s.clock.advance(1000);
            if (removed(id)) continue;
            const status = requestOf(w, id).status;
            const wo = requestOf(w, id).work_order_id as string | null;
            const woFields = wo ? store.get("work_order", wo) : undefined;
            const woStatus = woFields?.cls === "editable" ? woFields.fields.status : null;
            if (step.step === "reject" && status === "new") await reject(w, id);
            else if (step.step === "reopen" && status === "rejected") {
              await patch(w, "request", id, { status: "new", reject_reason: null });
            } else if (step.step === "remove") await removeRequest(w, id);
            else if (step.step === "advance") {
              if (status === "new") {
                await accept(w, id);
                woMade += 1;
              } else if (woStatus === "open" && wo) {
                await patch(w, "work_order", wo, { status: "in_progress" });
              } else if (woStatus === "in_progress" && wo) {
                await patch(w, "work_order", wo, { status: "done" });
              }
            }
          }
          await flush();

          // the requests on the asset are those the bridge made, none twice
          expect(new Set(requests).size).toBe(requests.length);
          expect(
            requestsOn(w, asset)
              .map((x) => x.id)
              .sort(),
          ).toEqual(requests.filter((id) => !removed(id)).sort());
          // every comment is the system actor's, one of the two texts, and each closing made one
          const bodies = requests.flatMap((id) => commentsOn(w, id));
          for (const c of bodies) {
            expect(c.fields.by).toBe(SYSTEM_ACTOR_ID);
            expect(String(c.fields.body)).toMatch(
              new RegExp(`${NO_LONGER.source}|${AGAIN.source}`),
            );
          }
          expect(bodies.filter((c) => NO_LONGER.test(String(c.fields.body)))).toHaveLength(
            closings,
          );
          expect(bodies.filter((c) => AGAIN.test(String(c.fields.body)))).toHaveLength(comingsBack);
          // the bridge made requests and comments and nothing else: no update, no work order
          const mine = w.s.runtime.authority.log.filter(
            (e) => lkMetaOf(e.op.payload)?.link === m.device.id,
          );
          for (const e of mine) {
            expect(["request", "comment"]).toContain(e.op.entity);
            if (e.op.entity === "request") expect(e.op.kind).toBe("create");
            if (e.op.entity === "comment") expect(e.op.kind).toBe("append");
          }
          expect(mine.some((e) => e.op.entity === "work_order")).toBe(false);
          expect(workOrderCount(w) - woBefore).toBe(woMade);
        },
      ),
      { numRuns: 60 },
    );
  }, 240_000);
});

// ----- readiness: the device's snapshot of what it has saved (contracts §181.1) -----------------

const readyRow = (key: string, over: Json = {}): Json => ({
  key,
  label: `Row ${key}`,
  status: "saved",
  at: AT - 3_600_000,
  detail: `${key} kept`,
  ...over,
});

const readyModule = (name: string, over: Json = {}): Json => ({
  name,
  catalog: "1734-IB8",
  revision: "3.1",
  slot: "Slot 2",
  role: "io",
  ...over,
});

const readyEv = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "readiness",
  at,
  rows: [readyRow("program"), readyRow("hmi", { status: "stale" })],
  cabinet: {
    counts: { controller: 1, io: 1, drive: 0, comm: 0, other: 0 },
    modules: [
      readyModule("L1", { catalog: "1769-L33ER", slot: "Slot 0", role: "controller" }),
      readyModule("In_0"),
    ],
    more: 0,
  },
  ...over,
});

/** The snapshot a link keeps, parsed, and its time. */
const kept = (w: World, linkId: string) => {
  const row = linkRow(w, linkId);
  return {
    at: row.readiness_at,
    snapshot: row.readiness_json === null ? null : (JSON.parse(row.readiness_json) as Json),
  };
};

/** The rows of the snapshot a link keeps. */
const keptRows = (w: World, linkId: string): Json[] =>
  (kept(w, linkId).snapshot?.rows ?? []) as Json[];

const changeLogCount = (w: World): number =>
  w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM change_log")?.n ?? 0;

describe("readiness: the snapshot is kept on the link (contracts §181.1)", () => {
  it("is accepted and kept as the event without its id and kind, every string one line, a row's todo dropped; no op and no change log row", async () => {
    const w = await world();
    const m = await bound(w);
    const ops = w.s.runtime.authority.log.length;
    const logged = changeLogCount(w);
    expect(kept(w, m.device.id)).toEqual({ at: null, snapshot: null });
    const at = w.s.clock.now();
    const r = await send(w, m, [
      readyEv("r1", at, {
        rows: [
          readyRow("program", {
            label: "  PLC\tprogram \n",
            detail: "program.L5X\nkept   1.2 MB",
            todo: "Load it on the Program tab.",
          }),
          readyRow("drive", { status: "unknown", at: undefined, detail: "" }),
        ],
        cabinet: {
          counts: { controller: 1, io: 0, drive: 0, comm: 0, other: 1 },
          modules: [
            readyModule("L1\n", {
              catalog: " 1769-L33ER ",
              revision: "  ",
              slot: "Slot\t0",
              role: "controller",
            }),
            readyModule("Aux", {
              catalog: "",
              revision: undefined,
              slot: undefined,
              role: "other",
            }),
          ],
          more: 3,
        },
      }),
    ]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([{ event_id: "r1", status: "accepted" }]);
    expect(kept(w, m.device.id)).toEqual({
      at,
      snapshot: {
        rows: [
          {
            key: "program",
            label: "PLC program",
            status: "saved",
            at: AT - 3_600_000,
            detail: "program.L5X kept 1.2 MB",
          },
          { key: "drive", label: "Row drive", status: "unknown", detail: "" },
        ],
        cabinet: {
          counts: { controller: 1, io: 0, drive: 0, comm: 0, other: 1 },
          modules: [
            { name: "L1", catalog: "1769-L33ER", slot: "Slot 0", role: "controller" },
            { name: "Aux", catalog: "", role: "other" },
          ],
          more: 3,
        },
      },
    });
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(changeLogCount(w)).toBe(logged);
    expect(
      w.s.runtime.db.all(
        "SELECT event_id, kind, at, status, reason, downtime_id, record_id, subject FROM lk_device_event WHERE link_id = $id",
        { id: m.device.id },
      ),
    ).toEqual([
      {
        event_id: "r1",
        kind: "readiness",
        at,
        status: "accepted",
        reason: null,
        downtime_id: null,
        record_id: null,
        subject: null,
      },
    ]);
  });

  it("a snapshot without a cabinet is kept as it is: the cabinet of the one before is gone with it", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    await send(w, m, [readyEv("r1", at)]);
    expect(kept(w, m.device.id).snapshot).toHaveProperty("cabinet");
    expect(resultsOf(await send(w, m, [readyEv("r2", at + MIN, { cabinet: undefined })]))).toEqual([
      { event_id: "r2", status: "accepted" },
    ]);
    const now = kept(w, m.device.id);
    expect(now.at).toBe(at + MIN);
    expect(Object.keys(now.snapshot ?? {})).toEqual(["rows"]);
  });

  it("a later snapshot replaces the one before; an older or an equal one is ignored, stale_snapshot, and changes nothing; a resend is a duplicate with the reason", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    const rowsOf = (status: string) => [readyRow("program", { status })];
    expect(resultsOf(await send(w, m, [readyEv("r1", at, { rows: rowsOf("missing") })]))).toEqual([
      { event_id: "r1", status: "accepted" },
    ]);
    // later: replaces
    expect(
      resultsOf(await send(w, m, [readyEv("r2", at + MIN, { rows: rowsOf("saved") })])),
    ).toEqual([{ event_id: "r2", status: "accepted" }]);
    const second = kept(w, m.device.id);
    expect(second.at).toBe(at + MIN);
    // earlier, and equal to the kept one: stale, stored, nothing replaced
    const stale = await send(w, m, [
      readyEv("r3", at, { rows: rowsOf("stale") }),
      readyEv("r4", at + MIN, { rows: rowsOf("unknown") }),
    ]);
    expect(resultsOf(stale)).toEqual([
      { event_id: "r3", status: "ignored", reason: "stale_snapshot" },
      { event_id: "r4", status: "ignored", reason: "stale_snapshot" },
    ]);
    expect(kept(w, m.device.id)).toEqual(second);
    expect(receipts(w, m.device.id)).toEqual([
      { event_id: "r1", status: "accepted", reason: null },
      { event_id: "r2", status: "accepted", reason: null },
      { event_id: "r3", status: "ignored", reason: "stale_snapshot" },
      { event_id: "r4", status: "ignored", reason: "stale_snapshot" },
    ]);
    // a resend of the stale one, and of an accepted one, is a duplicate; the snapshot is as it was
    const again = await send(w, m, [
      readyEv("r3", at, { rows: rowsOf("stale") }),
      readyEv("r2", at + MIN, { rows: rowsOf("saved") }),
    ]);
    expect(resultsOf(again)).toEqual([
      { event_id: "r3", status: "duplicate", reason: "stale_snapshot" },
      { event_id: "r2", status: "duplicate" },
    ]);
    expect(kept(w, m.device.id)).toEqual(second);
    // the same id with other content is event_id_reused, as for every kind
    expect(
      resultsOf(await send(w, m, [readyEv("r2", at + MIN, { rows: rowsOf("missing") })]))[0],
    ).toEqual({ event_id: "r2", status: "ignored", reason: "event_id_reused" });
    expect(kept(w, m.device.id)).toEqual(second);
    // and a later one still replaces
    w.s.clock.advance(2 * MIN);
    expect(resultsOf(await send(w, m, [readyEv("r5", at + 2 * MIN)]))[0]?.status).toBe("accepted");
    expect(kept(w, m.device.id).at).toBe(at + 2 * MIN);
  });

  it("the time of the event is not the time of the snapshot's rows: a snapshot with older rows but a later at replaces", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    await send(w, m, [readyEv("r1", at, { rows: [readyRow("program", { at: at - 1000 })] })]);
    await send(w, m, [
      readyEv("r2", at + 1, { rows: [readyRow("program", { at: at - 86_400_000 })] }),
    ]);
    expect(kept(w, m.device.id).at).toBe(at + 1);
    expect(keptRows(w, m.device.id).map((r) => r.at)).toEqual([at - 86_400_000]);
  });

  it("is judged on its own: a bad one in a batch does not stop the others, and nothing of it is stored", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    const thirteen = Array.from({ length: 13 }, (_, i) => readyRow(`k${i}`));
    const cabinetOf = (n: number) => ({
      counts: { controller: 0, io: n, drive: 0, comm: 0, other: 0 },
      modules: Array.from({ length: n }, (_, i) => readyModule(`M${i}`)),
      more: 0,
    });
    const r = await send(w, m, [
      readyEv("t13", at, { rows: thirteen }),
      readyEv("t41", at, { cabinet: cabinetOf(41) }),
      readyEv("tstatus", at, { rows: [readyRow("program", { status: "ok" })] }),
      readyEv("tdup", at, { rows: [readyRow("program"), readyRow("program", { label: "Again" })] }),
      readyEv("tnull", at, { cabinet: null }),
      readyEv("tempty", at, { rows: [] }),
      readyEv("tlabel", at, { rows: [readyRow("program", { label: " \n " })] }),
      readyEv("tname", at, {
        cabinet: {
          counts: { controller: 0, io: 1, drive: 0, comm: 0, other: 0 },
          modules: [readyModule("\t ")],
          more: 0,
        },
      }),
      readyEv("tkey", at, { rows: [readyRow("Program")] }),
      readyEv("tmore", at, {
        cabinet: {
          counts: { controller: 0, io: 0, drive: 0, comm: 0, other: 0 },
          modules: [],
          more: 10_000,
        },
      }),
      readyEv("ok40", at, { cabinet: cabinetOf(40) }),
      readyEv("ok12", at + 1, {
        rows: Array.from({ length: 12 }, (_, i) => readyRow(`k${i}`)),
        cabinet: undefined,
      }),
    ]);
    expect(resultsOf(r)).toEqual([
      ...[
        "t13",
        "t41",
        "tstatus",
        "tdup",
        "tnull",
        "tempty",
        "tlabel",
        "tname",
        "tkey",
        "tmore",
      ].map((event_id) => ({ event_id, status: "ignored", reason: "invalid_event" })),
      { event_id: "ok40", status: "accepted" },
      { event_id: "ok12", status: "accepted" },
    ]);
    // an invalid event leaves no receipt (a retry is judged again); the good ones did
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["ok12", "ok40"]);
    expect(kept(w, m.device.id).at).toBe(at + 1);
    expect(keptRows(w, m.device.id)).toHaveLength(12);
  });

  it("an event from the future is in_future and stores nothing; the edge of the slack is accepted", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    expect(resultsOf(await send(w, m, [readyEv("late", now + 60_001)]))).toEqual([
      { event_id: "late", status: "ignored", reason: "in_future" },
    ]);
    expect(kept(w, m.device.id)).toEqual({ at: null, snapshot: null });
    expect(receipts(w, m.device.id)).toEqual([]);
    expect(resultsOf(await send(w, m, [readyEv("edge", now + 60_000)]))[0]?.status).toBe(
      "accepted",
    );
  });

  it("a link that has not said hello answers 409 hello_first and stores nothing; a revoked one 401", async () => {
    const w = await world();
    const m = await link(w);
    const first = await send(w, m, [readyEv("r1", w.s.clock.now())]);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ error: "hello_first" });
    expect(kept(w, m.device.id)).toEqual({ at: null, snapshot: null });
    expect(receipts(w, m.device.id)).toEqual([]);
    expect((await hello(w, m)).status).toBe(200);
    expect(resultsOf(await send(w, m, [readyEv("r1", w.s.clock.now())]))[0]?.status).toBe(
      "accepted",
    );
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const revoked = await send(w, m, [readyEv("r2", w.s.clock.now() + MIN)]);
    expect(revoked.status).toBe(401);
    expect(kept(w, m.device.id).at).toBe(w.s.clock.now());
  });

  it("each link keeps its own snapshot: a second device on the asset after a revoke starts empty", async () => {
    const w = await world();
    const m = await bound(w);
    await send(w, m, [readyEv("r1", w.s.clock.now())]);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const next = await bound(w);
    expect(next.device.id).not.toBe(m.device.id);
    expect(kept(w, next.device.id)).toEqual({ at: null, snapshot: null });
    // the older snapshot of the revoked link does not make the new device's first one stale
    w.s.clock.advance(MIN);
    const earlier = w.s.clock.now() - 10 * MIN;
    expect(resultsOf(await send(w, next, [readyEv("n1", earlier)]))[0]?.status).toBe("accepted");
  });

  it("the hello lists readiness in accepts, before map_status", async () => {
    const w = await world();
    const m = await link(w);
    const h = await hello(w, m);
    const accepts = (h.body as { accepts: string[] }).accepts;
    expect(accepts.slice(-3)).toEqual(["readiness", "map_status", "drawing_parts"]);
    expect(accepts).toHaveLength(9);
  });
});

// ----- map_status: the state of each mechanism the device's mechanics named (contracts §181.2) ---

const mapGroup = (name: string, over: Json = {}): Json => ({
  group: name,
  state: "ok",
  signals: 4,
  ...over,
});

const mapEv = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "map_status",
  at,
  groups: [
    mapGroup("Gate 2", { state: "finding", signals: 7, finding_code: "no_motion" }),
    mapGroup("Infeed", { state: "drift" }),
    mapGroup("Capper"),
  ],
  more: 0,
  ...over,
});

/** The map a link keeps, parsed, and its time. */
const keptMap = (w: World, linkId: string) => {
  const row = linkRow(w, linkId);
  return {
    at: row.map_at,
    snapshot: row.map_json === null ? null : (JSON.parse(row.map_json) as Json),
  };
};

describe("map_status: the snapshot is kept on the link (contracts §181.2)", () => {
  it("is accepted and kept as the event without its id, kind and at, every string one line, a finding code only with state finding; no op and no change log row", async () => {
    const w = await world();
    const m = await bound(w);
    const ops = w.s.runtime.authority.log.length;
    const logged = changeLogCount(w);
    expect(keptMap(w, m.device.id)).toEqual({ at: null, snapshot: null });
    const at = w.s.clock.now();
    const r = await send(w, m, [
      mapEv("m1", at, {
        groups: [
          mapGroup("  Gate\t2 \n", {
            state: "finding",
            signals: 7,
            finding_code: " no_motion\n",
          }),
          // a code on a group that is not in finding is not kept; a code of white space is none
          mapGroup("Infeed", { state: "drift", signals: 0, finding_code: "old_code" }),
          mapGroup("Capper", { state: "finding", finding_code: " \t" }),
          mapGroup("Spare"),
        ],
        more: 5,
      }),
    ]);
    expect(r.status).toBe(200);
    expect(resultsOf(r)).toEqual([{ event_id: "m1", status: "accepted" }]);
    expect(keptMap(w, m.device.id)).toEqual({
      at,
      snapshot: {
        groups: [
          { group: "Gate 2", state: "finding", signals: 7, finding_code: "no_motion" },
          { group: "Infeed", state: "drift", signals: 0 },
          { group: "Capper", state: "finding", signals: 4 },
          { group: "Spare", state: "ok", signals: 4 },
        ],
        more: 5,
      },
    });
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(changeLogCount(w)).toBe(logged);
    expect(
      w.s.runtime.db.all(
        "SELECT event_id, kind, at, status, reason, downtime_id, record_id, subject FROM lk_device_event WHERE link_id = $id",
        { id: m.device.id },
      ),
    ).toEqual([
      {
        event_id: "m1",
        kind: "map_status",
        at,
        status: "accepted",
        reason: null,
        downtime_id: null,
        record_id: null,
        subject: null,
      },
    ]);
    // nothing of the readiness side moved
    expect(kept(w, m.device.id)).toEqual({ at: null, snapshot: null });
  });

  it("empty groups are a snapshot too (no mechanism named) and replace a map that had some", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    await send(w, m, [mapEv("m1", at)]);
    expect(keptMap(w, m.device.id).snapshot?.groups).toHaveLength(3);
    expect(resultsOf(await send(w, m, [mapEv("m2", at + MIN, { groups: [], more: 0 })]))).toEqual([
      { event_id: "m2", status: "accepted" },
    ]);
    expect(keptMap(w, m.device.id)).toEqual({ at: at + MIN, snapshot: { groups: [], more: 0 } });
  });

  it("a later snapshot replaces the one before; an older or an equal one is ignored, stale_snapshot, and changes nothing; a resend is a duplicate with the reason", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    const only = (state: string) => [mapGroup("Gate 2", { state })];
    expect(resultsOf(await send(w, m, [mapEv("m1", at, { groups: only("ok") })]))).toEqual([
      { event_id: "m1", status: "accepted" },
    ]);
    // later: replaces
    expect(resultsOf(await send(w, m, [mapEv("m2", at + MIN, { groups: only("drift") })]))).toEqual(
      [{ event_id: "m2", status: "accepted" }],
    );
    const second = keptMap(w, m.device.id);
    expect(second.at).toBe(at + MIN);
    // earlier, and equal to the kept one: stale, stored, nothing replaced
    const stale = await send(w, m, [
      mapEv("m3", at, { groups: only("finding") }),
      mapEv("m4", at + MIN, { groups: only("ok") }),
    ]);
    expect(resultsOf(stale)).toEqual([
      { event_id: "m3", status: "ignored", reason: "stale_snapshot" },
      { event_id: "m4", status: "ignored", reason: "stale_snapshot" },
    ]);
    expect(keptMap(w, m.device.id)).toEqual(second);
    expect(receipts(w, m.device.id)).toEqual([
      { event_id: "m1", status: "accepted", reason: null },
      { event_id: "m2", status: "accepted", reason: null },
      { event_id: "m3", status: "ignored", reason: "stale_snapshot" },
      { event_id: "m4", status: "ignored", reason: "stale_snapshot" },
    ]);
    // a resend of the stale one, and of an accepted one, is a duplicate; the snapshot is as it was
    const again = await send(w, m, [
      mapEv("m3", at, { groups: only("finding") }),
      mapEv("m2", at + MIN, { groups: only("drift") }),
    ]);
    expect(resultsOf(again)).toEqual([
      { event_id: "m3", status: "duplicate", reason: "stale_snapshot" },
      { event_id: "m2", status: "duplicate" },
    ]);
    expect(keptMap(w, m.device.id)).toEqual(second);
    // the same id with other content is event_id_reused, as for every kind
    expect(
      resultsOf(await send(w, m, [mapEv("m2", at + MIN, { groups: only("finding") })]))[0],
    ).toEqual({ event_id: "m2", status: "ignored", reason: "event_id_reused" });
    expect(keptMap(w, m.device.id)).toEqual(second);
    // and a later one still replaces
    w.s.clock.advance(2 * MIN);
    expect(resultsOf(await send(w, m, [mapEv("m5", at + 2 * MIN)]))[0]?.status).toBe("accepted");
    expect(keptMap(w, m.device.id).at).toBe(at + 2 * MIN);
  });

  it("a map and a readiness snapshot are judged apart: a map older than the readiness one is accepted, and neither write moves the other's time", async () => {
    const w = await world();
    const m = await bound(w);
    w.s.clock.advance(5 * MIN);
    const t = w.s.clock.now();
    expect(resultsOf(await send(w, m, [readyEv("r1", t)]))[0]?.status).toBe("accepted");
    expect(resultsOf(await send(w, m, [mapEv("m1", t - 4 * MIN)]))[0]?.status).toBe("accepted");
    expect(kept(w, m.device.id).at).toBe(t);
    expect(keptMap(w, m.device.id).at).toBe(t - 4 * MIN);
    // a later readiness leaves the map's time alone, and a stale map the readiness one
    expect(resultsOf(await send(w, m, [readyEv("r2", t + 1)]))[0]?.status).toBe("accepted");
    expect(resultsOf(await send(w, m, [mapEv("m2", t - 5 * MIN)]))[0]).toEqual({
      event_id: "m2",
      status: "ignored",
      reason: "stale_snapshot",
    });
    expect(kept(w, m.device.id).at).toBe(t + 1);
    expect(keptMap(w, m.device.id).at).toBe(t - 4 * MIN);
  });

  it("is judged on its own: a bad one in a batch does not stop the others, and nothing of it is stored", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    const groupsOf = (n: number) => Array.from({ length: n }, (_, i) => mapGroup(`G${i}`));
    const r = await send(w, m, [
      mapEv("t31", at, { groups: groupsOf(31) }),
      mapEv("tstate", at, { groups: [mapGroup("Gate 2", { state: "fault" })] }),
      mapEv("tempty", at, { groups: [mapGroup("")] }),
      mapEv("tblank", at, { groups: [mapGroup(" \n\t ")] }),
      mapEv("tdup", at, { groups: [mapGroup("Gate 2"), mapGroup("Gate 2", { state: "drift" })] }),
      // two names that are one once they are one line
      mapEv("tline", at, { groups: [mapGroup("Gate 2"), mapGroup("Gate\n2")] }),
      mapEv("tnull", at, { groups: null }),
      mapEv("tsignals", at, { groups: [mapGroup("Gate 2", { signals: 10_000 })] }),
      mapEv("tmore", at, { more: 10_000 }),
      mapEv("tnomore", at, { more: undefined }),
      mapEv("tlong", at, { groups: [mapGroup("g".repeat(81))] }),
      mapEv("tcode", at, {
        groups: [mapGroup("G", { state: "finding", finding_code: "c".repeat(65) })],
      }),
      mapEv("ok30", at, { groups: groupsOf(30) }),
      mapEv("okcase", at + 1, { groups: [mapGroup("Gate 2"), mapGroup("gate 2")], more: 9999 }),
    ]);
    expect(resultsOf(r)).toEqual([
      ...[
        "t31",
        "tstate",
        "tempty",
        "tblank",
        "tdup",
        "tline",
        "tnull",
        "tsignals",
        "tmore",
        "tnomore",
        "tlong",
        "tcode",
      ].map((event_id) => ({ event_id, status: "ignored", reason: "invalid_event" })),
      { event_id: "ok30", status: "accepted" },
      { event_id: "okcase", status: "accepted" },
    ]);
    // an invalid event leaves no receipt (a retry is judged again); the good ones did
    expect(receipts(w, m.device.id).map((x) => x.event_id)).toEqual(["ok30", "okcase"]);
    expect(keptMap(w, m.device.id).at).toBe(at + 1);
    expect(
      ((keptMap(w, m.device.id).snapshot?.groups ?? []) as Json[]).map((g) => g.group),
    ).toEqual(["Gate 2", "gate 2"]);
  });

  it("an event from the future is in_future and stores nothing; the edge of the slack is accepted", async () => {
    const w = await world();
    const m = await bound(w);
    const now = w.s.clock.now();
    expect(resultsOf(await send(w, m, [mapEv("late", now + 60_001)]))).toEqual([
      { event_id: "late", status: "ignored", reason: "in_future" },
    ]);
    expect(keptMap(w, m.device.id)).toEqual({ at: null, snapshot: null });
    expect(receipts(w, m.device.id)).toEqual([]);
    expect(resultsOf(await send(w, m, [mapEv("edge", now + 60_000)]))[0]?.status).toBe("accepted");
  });

  it("a link that has not said hello answers 409 hello_first and stores nothing; a revoked one 401", async () => {
    const w = await world();
    const m = await link(w);
    const first = await send(w, m, [mapEv("m1", w.s.clock.now())]);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ error: "hello_first" });
    expect(keptMap(w, m.device.id)).toEqual({ at: null, snapshot: null });
    expect(receipts(w, m.device.id)).toEqual([]);
    expect((await hello(w, m)).status).toBe(200);
    expect(resultsOf(await send(w, m, [mapEv("m1", w.s.clock.now())]))[0]?.status).toBe("accepted");
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const revoked = await send(w, m, [mapEv("m2", w.s.clock.now() + MIN)]);
    expect(revoked.status).toBe(401);
    expect(keptMap(w, m.device.id).at).toBe(w.s.clock.now());
  });

  it("each link keeps its own map: a second device on the asset after a revoke starts empty", async () => {
    const w = await world();
    const m = await bound(w);
    await send(w, m, [mapEv("m1", w.s.clock.now())]);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const next = await bound(w);
    expect(next.device.id).not.toBe(m.device.id);
    expect(keptMap(w, next.device.id)).toEqual({ at: null, snapshot: null });
    // the older map of the revoked link does not make the new device's first one stale
    w.s.clock.advance(MIN);
    const earlier = w.s.clock.now() - 10 * MIN;
    expect(resultsOf(await send(w, next, [mapEv("n1", earlier)]))[0]?.status).toBe("accepted");
  });

  it("the hello lists map_status in accepts, before drawing_parts", async () => {
    const w = await world();
    const m = await link(w);
    const h = await hello(w, m);
    expect((h.body as { accepts: string[] }).accepts.at(-2)).toBe("map_status");
  });
});

// ----- drawing_parts: the part numbers of the machine's drawing (contracts §189.1) -------------

const dpDoc = (key = "d1", over: Json = {}): Json => ({ key, title: "Main panel", ...over });

const dpPart = (catalog: string, over: Json = {}): Json => ({
  catalog,
  for: [{ ref: "TS1", kind: "temperature controller" }],
  more_for: 0,
  sheets: [{ sheet: 4 }],
  by: "person",
  checked: true,
  uncertain: false,
  ...over,
});

const dpEv = (id: string, at: number, over: Json = {}): Json => ({
  event_id: id,
  kind: "drawing_parts",
  at,
  drawing: { documents: [dpDoc()] },
  parts: [dpPart("E5CC-QX3A5M-000", { maker: "Omron" }), dpPart("1769-L33ER")],
  more: 0,
  without_number: 2,
  ...over,
});

/** The drawing parts a link keeps, parsed, and their time. */
const keptDrawing = (w: World, linkId: string) => {
  const row = linkRow(w, linkId);
  return {
    at: row.drawing_parts_at,
    snapshot: row.drawing_parts_json === null ? null : (JSON.parse(row.drawing_parts_json) as Json),
  };
};

describe("drawing_parts: the snapshot is kept on the link (contracts §189.1)", () => {
  it("is accepted and kept as the event without its id, kind and at, every string one line, an optional string of nothing left out; no op, no change log row, nothing beside the link row", async () => {
    const w = await world();
    const m = await bound(w);
    const ops = w.s.runtime.authority.log.length;
    const logged = changeLogCount(w);
    expect(keptDrawing(w, m.device.id)).toEqual({ at: null, snapshot: null });
    const at = w.s.clock.now();
    const r = await send(w, m, [
      dpEv("p1", at, {
        drawing: {
          documents: [dpDoc(" d1 ", { title: "Main\n panel", revision: " ", date: "2026-11-01" })],
        },
        parts: [
          dpPart(" E5CC-QX3A5M-000\t", {
            maker: " Omron ",
            words: " ",
            for: [{ ref: " TS1\n", kind: " " }],
            sheets: [{ doc: " d1 ", sheet: 4 }],
          }),
        ],
        more: 3,
        without_number: 1,
      }),
    ]);
    expect(resultsOf(r)).toEqual([{ event_id: "p1", status: "accepted" }]);
    expect(keptDrawing(w, m.device.id)).toEqual({
      at,
      snapshot: {
        documents: [{ key: "d1", title: "Main panel", date: "2026-11-01" }],
        parts: [
          {
            catalog: "E5CC-QX3A5M-000",
            maker: "Omron",
            for: [{ ref: "TS1" }],
            more_for: 0,
            sheets: [{ doc: "d1", sheet: 4 }],
            by: "person",
            checked: true,
            uncertain: false,
          },
        ],
        more: 3,
        without_number: 1,
      },
    });
    expect(w.s.runtime.authority.log).toHaveLength(ops);
    expect(changeLogCount(w)).toBe(logged);
    expect(
      w.s.runtime.db.get(
        "SELECT kind, at, status, reason FROM lk_device_event WHERE event_id = 'p1'",
      ),
    ).toEqual({ kind: "drawing_parts", at, status: "accepted", reason: null });
    // the other snapshots did not move
    expect(kept(w, m.device.id)).toEqual({ at: null, snapshot: null });
    expect(keptMap(w, m.device.id)).toEqual({ at: null, snapshot: null });
  });

  it("no drawing is a snapshot too: no documents, no parts, and it replaces a list that had some", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    await send(w, m, [dpEv("p1", at)]);
    expect(
      resultsOf(
        await send(w, m, [
          dpEv("p2", at + MIN, { drawing: undefined, parts: [], more: 0, without_number: 0 }),
        ]),
      ),
    ).toEqual([{ event_id: "p2", status: "accepted" }]);
    expect(keptDrawing(w, m.device.id)).toEqual({
      at: at + MIN,
      snapshot: { documents: [], parts: [], more: 0, without_number: 0 },
    });
  });

  it("a later snapshot replaces the one before; an older or an equal one is ignored, stale_snapshot, and changes nothing; a resend is a duplicate", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    const one = (n: string) => [dpPart(n)];
    expect(resultsOf(await send(w, m, [dpEv("p1", at, { parts: one("A-1") })]))).toEqual([
      { event_id: "p1", status: "accepted" },
    ]);
    expect(resultsOf(await send(w, m, [dpEv("p2", at + MIN, { parts: one("B-2") })]))).toEqual([
      { event_id: "p2", status: "accepted" },
    ]);
    const second = keptDrawing(w, m.device.id);
    expect(second.at).toBe(at + MIN);
    const stale = await send(w, m, [
      dpEv("p3", at, { parts: one("C-3") }),
      dpEv("p4", at + MIN, { parts: one("D-4") }),
    ]);
    expect(resultsOf(stale)).toEqual([
      { event_id: "p3", status: "ignored", reason: "stale_snapshot" },
      { event_id: "p4", status: "ignored", reason: "stale_snapshot" },
    ]);
    expect(keptDrawing(w, m.device.id)).toEqual(second);
    expect(resultsOf(await send(w, m, [dpEv("p3", at, { parts: one("C-3") })]))).toEqual([
      { event_id: "p3", status: "duplicate", reason: "stale_snapshot" },
    ]);
  });

  it("the limits: 100 items, 12 refs and 8 sheets are accepted; 101 items, 13 refs, 9 sheets, a blank number or a blank required string are invalid_event", async () => {
    const w = await world();
    const m = await bound(w);
    let at = w.s.clock.now();
    const status = async (id: string, over: Json) => {
      w.s.clock.advance(MIN);
      at = w.s.clock.now();
      const r = resultsOf(await send(w, m, [dpEv(id, at, over)]))[0];
      return r?.status === "ignored" ? r.reason : r?.status;
    };
    const items = (n: number) => Array.from({ length: n }, (_, i) => dpPart(`N-${i}`));
    const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ ref: `R${i}` }));
    const sheets = (n: number) => Array.from({ length: n }, (_, i) => ({ sheet: i + 1 }));
    expect(await status("a1", { parts: items(100) })).toBe("accepted");
    expect(await status("a2", { parts: [dpPart("X", { for: refs(12), sheets: sheets(8) })] })).toBe(
      "accepted",
    );
    expect(await status("b1", { parts: items(101) })).toBe("invalid_event");
    expect(await status("b2", { parts: [dpPart("X", { for: refs(13) })] })).toBe("invalid_event");
    expect(await status("b3", { parts: [dpPart("X", { sheets: sheets(9) })] })).toBe(
      "invalid_event",
    );
    expect(await status("b4", { parts: [dpPart("  \n ")] })).toBe("invalid_event");
    expect(await status("b5", { parts: [dpPart("X", { for: [{ ref: " \t" }] })] })).toBe(
      "invalid_event",
    );
    expect(await status("b6", { drawing: { documents: [dpDoc("d1", { title: " " })] } })).toBe(
      "invalid_event",
    );
    // a number repeated once strings are one line (the schema saw two), and a sheet naming no document
    expect(await status("b7", { parts: [dpPart("A  B"), dpPart("a b")] })).toBe("invalid_event");
    expect(await status("b8", { parts: [dpPart("a\nb c"), dpPart("A B\tC")] })).toBe(
      "invalid_event",
    );
    expect(
      await status("b9", { parts: [dpPart("X", { sheets: [{ doc: "zz", sheet: 1 }] })] }),
    ).toBe("invalid_event");
    // the event with parts but no drawing
    expect(await status("c1", { drawing: undefined })).toBe("invalid_event");
  });

  it("an event in the future is in_future and keeps nothing", async () => {
    const w = await world();
    const m = await bound(w);
    const r = await send(w, m, [dpEv("f1", w.s.clock.now() + 10 * MIN)]);
    expect(resultsOf(r)[0]).toMatchObject({ status: "ignored", reason: "in_future" });
    expect(keptDrawing(w, m.device.id)).toEqual({ at: null, snapshot: null });
  });

  it("a new link starts empty, and the older drawing of a revoked link does not make its first one stale", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now();
    await send(w, m, [dpEv("p1", at)]);
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const next = await bound(w);
    expect(keptDrawing(w, next.device.id)).toEqual({ at: null, snapshot: null });
    const earlier = at - 10 * MIN;
    expect(resultsOf(await send(w, next, [dpEv("n1", earlier)]))[0]?.status).toBe("accepted");
  });
});

// ----- what the machine saw at a stop (contracts §181.3) ----------------------------------------

/** The finding a device has behind a stop (§149.1's object). */
const SAW = {
  code: "expected_transition_missing",
  message: "The clamp never closed after the cycle start.",
  upstream: "Cycle start",
  downstream: "Clamp closed",
  candidates: ["Limit switch", "Cable"],
  check_first: "The limit switch",
};
const GRAPH = "between Cycle start → Clamp closed, 1.2 s late; look at the limit switch";

const sawStopEv = (id: string, at: number, over: Json = {}): Json => ({
  ...ev("stopped", at, id),
  finding: SAW,
  graph_summary: GRAPH,
  ...over,
});

const contextOf = (w: World, stopId: string): LkStopContextRow | undefined =>
  w.s.runtime.db.get<LkStopContextRow>(
    "SELECT * FROM lk_device_stop_context WHERE downtime_id = $id",
    { id: stopId },
  );

const contextCount = (w: World): number =>
  w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM lk_device_stop_context")?.n ?? 0;

/** A bound link whose device stopped the machine at `at` (default ten minutes ago), without a finding. */
async function plainStop(
  w: World,
  m: Made,
  at = w.s.clock.now() - 10 * MIN,
  id = "s1",
): Promise<string> {
  const r = await send(w, m, [ev("stopped", at, id)]);
  const stop = resultsOf(r)[0]?.downtime_id ?? "";
  expect(stop).not.toBe("");
  return stop;
}

describe("what the machine saw: a stopped event that carries the finding (contracts §181.3, path a)", () => {
  it("the stop it makes gets the context, every string one line, the request null; the event's result is as without it", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const r = await send(w, m, [
      sawStopEv("s1", at, {
        finding: {
          code: " expected_\ttransition_missing ",
          message: "The clamp\nnever   closed.",
          upstream: " Cycle\nstart ",
          downstream: "Clamp closed",
          candidates: ["Limit\nswitch", "  ", "Cable"],
          check_first: "The\tlimit switch",
        },
        graph_summary: "between A\n→ B",
      }),
    ]);
    const stop = derivedUlid(at, `lk-stop|${m.device.id}|s1`);
    expect(resultsOf(r)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: stop }]);
    expect(contextOf(w, stop)).toEqual({
      downtime_id: stop,
      link_id: m.device.id,
      event_id: "s1",
      kind: "run_state",
      at,
      request_id: null,
      code: "expected_ transition_missing",
      message: "The clamp never closed.",
      upstream: "Cycle start",
      downstream: "Clamp closed",
      candidates_json: JSON.stringify(["Limit switch", "Cable"]),
      check_first: "The limit switch",
      summary: "between A → B",
      received_at: w.s.clock.now(),
    });
    expect(contextCount(w)).toBe(1);
    // the receipt is as any stop's: no record, no subject
    expect(
      w.s.runtime.db.all("SELECT kind, status, reason, record_id, subject FROM lk_device_event"),
    ).toEqual([
      { kind: "run_state", status: "accepted", reason: null, record_id: null, subject: null },
    ]);
  });

  it("optional parts that are not sent are null, the candidates an empty list; a finding with no graph summary has none", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const stop = resultsOf(
      await send(w, m, [
        {
          ...ev("stopped", at, "s1"),
          finding: { code: "no_motion", message: "Nothing moves.", candidates: [] },
        },
      ]),
    )[0]?.downtime_id;
    expect(contextOf(w, stop ?? "")).toMatchObject({
      code: "no_motion",
      message: "Nothing moves.",
      upstream: null,
      downstream: null,
      candidates_json: "[]",
      check_first: null,
      summary: null,
    });
  });

  it("a person's stop the device adopts gets the context too", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const own = await phoneStop(w, w.techC, { started_at: at - 2 * MIN });
    const r = await send(w, m, [sawStopEv("s1", at)]);
    expect(resultsOf(r)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: own }]);
    expect(stopsOf(w)).toHaveLength(1);
    expect(contextOf(w, own)).toMatchObject({ kind: "run_state", event_id: "s1", code: SAW.code });
  });

  it("a stop made but not answered (a crash between the push and the receipt) gets its context on the resend", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 10 * MIN;
    const stop = derivedUlid(at, `lk-stop|${m.device.id}|s1`);
    // what the crash leaves: the stop, with no receipt and no context
    const made = await w.s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: stop,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          started_at: at,
          reason: "unspecified",
          reported_by: null,
          source: "device",
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    expect(contextOf(w, stop)).toBeUndefined();
    const r = await send(w, m, [sawStopEv("s1", at)]);
    expect(resultsOf(r)).toEqual([{ event_id: "s1", status: "accepted", downtime_id: stop }]);
    expect(stopsOf(w)).toHaveLength(1);
    expect(contextOf(w, stop)).toMatchObject({ event_id: "s1", kind: "run_state" });
    // and a resend of the answered event is a duplicate that writes nothing
    expect(resultsOf(await send(w, m, [sawStopEv("s1", at)]))[0]?.status).toBe("duplicate");
    expect(contextCount(w)).toBe(1);
  });

  it("stores nothing for: running (with a finding), a stop without one, a graph summary alone, a finding of white space, an already_stopped event", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 20 * MIN;
    // no finding
    const stop = await plainStop(w, m, at);
    // already stopped: ignored, however much it says
    const again = await send(w, m, [sawStopEv("s2", at + MIN)]);
    expect(resultsOf(again)).toEqual([
      { event_id: "s2", status: "ignored", reason: "already_stopped" },
    ]);
    // running carrying a finding: the stop ends, and the finding is ignored
    const back = await send(w, m, [
      { ...ev("running", at + 5 * MIN, "r1"), finding: SAW, graph_summary: GRAPH },
    ]);
    expect(resultsOf(back)).toEqual([{ event_id: "r1", status: "accepted", downtime_id: stop }]);
    // a graph summary with no finding, and a finding whose code or message is white space: the
    // stop is made as ever, with no context
    const only = resultsOf(
      await send(w, m, [{ ...ev("stopped", at + 6 * MIN, "s3"), graph_summary: GRAPH }]),
    )[0];
    expect(only?.status).toBe("accepted");
    await send(w, m, [ev("running", at + 7 * MIN, "r3")]);
    const blank = resultsOf(
      await send(w, m, [sawStopEv("s4", at + 8 * MIN, { finding: { ...SAW, message: " \t\n " } })]),
    )[0];
    expect(blank).toMatchObject({ status: "accepted" });
    await send(w, m, [ev("running", at + 9 * MIN, "r4")]);
    const blankCode = resultsOf(
      await send(w, m, [sawStopEv("s5", at + 10 * MIN, { finding: { ...SAW, code: " " } })]),
    )[0];
    expect(blankCode).toMatchObject({ status: "accepted" });
    expect(contextCount(w)).toBe(0);
    expect(contextOf(w, stop)).toBeUndefined();
  });

  it("the finding and the graph summary are checked: null, a summary of 501 characters, 6 candidates, an empty message each make the event invalid_event; 500 and 5 are accepted", async () => {
    const w = await world();
    const m = await bound(w);
    const at = w.s.clock.now() - 30 * MIN;
    const bad = [
      sawStopEv("b1", at, { finding: null }),
      sawStopEv("b2", at, { graph_summary: null }),
      sawStopEv("b3", at, { graph_summary: "x".repeat(501) }),
      sawStopEv("b4", at, { graph_summary: "" }),
      sawStopEv("b5", at, { finding: { ...SAW, candidates: ["a", "b", "c", "d", "e", "f"] } }),
      sawStopEv("b6", at, { finding: { ...SAW, message: "" } }),
      sawStopEv("b7", at, { finding: { ...SAW, upstream: null } }),
    ];
    const r = await send(w, m, bad);
    expect(resultsOf(r).map((x) => [x.event_id, x.status, x.reason])).toEqual(
      bad.map((e) => [e.event_id, "ignored", "invalid_event"]),
    );
    expect(stopsOf(w)).toHaveLength(0);
    expect(contextCount(w)).toBe(0);
    const ok = await send(w, m, [
      sawStopEv("g1", at, {
        graph_summary: "x".repeat(500),
        finding: { ...SAW, candidates: ["a", "b", "c", "d", "e"] },
      }),
    ]);
    expect(resultsOf(ok)[0]?.status).toBe("accepted");
    expect(contextCount(w)).toBe(1);
  });
});

describe("what the machine saw: a finding that opens during the stop, or soon after (contracts §181.3, path b)", () => {
  it("a finding_opened a minute and a half into the stop gives it the context, with the request the finding made; a second finding does not overwrite it", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    const stop = await plainStop(w, m, t0);
    w.s.clock.advance(MIN);
    const at = t0 + 90_000;
    const r = await send(w, m, [
      openedEv("o1", at, {
        code: "expected_transition_missing",
        upstream: "Cycle start",
        downstream: "Clamp closed",
        candidates: ["Limit switch"],
        check_first: "The limit switch",
        graph_summary: GRAPH,
      }),
    ]);
    const request = findingId(m, "o1", at);
    expect(resultsOf(r)).toEqual([{ event_id: "o1", status: "accepted", request_id: request }]);
    expect(contextOf(w, stop)).toEqual({
      downtime_id: stop,
      link_id: m.device.id,
      event_id: "o1",
      kind: "finding_opened",
      at,
      request_id: request,
      code: "expected_transition_missing",
      message: "The clamp never closed after the cycle start. Look at the limit switch.",
      upstream: "Cycle start",
      downstream: "Clamp closed",
      candidates_json: JSON.stringify(["Limit switch"]),
      check_first: "The limit switch",
      summary: GRAPH,
      received_at: w.s.clock.now(),
    });
    // a second finding of another key opens its own request and leaves the context as it was
    w.s.clock.advance(MIN);
    const second = await send(w, m, [
      openedEv("o2", t0 + 3 * MIN, { key: KEY2, code: "no_motion", message: "Nothing moves." }),
    ]);
    expect(resultsOf(second)[0]?.status).toBe("accepted");
    expect(requestsOn(w)).toHaveLength(2);
    expect(contextOf(w, stop)).toMatchObject({
      event_id: "o1",
      code: "expected_transition_missing",
    });
    expect(contextCount(w)).toBe(1);
    // the result of a finding is as it was without this part: nothing new in it
    expect(Object.keys(resultsOf(r)[0] ?? {}).sort()).toEqual(["event_id", "request_id", "status"]);
  });

  it("works for the stop that ended: up to 10 minutes after the end, not one millisecond more; a finding before the stop began counts for no stop", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 60 * MIN;
    const stop = await plainStop(w, m, t0);
    const end = t0 + 5 * MIN;
    expect(resultsOf(await send(w, m, [ev("running", end, "r1")]))[0]?.status).toBe("accepted");
    // before the stop began: nothing
    await send(w, m, [openedEv("early", t0 - 1, { key: KEY3 })]);
    expect(contextOf(w, stop)).toBeUndefined();
    // 10 minutes and 1 ms after the end: nothing
    await send(w, m, [openedEv("late", end + LK_STOP_CONTEXT_GRACE_MS + 1, { key: KEY2 })]);
    expect(contextOf(w, stop)).toBeUndefined();
    expect(contextCount(w)).toBe(0);
    // exactly 10 minutes after the end: kept
    const r = await send(w, m, [openedEv("edge", end + LK_STOP_CONTEXT_GRACE_MS)]);
    expect(resultsOf(r)[0]?.status).toBe("accepted");
    expect(contextOf(w, stop)).toMatchObject({ event_id: "edge", kind: "finding_opened" });
  });

  it("the stop that began first is not taken when a later one covers: the latest started live stop wins", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 60 * MIN;
    const first = await plainStop(w, m, t0, "s1");
    await send(w, m, [ev("running", t0 + 2 * MIN, "r1")]);
    const second = await plainStop(w, m, t0 + 5 * MIN, "s2");
    // 6 minutes: inside the second stop and within the grace after the first one's end
    await send(w, m, [openedEv("o1", t0 + 6 * MIN)]);
    expect(contextOf(w, first)).toBeUndefined();
    expect(contextOf(w, second)).toMatchObject({ event_id: "o1" });
  });

  it("a request that is joined counts too (repeat: true), and carries the request the finding stood for", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    // the finding opens before the stop: its request exists, and there is no stop to give a context to
    const earlier = await send(w, m, [openedEv("o1", t0 - MIN)]);
    const request = findingId(m, "o1", t0 - MIN);
    expect(resultsOf(earlier)).toEqual([
      { event_id: "o1", status: "accepted", request_id: request },
    ]);
    expect(contextCount(w)).toBe(0);
    const stop = await plainStop(w, m, t0);
    // the device sees it again during the stop: the open request stands for it
    const again = await send(w, m, [openedEv("o2", t0 + 2 * MIN)]);
    expect(resultsOf(again)).toEqual([
      { event_id: "o2", status: "accepted", request_id: request, repeat: true },
    ]);
    expect(requestsOn(w)).toHaveLength(1);
    expect(contextOf(w, stop)).toMatchObject({
      event_id: "o2",
      kind: "finding_opened",
      request_id: request,
    });
  });

  it("a person's stop that the device adopted counts; so does one that a person ended; a removed stop does not", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 60 * MIN;
    const own = await phoneStop(w, w.techC, { started_at: t0 - MIN });
    expect(resultsOf(await send(w, m, [ev("stopped", t0, "s1")]))[0]?.downtime_id).toBe(own);
    await send(w, m, [openedEv("o1", t0 + MIN)]);
    expect(contextOf(w, own)).toMatchObject({ event_id: "o1" });
    // a removed stop is no stop for a finding
    const w2 = await world();
    const m2 = await bound(w2);
    const t1 = w2.s.clock.now() - 60 * MIN;
    const stop = await plainStop(w2, m2, t1);
    const gone = await w2.s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: stop,
        kind: "delete",
        payload: { deleted_at: w2.s.runtime.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    const r = await send(w2, m2, [openedEv("o1", t1 + MIN)]);
    expect(resultsOf(r)[0]?.status).toBe("accepted");
    expect(contextCount(w2)).toBe(0);
  });

  it("only the same link's stop: another link's stop, and the stop of an earlier link of the same asset, get none", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 30 * MIN;
    const stop = await plainStop(w, m, t0);
    // another asset, another link, its own finding: the first asset's stop is untouched
    const other = await bound(w, w.other);
    await send(w, other, [openedEv("o1", t0 + MIN)]);
    expect(contextCount(w)).toBe(0);
    // the first link is revoked and a new one made on the asset: its finding is not for the old link's stop
    expect(
      (await w.admin.fetch(`/api/admin/lk-devices/${m.device.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const next = await bound(w);
    await send(w, next, [openedEv("o2", t0 + 2 * MIN)]);
    expect(contextOf(w, stop)).toBeUndefined();
    expect(contextCount(w)).toBe(0);
  });

  it("an event that makes no finding is no context: an invalid finding_opened, and a finding_closed", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    await plainStop(w, m, t0);
    await send(w, m, [openedEv("bad", t0 + MIN, { candidates: ["a", "b", "c", "d", "e", "f"] })]);
    await send(w, m, [closedEv("c1", t0 + 2 * MIN)]);
    expect(contextCount(w)).toBe(0);
  });
});

describe("what the machine saw: a call for help with the finding (contracts §181.3, path c)", () => {
  const helpWith = (id: string, at: number, over: Json = {}): Json =>
    help(id, at, { text: "chain off", finding: SAW, graph_summary: GRAPH, ...over });

  it("is attached to the stop of the call, with the request the call made; the result is as without it", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    const stop = await plainStop(w, m, t0);
    const at = t0 + 2 * MIN;
    const r = await send(w, m, [helpWith("h1", at)]);
    const request = helpId(m, "h1", at);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: request }]);
    expect(contextOf(w, stop)).toEqual({
      downtime_id: stop,
      link_id: m.device.id,
      event_id: "h1",
      kind: "help_request",
      at,
      request_id: request,
      code: SAW.code,
      message: SAW.message,
      upstream: "Cycle start",
      downstream: "Clamp closed",
      candidates_json: JSON.stringify(SAW.candidates),
      check_first: "The limit switch",
      summary: GRAPH,
      received_at: w.s.clock.now(),
    });
  });

  it("a second call (the same request) and a later finding do not overwrite the first row", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    const stop = await plainStop(w, m, t0);
    await send(w, m, [helpWith("h1", t0 + MIN)]);
    const again = await send(w, m, [
      helpWith("h2", t0 + 2 * MIN, { finding: { ...SAW, message: "Another thing." } }),
    ]);
    expect(resultsOf(again)[0]).toMatchObject({ status: "accepted", repeat: true });
    await send(w, m, [openedEv("o1", t0 + 3 * MIN)]);
    expect(contextOf(w, stop)).toMatchObject({
      event_id: "h1",
      kind: "help_request",
      message: SAW.message,
    });
    expect(contextCount(w)).toBe(1);
  });

  it("the first of the three wins in send order: a finding_opened before the call, a call before the finding", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    const stop = await plainStop(w, m, t0);
    await send(w, m, [openedEv("o1", t0 + MIN), helpWith("h1", t0 + 2 * MIN)]);
    expect(contextOf(w, stop)).toMatchObject({ event_id: "o1", kind: "finding_opened" });
    const w2 = await world();
    const m2 = await bound(w2);
    const u0 = w2.s.clock.now() - 10 * MIN;
    const stop2 = await plainStop(w2, m2, u0);
    await send(w2, m2, [helpWith("h1", u0 + MIN), openedEv("o1", u0 + 2 * MIN)]);
    expect(contextOf(w2, stop2)).toMatchObject({ event_id: "h1", kind: "help_request" });
    // and a stopped with a finding beats both when it is first
    const w3 = await world();
    const m3 = await bound(w3);
    const v0 = w3.s.clock.now() - 10 * MIN;
    const stop3 = resultsOf(
      await send(w3, m3, [
        sawStopEv("s1", v0),
        helpWith("h1", v0 + MIN),
        openedEv("o1", v0 + 2 * MIN),
      ]),
    )[0]?.downtime_id;
    expect(contextOf(w3, stop3 ?? "")).toMatchObject({ event_id: "s1", kind: "run_state" });
  });

  it("a call with no stop of the call (the machine runs), or no finding, stores nothing; the request is made as ever", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    // the machine runs: a call with a finding is a request without a stop
    const r = await send(w, m, [helpWith("h1", t0)]);
    expect(resultsOf(r)[0]).toMatchObject({ status: "accepted" });
    expect(requestsOn(w)).toHaveLength(1);
    expect(contextCount(w)).toBe(0);
    // a stop with a call that carries no finding (a graph summary alone does not make one)
    await plainStop(w, m, t0 + MIN);
    await send(w, m, [help("h2", t0 + 2 * MIN, { graph_summary: GRAPH })]);
    expect(contextCount(w)).toBe(0);
  });

  it("a call whose request was made but not answered (the derived id is there) still gets its context", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    const stop = await plainStop(w, m, t0);
    const at = t0 + MIN;
    const req = helpId(m, "h1", at);
    const made = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: req,
        kind: "create",
        payload: {
          site_id: w.site,
          asset_id: w.asset,
          title: "Help requested: chain off",
          priority: "critical",
          status: "new",
          reporter_id: null,
          created_at: w.s.runtime.now(),
          updated_at: w.s.runtime.now(),
          _lk: { link: m.device.id },
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const r = await send(w, m, [helpWith("h1", at)]);
    expect(resultsOf(r)).toEqual([{ event_id: "h1", status: "accepted", request_id: req }]);
    expect(contextOf(w, stop)).toMatchObject({
      event_id: "h1",
      kind: "help_request",
      request_id: req,
    });
  });
});

describe("what the machine saw: the Graph line of the descriptions (contracts §181.3)", () => {
  it("a help_request prints «Graph: …» after Check first and before the last events; a finding_opened prints it after Check first and before the closing line", async () => {
    const w = await world();
    const m = await bound(w);
    const t0 = w.s.clock.now() - 10 * MIN;
    await plainStop(w, m, t0);
    await send(w, m, [
      help("h1", t0 + MIN, {
        text: "chain off",
        finding: SAW,
        graph_summary: "between A\n→ B",
        recent: [{ at: t0, line: "Stopped" }],
      }),
    ]);
    const description = String(requestOf(w, helpId(m, "h1", t0 + MIN)).description);
    const lines = description.split("\n");
    const check = lines.indexOf("Check first: The limit switch");
    expect(check).toBeGreaterThan(0);
    expect(lines[check + 1]).toBe("Graph: between A → B");
    expect(lines[check + 2]).toBe("");
    expect(lines[check + 3]).toBe("Last events on the device:");
    // a finding
    await send(w, m, [
      openedEv("o1", t0 + 2 * MIN, { check_first: "The switch", graph_summary: GRAPH }),
    ]);
    const body = String(requestOf(w, findingId(m, "o1", t0 + 2 * MIN)).description).split("\n");
    const at = body.indexOf("Check first: The switch");
    expect(body[at + 1]).toBe(`Graph: ${GRAPH}`);
    expect(body[at + 2]).toBe(CLOSING_LINE);
  });

  it("without a summary no Graph line; a summary of white space is none; a summary with no finding is a block of its own", () => {
    const call = (over: Json = {}) =>
      helpCallOf({
        event_id: "h",
        kind: "help_request",
        at: AT,
        text: "",
        recent: [],
        ...over,
      } as Parameters<typeof helpCallOf>[0]);
    expect(helpDescription(call(), null, "UTC")).not.toContain("Graph:");
    expect(helpDescription(call({ graph_summary: " \n " }), null, "UTC")).not.toContain("Graph:");
    expect(helpDescription(call({ graph_summary: "A → B" }), null, "UTC")).toBe(
      "Called from the machine on 2026-09-15 21:05.\n\nGraph: A → B",
    );
    const found = findingCallOf({
      event_id: "o",
      kind: "finding_opened",
      at: AT,
      key: KEY,
      code: "c",
      severity: "warning",
      message: "m",
      candidates: [],
    });
    expect(found).not.toBeNull();
    if (found) {
      expect(findingDescription(found, "Panel", "UTC")).not.toContain("Graph:");
      expect(findingDescription({ ...found, graph: "A → B" }, "Panel", "UTC")).toContain(
        "\nGraph: A → B\nThe device opened",
      );
    }
  });
});

describe("whatever the stops, the findings, the calls and the resends, a stop keeps the first context and no result changes (contracts §181.3)", () => {
  type Step =
    | { kind: "stopped"; gap: number; withFinding: boolean }
    | { kind: "running"; gap: number }
    | { kind: "opened"; gap: number; key: 0 | 1 | 2 }
    | { kind: "help"; gap: number; withFinding: boolean };

  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      kind: fc.constant("stopped" as const),
      gap: fc.integer({ min: 1, max: 900 }),
      withFinding: fc.boolean(),
    }),
    fc.record({ kind: fc.constant("running" as const), gap: fc.integer({ min: 1, max: 900 }) }),
    fc.record({
      kind: fc.constant("opened" as const),
      gap: fc.integer({ min: 1, max: 900 }),
      key: fc.constantFrom(0 as const, 1 as const, 2 as const),
    }),
    fc.record({
      kind: fc.constant("help" as const),
      gap: fc.integer({ min: 1, max: 900 }),
      withFinding: fc.boolean(),
    }),
  );
  const KEYS = [KEY, KEY2, KEY3];

  it("at most one context per stop, written by the first event that qualifies in send order; every result as when the events carry no finding", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 2, maxLength: 14 }),
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 14 }),
        fc.boolean(),
        async (steps, splits, resend) => {
          // the events, in time order (times strictly rising), with their ids
          const clockStart = T0 + 6 * 60 * MIN;
          let at = clockStart - 4 * 60 * MIN;
          const events = steps.map((step, i) => {
            at += step.gap * 1000;
            const id = `e${i}`;
            switch (step.kind) {
              case "stopped":
                return {
                  id,
                  at,
                  step,
                  full: step.withFinding ? sawStopEv(id, at) : ev("stopped", at, id),
                  bare: ev("stopped", at, id),
                };
              case "running":
                return {
                  id,
                  at,
                  step,
                  full: { ...ev("running", at, id), finding: SAW, graph_summary: GRAPH },
                  bare: ev("running", at, id),
                };
              case "opened": {
                const e = openedEv(id, at, { key: KEYS[step.key], graph_summary: GRAPH });
                return { id, at, step, full: e, bare: e };
              }
              default:
                return {
                  id,
                  at,
                  step,
                  full: step.withFinding
                    ? help(id, at, { finding: SAW, graph_summary: GRAPH })
                    : help(id, at),
                  bare: help(id, at),
                };
            }
          });
          const run = async (pick: "full" | "bare") => {
            const w = await world();
            w.s.clock.advance(6 * 60 * MIN);
            const m = await bound(w);
            const results = new Map<string, LkEventResult>();
            const batches: Json[][] = [];
            let i = 0;
            let n = 0;
            while (i < events.length) {
              const size = splits[n++ % splits.length] ?? 1;
              batches.push(events.slice(i, i + size).map((e) => e[pick]));
              i += size;
            }
            for (const [b, batch] of batches.entries()) {
              for (const r of resultsOf(await send(w, m, batch))) {
                if (r.event_id) results.set(r.event_id, r);
              }
              // a resend of the batch before: duplicates, nothing new
              if (resend && b > 0) await send(w, m, batches[b - 1] ?? []);
            }
            return { w, m, results };
          };
          const full = await run("full");
          const bare = await run("bare");
          // every result as without the finding: status, reason and repeat per event
          const shape = (r: LkEventResult | undefined) => [r?.status, r?.reason, r?.repeat];
          for (const e of events) {
            expect(shape(full.results.get(e.id)), e.id).toEqual(shape(bare.results.get(e.id)));
          }
          // the model, in send order: the stops and the first event that qualifies for each
          const stops: Array<{ id: string; started: number; ended: number | null }> = [];
          let open: (typeof stops)[number] | null = null;
          const expected = new Map<string, string>();
          const first = (stop: string, event: string) => {
            if (!expected.has(stop)) expected.set(stop, event);
          };
          for (const e of events) {
            const r = full.results.get(e.id);
            if (e.step.kind === "stopped") {
              if (r?.status !== "accepted" || !r.downtime_id) continue;
              open = { id: r.downtime_id, started: e.at, ended: null };
              stops.push(open);
              if (e.step.withFinding) first(open.id, e.id);
            } else if (e.step.kind === "running") {
              if (r?.status === "accepted" && open) {
                open.ended = e.at;
                open = null;
              }
            } else if (e.step.kind === "opened") {
              if (r?.status !== "accepted") continue;
              const inside = stops
                .filter(
                  (s) =>
                    s.started <= e.at &&
                    e.at <= (s.ended ?? Number.POSITIVE_INFINITY) + LK_STOP_CONTEXT_GRACE_MS,
                )
                .sort((a, b) => b.started - a.started)[0];
              if (inside) first(inside.id, e.id);
            } else if (e.step.withFinding && open && r?.status === "accepted") {
              first(open.id, e.id);
            }
          }
          const rows = full.w.s.runtime.db.all<LkStopContextRow>(
            "SELECT * FROM lk_device_stop_context ORDER BY downtime_id",
          );
          expect(rows.map((x) => [x.downtime_id, x.event_id]).sort()).toEqual(
            [...expected.entries()].sort(),
          );
        },
      ),
      { numRuns: 12 },
    );
  }, 240_000);
});
