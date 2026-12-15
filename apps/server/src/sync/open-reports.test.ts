// Contracts §39 (decision 4 of part VII): the operator's count of open reports on a machine and
// "I see it too" — `GET /api/assets/:id/open-reports` answers `{ count, newest_at }` and nothing
// else, `POST …/ack` appends an instance-signed comment on the newest open request. Plan 4.3
// item 11 stays whole: a property test over generated sets of requests shows the operator's answer
// never carries a title, a reporter or an id, whatever the machine's requests look like.

import { REQUEST_STATUSES, ulid } from "@lkup/schema";
import type { AcceptedOp } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import { ackBody, type OpenReports } from "./open-reports.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { REPORT_LIMIT, REPORT_WINDOW_MS } from "./report.ts";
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
async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** One instance-signed op; the clock moves a tick so `created_at` values stay distinct. */
async function write(
  s: TestServer,
  entity: string,
  kind: "create" | "update" | "delete",
  payload: Record<string, unknown>,
  id = ulid(s.runtime.now()),
): Promise<string> {
  s.clock.advance(1);
  const now = s.runtime.now();
  const stamped =
    kind === "create"
      ? { ...payload, created_at: now, updated_at: now }
      : kind === "update"
        ? { ...payload, updated_at: now }
        : { deleted_at: now };
  const res = await s.runtime.instanceOps([{ entity, entity_id: id, kind, payload: stamped }]);
  expect(res.rejected, `${kind} ${entity}`).toEqual([]);
  return id;
}

async function seedAsset(s: TestServer, siteId: string, name = "Press 4"): Promise<string> {
  return write(s, "asset", "create", { site_id: siteId, name });
}

async function seedSite(s: TestServer, name: string): Promise<string> {
  const org = [...s.runtime.authority.store.scan("org")][0];
  return write(s, "site", "create", {
    org_id: org?.entity_id,
    name,
    timezone: "America/Chicago",
    locale: "es-MX",
    currency: "USD",
  });
}

interface RequestSeed {
  site_id: string;
  asset_id?: string | null;
  title: string;
  reporter_id: string | null;
  status?: (typeof REQUEST_STATUSES)[number];
  work_order_id?: string;
  deleted?: boolean;
}

/** A request born `new`, moved to `status` by a triage update, deleted when asked. */
async function seedRequest(s: TestServer, seed: RequestSeed): Promise<string> {
  const payload: Record<string, unknown> = {
    site_id: seed.site_id,
    title: seed.title,
    status: "new",
    priority: "medium",
    reporter_id: seed.reporter_id,
  };
  if (seed.asset_id) payload.asset_id = seed.asset_id;
  const id = await write(s, "request", "create", payload);
  const status = seed.status ?? "new";
  if (status === "rejected") {
    await write(s, "request", "update", { status, reject_reason: "Duplicate" }, id);
  } else if (status === "accepted") {
    await write(s, "request", "update", { status, work_order_id: seed.work_order_id }, id);
  } else if (status === "merged") {
    const target = await write(s, "request", "create", {
      site_id: seed.site_id,
      title: `target of ${seed.title}`,
      status: "new",
      priority: "medium",
      reporter_id: null,
    });
    await write(s, "request", "update", { status, merged_into_id: target }, id);
  }
  if (seed.deleted) await write(s, "request", "delete", {}, id);
  return id;
}

async function operatorOf(s: TestServer, admin: TestClient, name = "Olga"): Promise<TestClient> {
  const { code } = await inviteFor(admin, name, "operator");
  return pairClient(s, code);
}

async function get(client: TestClient, assetId: string): Promise<Response> {
  return client.fetch(`/api/assets/${assetId}/open-reports`);
}

