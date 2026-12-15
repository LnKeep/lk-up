// The server's reliability figures and the check (contracts §55, decision 6): the figures equal
// the pure functions over the same rows; an open stop runs to the server's now; seen times on
// accept and none on recovery (nor for the demo's history); a conflict over 15 minutes and none
// under; resolve `device` and `server` — the op, the audit row, the conflict gone; operators 403,
// another site 404, a technician reads but cannot resolve.

import {
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  reliabilityReport,
  STARTER_CODE_TIME,
  starterCodeKey,
  ulid,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { seenOf } from "./downtime-seen.ts";
import { derivedUlid } from "./pm.ts";
import { plannedDefsOf, type ReliabilityBody, stopOf } from "./reliability-routes.ts";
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

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const MIN = 60_000;
const H = 60 * MIN;

interface World {
  s: TestServer;
  admin: TestClient;
  site: string;
  siteB: string;
  asset: string;
  assetB: string;
  tech: TestClient;
  manager: TestClient;
  operator: TestClient;
  techB: TestClient;
}

async function world(): Promise<World> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
  s.clock.advance(1000);
  const now = s.clock.now();
  const siteB = ulid(now);
  const asset = ulid(now + 1);
  const assetB = ulid(now + 2);
  const seeded = await s.runtime.instanceOps([
    {
      entity: "site",
      entity_id: siteB,
      kind: "create",
      payload: {
        org_id: org.org.id,
        name: "Warehouse",
        timezone: "America/Chicago",
        locale: "en-US",
        currency: "USD",
        created_at: now,
        updated_at: now,
      },
    },
    {
      entity: "asset",
      entity_id: asset,
      kind: "create",
      payload: { site_id: site, name: "Filler", created_at: now, updated_at: now },
    },
    {
      entity: "asset",
      entity_id: assetB,
      kind: "create",
      payload: { site_id: siteB, name: "Forklift", created_at: now, updated_at: now },
    },
  ]);
  expect(seeded.rejected).toEqual([]);
  const tech = await pairClient(s, (await inviteFor(admin, "Tess", "technician", site)).code);
  const manager = await pairClient(s, (await inviteFor(admin, "Mona", "manager", site)).code);
  const operator = await pairClient(s, (await inviteFor(admin, "Olga", "operator", site)).code);
  const techB = await pairClient(s, (await inviteFor(admin, "Theo", "technician", siteB)).code);
  return { s, admin, site, siteB, asset, assetB, tech, manager, operator, techB };
}

async function stop(
  w: World,
  by: TestClient,
  fields: { started_at: number; ended_at?: number | null; reason?: string; asset?: string },
): Promise<string> {
  const op = await by.node.localWrite({
    entity: "downtime_event",
    kind: "create",
    payload: {
      site_id: w.site,
      asset_id: fields.asset ?? w.asset,
      started_at: fields.started_at,
      ended_at: fields.ended_at ?? null,
      reason: fields.reason ?? "breakdown",
      reported_by: by.person_id,
    },
  });
  const out = await by.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  return op.entity_id;
}

async function endStop(by: TestClient, id: string, endedAt: number): Promise<void> {
  await by.node.localWrite({
    entity: "downtime_event",
    entity_id: id,
    kind: "update",
    payload: { ended_at: endedAt, updated_at: Date.now() },
  });
  const out = await by.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
}

async function figures(
  client: TestClient,
  query: Record<string, string | number>,
): Promise<{ status: number; body: ReliabilityBody }> {
  const qs = new URLSearchParams(
    Object.entries(query).map(([k, v]) => [k, String(v)] as [string, string]),
  );
  const res = await client.fetch(`/api/reliability?${qs}`);
  return { status: res.status, body: (await res.json()) as ReliabilityBody };
}