async function ack(client: TestClient, assetId: string, body?: unknown): Promise<Response> {
  return client.fetch(`/api/assets/${assetId}/open-reports/ack`, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function commentsOn(s: TestServer, requestId: string) {
  return [...s.runtime.authority.store.scan("comment")].filter(
    (c) => c.fields.entity === "request" && c.fields.entity_id === requestId,
  );
}

async function audited(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  expect(res.status).toBe(200);
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

describe("GET /api/assets/:id/open-reports (contracts §39)", () => {
  it("answers count and newest_at only: new and accepted, live, on this asset", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const press = await seedAsset(s, site);
    const other = await seedAsset(s, site, "Oven");
    const wo = await write(s, "work_order", "create", woPayload(site, s.runtime.now()));
    const operator = await operatorOf(s, admin);

    await seedRequest(s, { site_id: site, asset_id: press, title: "Belt off", reporter_id: null });
    await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Rejected one",
      reporter_id: admin.person_id,
      status: "rejected",
    });
    await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Merged one",
      reporter_id: admin.person_id,
      status: "merged",
    });
    await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Deleted one",
      reporter_id: null,
      deleted: true,
    });
    await seedRequest(s, {
      site_id: site,
      asset_id: other,
      title: "On the oven",
      reporter_id: null,
    });
    await seedRequest(s, { site_id: site, title: "No asset", reporter_id: null });
    const newest = await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Accepted one",
      reporter_id: admin.person_id,
      status: "accepted",
      work_order_id: wo,
    });

    const res = await get(operator, press);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as OpenReports;
    expect(Object.keys(body).sort()).toEqual(["count", "newest_at"]);
    expect(body.count).toBe(2);
    expect(body.newest_at).toBe(
      s.runtime.authority.store.get("request", newest)?.fields.created_at,
    );

    // nothing open: a count of zero and no time
    expect(await (await get(operator, other)).json()).toEqual({
      count: 1,
      newest_at: expect.any(Number),
    });
    const empty = await seedAsset(s, site, "Idle");
    expect(await (await get(operator, empty)).json()).toEqual({ count: 0, newest_at: null });
  });

  it("is 404 for another site's asset and an unknown id, 401 without a session", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site2 = await seedSite(s, "Site 2");
    const press2 = await seedAsset(s, site2, "Press on site 2");
    await seedRequest(s, {
      site_id: site2,
      asset_id: press2,
      title: "Elsewhere",
      reporter_id: null,
    });
    const operator = await operatorOf(s, admin);
    expect((await get(operator, press2)).status).toBe(404);
    expect(await (await get(operator, press2)).json()).toEqual({ error: "not_found" });
    expect((await get(operator, ulid())).status).toBe(404);
    expect((await get(operator, "nope")).status).toBe(404);
    // the admin of site 1 does not read site 2 either (site-bound like every operational row)
    expect((await get(admin, press2)).status).toBe(404);
    const anonymous = await s.app.request(`/api/assets/${press2}/open-reports`);
    expect(anonymous.status).toBe(401);
  });
});

describe("POST /api/assets/:id/open-reports/ack (contracts §39)", () => {
  it("appends an instance-signed comment naming the operator on the newest open request", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const press = await seedAsset(s, site);
    const operator = await operatorOf(s, admin, "Olga Reyes");
    const older = await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Older",
      reporter_id: admin.person_id,
    });
    const newest = await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Newest",
      reporter_id: admin.person_id,
    });
    await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Rejected later",
      reporter_id: null,
      status: "rejected",
    });

    const res = await ack(operator, press, { note: "  Sparks from the motor  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ request_number: "REQ-2" });
    const comments = commentsOn(s, newest);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.fields).toMatchObject({
      entity: "request",
      entity_id: newest,
      body: "Olga Reyes sees it too: Sparks from the motor",
      by: operator.person_id,
    });
    expect(commentsOn(s, older)).toEqual([]);
    const entry = s.runtime.authority.log.find((e) => e.op.entity_id === comments[0]?.entity_id);
    const op = entry?.op as AcceptedOp | undefined;
    expect(op?.node_id).toBe(s.instanceId);
    expect(op?.actor_id).toBe(SYSTEM_ACTOR_ID);

    // without a note, and with an empty body: the bare sentence
    const bare = await ack(operator, press);
    expect(bare.status).toBe(200);
    expect(commentsOn(s, newest).map((c) => c.fields.body)).toEqual([
      "Olga Reyes sees it too: Sparks from the motor",
      "Olga Reyes sees it too",
    ]);

    // the reporter's request stays theirs: the operator's replica never gets the comment
    const mine = await operator.sync();
    const ids = (mine.boot?.states ?? []).map((st) => st.entity);
    expect(ids).not.toContain("comment");
    expect(ids).not.toContain("request");
    // the admin's does (the manager sees it at triage)
    const theirs = await admin.sync();
    expect(
      (theirs.boot?.states ?? []).filter(
        (st) => st.entity === "comment" && st.fields.entity_id === newest,
      ),
    ).toHaveLength(2);

    const events = await audited(admin, "request_seen_too");
    expect(events).toHaveLength(2);
    expect(events[1]?.who).toBe(operator.person_id);
    expect(events[1]?.detail).toEqual({ request_id: newest, number: "REQ-2", asset_id: press });
  });

  it("404 no_open_report when nothing is open; 404 for another site; 400 for a bad note", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const press = await seedAsset(s, site);
    const operator = await operatorOf(s, admin);
    await seedRequest(s, {
      site_id: site,
      asset_id: press,
      title: "Closed",
      reporter_id: null,
      status: "rejected",
    });
    const none = await ack(operator, press, {});
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ error: "no_open_report" });

    const site2 = await seedSite(s, "Site 2");
    const press2 = await seedAsset(s, site2, "Press 2");
    await seedRequest(s, {
      site_id: site2,
      asset_id: press2,
      title: "Open there",
      reporter_id: null,
    });
    expect((await ack(operator, press2, {})).status).toBe(404);
    expect(await (await ack(operator, press2, {})).json()).toEqual({ error: "not_found" });
    expect(commentsOn(s, press2)).toEqual([]);

    await seedRequest(s, { site_id: site, asset_id: press, title: "Open here", reporter_id: null });
    expect((await ack(operator, press, { note: 42 })).status).toBe(400);
    expect((await ack(operator, press, { note: "x".repeat(2_001) })).status).toBe(400);
    expect((await ack(operator, press, [1])).status).toBe(400);
    const raw = await operator.fetch(`/api/assets/${press}/open-reports/ack`, {
      method: "POST",
      body: "{not json",
    });
    expect(raw.status).toBe(400);
    expect([...s.runtime.authority.store.scan("comment")]).toEqual([]);
  });

  it("is rate limited like /report: every attempt counts, the window frees it", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const press = await seedAsset(s, site);
    const operator = await operatorOf(s, admin);
    // refusals count too: nothing is open yet
    for (let i = 0; i < REPORT_LIMIT; i++)
      expect((await ack(operator, press, {})).status).toBe(404);
    const limited = await ack(operator, press, {});
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await limited.json()).toMatchObject({
      error: "too_many_reports",
      retry_after_s: expect.any(Number),
    });
    await seedRequest(s, { site_id: site, asset_id: press, title: "Open", reporter_id: null });
    expect((await ack(operator, press, {})).status).toBe(429);
    s.clock.advance(REPORT_WINDOW_MS + 1);
    expect((await ack(operator, press, {})).status).toBe(200);
  });

  it("names the person, with or without a note", () => {
    expect(ackBody("Olga", undefined)).toBe("Olga sees it too");
    expect(ackBody("Olga", "Smoke")).toBe("Olga sees it too: Smoke");
  });
});

describe("plan 4.3 item 11 — the operator's answer carries only count and newest_at", () => {
  it("for any set of requests on the machine and around it (property)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const press = await seedAsset(s, site, "The press");
    const oven = await seedAsset(s, site, "The oven");
    const wo = await write(s, "work_order", "create", woPayload(site, s.runtime.now()));
    const operator = await operatorOf(s, admin, "Olga");
    const technician = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);

    // The model the route is checked against: every request seeded so far.
    const model: Array<{ id: string; title: string; open: boolean; created_at: number }> = [];
    const title = fc
      .string({
        minLength: 3,
        maxLength: 24,
        unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz "),
      })
      .map((t) => `Problem ${t.trim() || "x"}`);
    const seed = fc.record({
      where: fc.constantFrom<"press" | "oven" | "none">("press", "oven", "none"),
      reporter: fc.constantFrom<"operator" | "technician" | "admin" | "anonymous">(
        "operator",
        "technician",
        "admin",
        "anonymous",
      ),
      status: fc.constantFrom(...REQUEST_STATUSES),
      deleted: fc.boolean(),
      title,
    });
    const reporterId = {
      operator: operator.person_id,
      technician: technician.person_id,
      admin: admin.person_id,
      anonymous: null,
    };

    await fc.assert(
      fc.asyncProperty(fc.array(seed, { minLength: 1, maxLength: 6 }), async (batch) => {
        for (const r of batch) {
          const id = await seedRequest(s, {
            site_id: site,
            asset_id: r.where === "press" ? press : r.where === "oven" ? oven : null,
            title: r.title,
            reporter_id: reporterId[r.reporter],
            status: r.status,
            work_order_id: wo,
            deleted: r.deleted,
          });
          const created = Number(s.runtime.authority.store.get("request", id)?.fields.created_at);
          model.push({
            id,
            title: r.title,
            open:
              r.where === "press" && !r.deleted && (r.status === "new" || r.status === "accepted"),
            created_at: created,
          });
        }
        const res = await get(operator, press);
        expect(res.status).toBe(200);
        const text = await res.text();
        const body = JSON.parse(text) as Record<string, unknown>;
        expect(Object.keys(body).sort()).toEqual(["count", "newest_at"]);
        const open = model.filter((m) => m.open);
        expect(body.count).toBe(open.length);
        expect(body.newest_at).toBe(
          open.length === 0 ? null : Math.max(...open.map((m) => m.created_at)),
        );
        for (const m of model) {
          expect(text).not.toContain(m.id);
          expect(text).not.toContain(m.title);
        }
        for (const name of ["Olga", "Tom", "REQ-"]) expect(text).not.toContain(name);
      }),
      { numRuns: 12 },
    );
  });
});