async function resolve(
  client: TestClient,
  id: string,
  field: string,
  use: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await client.fetch(`/api/reliability/stops/${id}/resolve`, {
    method: "POST",
    body: JSON.stringify({ field, use }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("GET /api/reliability (contracts §55)", () => {
  it("answers the same figures as the pure functions over the same rows, open stops cut at the server's now", async () => {
    const w = await world();
    const now = w.s.clock.now();
    const from = now - 10 * H;
    // A code of the starter set on a done corrective, and a problem-less one.
    const brd = derivedUlid(STARTER_CODE_TIME, starterCodeKey("problem", "BRD"));
    const created = await w.s.runtime.instanceOps([
      {
        entity: "failure_code",
        entity_id: brd,
        kind: "create",
        payload: {
          kind: "problem",
          code: "BRD",
          name: "Breakdown",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(created.rejected).toEqual([]);
    await stop(w, w.tech, { started_at: now - 5 * H, ended_at: now - 4 * H });
    await stop(w, w.tech, { started_at: now - 3 * H, ended_at: now - 150 * MIN });
    const open = await stop(w, w.tech, { started_at: now - H });
    await stop(w, w.tech, { started_at: now - 2 * H, ended_at: now - H, reason: "planned" });
    // Contracts §144: a stop nobody gave a reason is named, and counted in no figure.
    await stop(w, w.tech, {
      started_at: now - 8 * H,
      ended_at: now - 7 * H,
      reason: "unspecified",
    });
    for (const [code, closed] of [
      [brd, now - 3 * H],
      [null, now - 2 * H],
    ] as const) {
      await w.manager.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: woPayload(w.site, now, {
          asset_id: w.asset,
          status: "open",
          problem_code_id: code,
        }),
      });
      const wo = w.manager.node.pendingOps().at(-1)?.entity_id as string;
      await w.manager.node.localWrite({
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { status: "in_progress", updated_at: now },
      });
      await w.manager.node.localWrite({
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { status: "done", closed_at: closed, updated_at: now },
      });
    }
    expect((await w.manager.sync()).push?.rejected).toEqual([]);

    const res = await figures(w.tech, { asset_id: w.asset, from, to: now + 10 * H });
    expect(res.status).toBe(200);
    // The same rows through the pure functions.
    const stops: ReliabilityStop[] = [];
    const wos: ReliabilityWorkOrder[] = [];
    for (const s of w.s.runtime.authority.store.scan("downtime_event")) {
      if (s.cls !== "editable") continue;
      stops.push({
        id: s.entity_id,
        asset_id: String(s.fields.asset_id),
        started_at: Number(s.fields.started_at),
        ended_at: typeof s.fields.ended_at === "number" ? s.fields.ended_at : null,
        reason: String(s.fields.reason),
        deleted: false,
      });
    }
    for (const s of w.s.runtime.authority.store.scan("work_order")) {
      if (s.cls !== "editable") continue;
      wos.push({
        id: s.entity_id,
        asset_id: (s.fields.asset_id as string) ?? null,
        type: String(s.fields.type ?? "corrective"),
        status: String(s.fields.status),
        closed_at: typeof s.fields.closed_at === "number" ? s.fields.closed_at : null,
        problem_code_id: (s.fields.problem_code_id as string) ?? null,
        deleted: false,
      });
    }
    const expected = reliabilityReport(stops, wos, [w.asset], { from, to: now + 10 * H }, now);
    expect(res.body.computed_at).toBe(now);
    expect(res.body.figures).toEqual(expected.figures);
    expect(res.body.figures).toMatchObject({ failures: 3, ended: 2, downtime_ms: 2.5 * H });
    expect(res.body.figures.mttr_ms).toBe(45 * MIN);
    expect(res.body.assets).toEqual(expected.assets);
    expect(res.body.unspecified).toEqual({ stops: 1, downtime_ms: H });
    expect(res.body.unspecified).toEqual(expected.unspecified);
    expect(res.body.top_problem_codes).toEqual([
      { code_id: brd, count: 1 },
      { code_id: null, count: 1 },
    ]);
    expect(res.body.open_stops).toEqual([
      { event_id: open, asset_id: w.asset, started_at: now - H },
    ]);
    // Recorded hours back and seen now: three breakdown starts differ (the planned stop is no
    // failure and has none).
    expect(res.body.time_conflicts.map((c) => [c.field, c.server_at])).toEqual([
      ["started_at", now],
      ["started_at", now],
      ["started_at", now],
    ]);

    // The open stop keeps counting while the device is off: an hour later it is an hour longer.
    w.s.clock.advance(H);
    const later = await figures(w.tech, { asset_id: w.asset, from, to: now + 10 * H });
    expect(later.body.figures.downtime_ms).toBe(3.5 * H);
    expect(later.body.computed_at).toBe(now + H);

    // The site scope sums over the site's live assets (the filler only here; the forklift is
    // another site's).
    const site = await figures(w.manager, { site_id: w.site, from, to: now + 10 * H });
    expect(site.status).toBe(200);
    expect(site.body.asset_count).toBe(1);
    expect(site.body.figures.failures).toBe(3);
  });

  it("refuses operators (403), another site (404), and a bad range (400)", async () => {
    const w = await world();
    const now = w.s.clock.now();
    const q = { from: now - H, to: now };
    expect((await figures(w.operator, { ...q, asset_id: w.asset })).status).toBe(403);
    expect((await figures(w.operator, { ...q, site_id: w.site })).status).toBe(403);
    expect((await figures(w.tech, { ...q, site_id: w.siteB })).status).toBe(404);
    expect((await figures(w.tech, { ...q, asset_id: w.assetB })).status).toBe(404);
    expect((await figures(w.techB, { ...q, asset_id: w.asset })).status).toBe(404);
    expect((await figures(w.tech, { ...q, asset_id: w.asset, site_id: w.siteB })).status).toBe(404);
    expect((await figures(w.tech, { from: now, to: now - 1 })).status).toBe(400);
    expect((await figures(w.tech, { site_id: w.site })).status).toBe(400);
    expect((await figures(w.tech, { ...q, asset_id: w.asset })).status).toBe(200);
    expect((await figures(w.techB, q)).status).toBe(200);
    const anon = await w.s.app.request(`/api/reliability?from=${q.from}&to=${q.to}`);
    expect(anon.status).toBe(401);
    // Resolving: a technician may not; an operator may not either.
    const id = await stop(w, w.tech, { started_at: now - 2 * H });
    expect((await resolve(w.tech, id, "started_at", "device")).status).toBe(403);
    expect((await resolve(w.operator, id, "started_at", "device")).status).toBe(403);
  });
});

describe("seen times and time conflicts (contracts §55)", () => {
  it("records the server clock at the create and at the first end; none under 15 minutes", async () => {
    const w = await world();
    const t0 = w.s.clock.now();
    // Stopped 10 minutes ago on the device: under the 15 minutes, no conflict.
    const id = await stop(w, w.tech, { started_at: t0 - 10 * MIN });
    expect(seenOf(w.s.runtime.db, id)).toMatchObject({
      started_seen_at: t0,
      ended_seen_at: null,
      resolved: null,
    });
    w.s.clock.advance(H);
    await endStop(w.tech, id, t0 + H - 5 * MIN);
    expect(seenOf(w.s.runtime.db, id)?.ended_seen_at).toBe(t0 + H);
    const q = { asset_id: w.asset, from: t0 - 5 * H, to: t0 + 5 * H };
    expect((await figures(w.manager, q)).body.time_conflicts).toEqual([]);
    // A later edit 30 minutes back is a difference; the first seen end stays.
    w.s.clock.advance(MIN);
    await endStop(w.tech, id, t0 + 30 * MIN);
    expect(seenOf(w.s.runtime.db, id)?.ended_seen_at).toBe(t0 + H);
    const res = await figures(w.manager, q);
    expect(res.body.time_conflicts).toEqual([
      {
        event_id: id,
        asset_id: w.asset,
        field: "ended_at",
        device_at: t0 + 30 * MIN,
        server_at: t0 + H,
      },
    ]);
    // The device's time stays in every figure.
    expect(res.body.figures.downtime_ms).toBe(40 * MIN);
  });

  it("flags a start set back more than 15 minutes; a stop that arrived whole has no end conflict", async () => {
    const w = await world();
    const t0 = w.s.clock.now();
    const id = await stop(w, w.tech, { started_at: t0 - 2 * H, ended_at: t0 - H });
    expect(seenOf(w.s.runtime.db, id)).toMatchObject({ started_seen_at: t0, ended_seen_at: t0 });
    const res = await figures(w.manager, { site_id: w.site, from: t0 - 5 * H, to: t0 + H });
    expect(res.body.time_conflicts.map((c) => c.field)).toEqual(["started_at"]);
    // Planned stops are not failures: no conflict for them.
    await stop(w, w.tech, { started_at: t0 - 3 * H, reason: "planned" });
    const again = await figures(w.manager, { site_id: w.site, from: t0 - 5 * H, to: t0 + H });
    expect(again.body.time_conflicts).toHaveLength(1);
  });

  it("resolve device keeps the time; resolve server commits the seen time; both audited and gone", async () => {
    const w = await world();
    const t0 = w.s.clock.now();
    const id = await stop(w, w.tech, { started_at: t0 - 2 * H });
    w.s.clock.advance(H);
    await endStop(w.tech, id, t0 + H);
    w.s.clock.advance(MIN);
    await endStop(w.tech, id, t0 + 20 * MIN);
    const q = { asset_id: w.asset, from: t0 - 5 * H, to: t0 + 5 * H };
    let res = await figures(w.manager, q);
    expect(res.body.time_conflicts.map((c) => c.field).sort()).toEqual(["ended_at", "started_at"]);

    // Keep device time for the start.
    let r = await resolve(w.manager, id, "started_at", "device");
    expect(r).toMatchObject({ status: 200, body: { ok: true, use: "device", value: t0 - 2 * H } });
    expect(w.s.runtime.authority.store.get("downtime_event", id)?.fields.started_at).toBe(
      t0 - 2 * H,
    );
    // Use server time for the end: an instance-signed update to the seen end.
    r = await resolve(w.manager, id, "ended_at", "server");
    expect(r).toMatchObject({ status: 200, body: { ok: true, use: "server", value: t0 + H } });
    expect(w.s.runtime.authority.store.get("downtime_event", id)?.fields.ended_at).toBe(t0 + H);
    res = await figures(w.manager, q);
    expect(res.body.time_conflicts).toEqual([]);
    expect(res.body.figures.downtime_ms).toBe(3 * H);
    expect(seenOf(w.s.runtime.db, id)?.resolved).toMatchObject({
      started_at: { use: "device", by: w.manager.person_id, value: t0 - 2 * H },
      ended_at: { use: "server", by: w.manager.person_id, value: t0 + H },
    });
    const audit = w.s.runtime
      .listAudit(100)
      .filter((e) => e.what === "downtime_time_resolved")
      .reverse();
    expect(audit.map((e) => [e.who, e.detail])).toEqual([
      [w.manager.person_id, { event_id: id, field: "started_at", use: "device" }],
      [w.manager.person_id, { event_id: id, field: "ended_at", use: "server" }],
    ]);
    // The op reaches the devices through sync.
    await w.tech.sync();
    expect(w.tech.node.view().get("downtime_event", id)?.fields.ended_at).toBe(t0 + H);
    // Nothing left to resolve: 409; unknown stop or another site: 404; a bad body: 400.
    expect((await resolve(w.manager, id, "ended_at", "server")).status).toBe(409);
    expect((await resolve(w.manager, ulid(), "ended_at", "server")).status).toBe(404);
    expect((await resolve(w.manager, id, "note", "server")).status).toBe(400);
    // A later edit of the start to another time is a difference again.
    w.s.clock.advance(MIN);
    await w.tech.node.localWrite({
      entity: "downtime_event",
      entity_id: id,
      kind: "update",
      payload: { started_at: t0 - 3 * H, updated_at: Date.now() },
    });
    await w.tech.sync();
    res = await figures(w.manager, q);
    expect(res.body.time_conflicts.map((c) => c.field)).toEqual(["started_at"]);
  });

  it("writes no seen times for ops a device brings back through recovery", async () => {
    const w = await world();
    const snap = w.s.runtime.snapshot();
    const t0 = w.s.clock.now();
    const id = await stop(w, w.tech, { started_at: t0 - 2 * H });
    expect(seenOf(w.s.runtime.db, id)).toBeDefined();
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    if ("ok" in res) throw new Error(res.error);
    expect(w.s.runtime.authority.store.get("downtime_event", id)).toBeUndefined();
    const out = await w.tech.sync();
    expect(out.recovered?.restored).toBeGreaterThan(0);
    expect(w.s.runtime.authority.store.get("downtime_event", id)).toBeDefined();
    expect(seenOf(w.s.runtime.db, id)).toBeUndefined();
    const q = { asset_id: w.asset, from: t0 - 5 * H, to: t0 + H };
    expect((await figures(w.manager, q)).body.time_conflicts).toEqual([]);
  });
});

describe("configurable downtime reasons in the figures (contracts §86.2)", () => {
  const editable = (
    entity: string,
    id: string,
    fields: Record<string, unknown>,
  ): EditableState => ({
    cls: "editable",
    entity,
    entity_id: id,
    fields,
    _clocks: {},
  });

  it("a stop with a def marked planned reads as the built-in planned; an org-wide def counts too", () => {
    const states = [
      editable("downtime_reason_def", "D1", {
        site_id: null,
        label: "Mould change",
        planned: true,
      }),
      editable("downtime_reason_def", "D2", {
        site_id: "S",
        label: "Waiting for QA",
        planned: false,
      }),
      editable("downtime_reason_def", "D3", {
        site_id: "S",
        label: "Old",
        planned: true,
        deleted_at: 1,
      }),
    ];
    const planned = plannedDefsOf(states);
    expect([...planned].sort()).toEqual(["D1", "D3"]);
    const stop = (fields: Record<string, unknown>) =>
      stopOf(editable("downtime_event", "E", { asset_id: "A", started_at: 0, ...fields }), planned)
        .reason;
    expect(stop({ reason: "other", reason_def_id: "D1" })).toBe("planned");
    expect(stop({ reason: "other", reason_def_id: "D3" })).toBe("planned");
    expect(stop({ reason: "other", reason_def_id: "D2" })).toBe("other");
    expect(stop({ reason: "other" })).toBe("other");
    // contracts §144: no reason, or one this build does not know, reads as unspecified
    expect(stop({})).toBe("unspecified");
    expect(stop({ reason: "from_a_newer_phone" })).toBe("unspecified");
    expect(stop({ reason: "operator_error" })).toBe("operator_error");
    // without the defs (a caller of before §86) nothing changes
    expect(
      stopOf(editable("downtime_event", "E", { reason: "other", reason_def_id: "D1" })).reason,
    ).toBe("other");
  });
});
