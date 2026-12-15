// Contracts §115.5–115.10: the REST API v1 gate, reads and writes, end to end through
// `app.request()`. The gate: every dead token is one `401 invalid_token` (the reason only in the
// audit), the address and token limits with their one audit row per window, the scope, the body
// size, `restoring`. The reads: each resource lists and gets what the person's own bootstrap holds
// (the property test proves the equality; here the shapes, the filters, the pages, the cursor and
// the changes mode). The writes: create, patch, the status route and the purchase order draft
// through the engine's own checks, the error table, and `Idempotency-Key`.

import { createHash } from "node:crypto";
import { payloadSchema, type SyncedEntityName, TABLES, ulid } from "@lkup/schema";
import {
  ClientNode,
  canonicalJson,
  derivedUlidOf,
  generateKeyPair,
  schemaRegistry,
  testkit,
} from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListQueue } from "./api-read.ts";
import { API_RESOURCES } from "./api-resources.ts";
import { type ApiAnswer, api, DAY, listAll, rec, seed, T0, tokenFor } from "./api-testkit.ts";
import { API_ERRORS, API_TOKEN_REQUESTS, API_TOKEN_WRITES } from "./api-v1.ts";
import { serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

interface World {
  s: TestServer;
  admin: TestClient;
  site: string;
  siteB: string;
  mia: string;
  tom: string;
  olga: string;
  vic: string;
  bea: string;
  ids: Record<string, string>;
}

/** A plant of two sites, six people and a record of every resource (some deleted, some org-wide). */
async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteBw = rec(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteBw]);
  const siteB = siteBw.entity_id;
  const person = async (
    name: string,
    role: "viewer" | "operator" | "technician" | "manager",
    at: string,
  ) => {
    const res = await s.runtime.createPerson({ name, role, site_id: at });
    if ("ok" in res) throw new Error(res.error);
    return res.person_id;
  };
  const mia = await person("Mia Manager", "manager", site);
  const tom = await person("Tom Tech", "technician", site);
  const olga = await person("Olga Operator", "operator", site);
  const vic = await person("Vic Viewer", "viewer", site);
  const bea = await person("Bea Manager", "manager", siteB);
  await s.runtime.storerooms.runNow();
  await s.runtime.storerooms.settled();
  const room = (siteId: string): string =>
    [...s.runtime.authority.store.scan("storeroom")].find((r) => r.fields.site_id === siteId)
      ?.entity_id ?? "";
  const at = s.clock.now();
  const ids: Record<string, string> = {};
  const add = async (key: string, w: ReturnType<typeof rec>): Promise<void> => {
    ids[key] = w.entity_id;
    await seed(s, [w]);
  };
  await add("loc", rec("location", { site_id: site, name: "Hall" }, at));
  await add("asset", rec("asset", { site_id: site, name: "Press", location_id: ids.loc }, at));
  await add("assetB", rec("asset", { site_id: siteB, name: "Lathe" }, at));
  await add(
    "wo1",
    rec("work_order", { site_id: site, title: "Tom's", assignee_id: tom, asset_id: ids.asset }, at),
  );
  await add("wo2", rec("work_order", { site_id: site, title: "Olga's", assignee_id: olga }, at));
  await add("wo3", rec("work_order", { site_id: site, title: "Nobody's", priority: "high" }, at));
  await add("woB", rec("work_order", { site_id: siteB, title: "At B" }, at));
  await add("woGone", rec("work_order", { site_id: site, title: "Deleted" }, at));
  await seed(s, [rec("work_order", {}, at + 1, "delete", ids.woGone)]);
  await add(
    "req1",
    rec("request", { site_id: site, title: "Olga's request", reporter_id: olga }, at),
  );
  await add(
    "req2",
    rec("request", { site_id: site, title: "Tom's request", reporter_id: tom }, at),
  );
  await add(
    "req3",
    rec("request", { site_id: site, title: "Walk-in", reporter_name: "Walk-in" }, at),
  );
  await add("part", rec("part", { site_id: site, name: "Bearing" }, at));
  await add("partOrg", rec("part", { site_id: null, name: "Grease" }, at));
  await add("partB", rec("part", { site_id: siteB, name: "Belt" }, at));
  await add(
    "move",
    rec(
      "inventory_movement",
      {
        site_id: site,
        part_id: ids.part,
        storeroom_id: room(site),
        delta: 5,
        reason: "receipt",
        by: mia,
      },
      at,
      "append",
    ),
  );
  await add(
    "meter",
    rec("meter", { site_id: site, asset_id: ids.asset, name: "Hours", unit: "h" }, at),
  );
  await add(
    "reading",
    rec(
      "meter_reading",
      { site_id: site, meter_id: ids.meter, value: 10, read_at: at, by: tom },
      at,
      "append",
    ),
  );
  await add(
    "down",
    rec("downtime_event", { site_id: site, asset_id: ids.asset, started_at: at }, at),
  );
  await add("vendor", rec("vendor", { site_id: site, name: "Acme" }, at));
  await add("vendorOrg", rec("vendor", { site_id: null, name: "Global" }, at));
  await add("po", rec("purchase_order", { site_id: site, vendor_id: ids.vendor }, at));
  await add(
    "line1",
    rec(
      "purchase_order_line",
      {
        site_id: site,
        purchase_order_id: ids.po,
        part_id: ids.part,
        storeroom_id: room(site),
        qty: 3,
      },
      at,
    ),
  );
  await add(
    "line2",
    rec(
      "purchase_order_line",
      {
        site_id: site,
        purchase_order_id: ids.po,
        part_id: ids.partOrg,
        storeroom_id: room(site),
        qty: 2,
      },
      at,
    ),
  );
  await seed(s, [rec("purchase_order_line", {}, at + 2, "delete", ids.line2)]);
  await add(
    "pm",
    rec(
      "pm_schedule",
      {
        site_id: site,
        title: "Weekly",
        interval_count: 1,
        interval_unit: "week",
        start_at: at + 7 * DAY,
      },
      at,
    ),
  );
  await add("cat", rec("category", { name: "Electrical", applies_to: "work_order" }, at));
  ids.room = room(site);
  ids.roomB = room(siteB);
  return { s, admin, site, siteB, mia, tom, olga, vic, bea, ids };
}

const asRecords = (a: { body: Record<string, unknown> }): Array<Record<string, unknown>> =>
  a.body.data as Array<Record<string, unknown>>;
const idsOf = (rows: Array<Record<string, unknown>>): string[] => rows.map((r) => r.id as string);
const audits = (s: TestServer, what: string) =>
  s.runtime.listAudit(1000).filter((e) => e.what === what);

describe("the gate: every dead token is one 401 (contracts §115.5)", () => {
  it("a good token reads /me; the answer is JSON, never cached, with no CORS of its own", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const expires = w.s.clock.now() + 365 * DAY;
    const a = await api(w.s, t.secret, "me", { headers: { Origin: "https://evil.example" } });
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toContain("application/json");
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(a.headers.get("access-control-allow-origin")).toBeNull();
    expect(a.body).toEqual({
      data: {
        person: { id: w.mia, name: "Mia Manager", email: null },
        role: "manager",
        site_ids: [w.site],
        site_roles: { [w.site]: "manager" },
        token: { id: t.id, name: "test", scope: "read", expires_at: expires },
      },
    });
  });

  it("missing, malformed, unknown, revoked, expired, person without a role, person removed and a session token: the same 401", async () => {
    const w = await world();
    const live = await tokenFor(w.s, w.mia);
    const revoked = await tokenFor(w.s, w.tom);
    w.s.runtime.apiTokens.revoke(revoked.id, w.mia);
    const expired = await tokenFor(w.s, w.olga, "read", 30);
    const noRole = await tokenFor(w.s, w.vic);
    const removed = await tokenFor(w.s, w.bea);
    w.s.clock.advance(31 * DAY);
    // Vic loses his last membership: the token stops (`person_inactive`) and works again with a role
    const vicRows = [...w.s.runtime.authority.store.scan("membership")].filter(
      (m) => m.cls === "editable" && m.fields.person_id === w.vic && !m.fields.deleted_at,
    );
    expect(vicRows.length).toBeGreaterThan(0);
    await w.s.runtime.instanceOps(
      vicRows.map((m) => rec("membership", {}, w.s.clock.now(), "delete", m.entity_id)),
    );
    // Bea is removed: her token is revoked for good (contracts §127 decision 6)
    await w.s.runtime.instanceOps([rec("person", {}, w.s.clock.now(), "delete", w.bea)]);
    const unknown = `lkup_${"A".repeat(43)}`;
    const cases: Array<[string, string | null, Record<string, string>?]> = [
      ["missing", null],
      ["unknown", unknown],
      ["malformed", "lkup_short"],
      ["a session token", w.admin.token],
      ["revoked", revoked.secret],
      ["expired", expired.secret],
      ["person without a role", noRole.secret],
      ["person removed", removed.secret],
      ["other scheme", null, { Authorization: `Basic ${live.secret}` }],
      ["empty bearer", null, { Authorization: "Bearer " }],
    ];
    const seen = new Set<string>();
    for (const [name, secret, headers] of cases) {
      const a = await api(w.s, secret, "me", { headers });
      expect(a.status, name).toBe(401);
      expect(a.body.error, name).toBe("invalid_token");
      expect(a.headers.get("www-authenticate"), name).toBe('Bearer error="invalid_token"');
      expect(a.headers.get("cache-control"), name).toBe("no-store");
      seen.add(JSON.stringify(a.body));
    }
    // one message for all of them: nothing tells which case it was
    expect(seen.size).toBe(1);
    expect(JSON.parse([...seen][0] ?? "{}")).toEqual({
      error: "invalid_token",
      message: API_ERRORS.invalid_token,
    });
    // the reason only in the audit: who and node for a known token
    const rows = audits(w.s, "api_token_refused");
    const reasons = rows.map((r) => r.detail?.reason);
    // unknown, malformed, a session token, another scheme and an empty bearer: five unknowns
    expect(reasons.filter((r) => r === "unknown")).toHaveLength(5);
    // two revoked rows: the one revoked by hand and the one the removal of its person revoked
    expect(reasons.filter((r) => r === "revoked")).toHaveLength(2);
    expect(reasons).toContain("expired");
    expect(reasons).toContain("person_inactive");
    const byToken = (id: string) => rows.find((r) => r.detail?.token_id === id);
    expect(byToken(revoked.id)).toMatchObject({
      who: w.tom,
      node: revoked.id,
      detail: { reason: "revoked", token_id: revoked.id },
    });
    expect(byToken(expired.id)).toMatchObject({
      who: w.olga,
      node: expired.id,
      detail: { reason: "expired" },
    });
    expect(byToken(noRole.id)).toMatchObject({
      who: w.vic,
      node: noRole.id,
      detail: { reason: "person_inactive" },
    });
    expect(byToken(removed.id)).toMatchObject({
      who: w.bea,
      node: removed.id,
      detail: { reason: "revoked" },
    });
    // an unknown token carries no id; the missing header is not audited at all
    expect(rows.filter((r) => r.node === null)).toHaveLength(5);
    expect(rows.filter((r) => r.who === null && r.detail?.token_id !== undefined)).toEqual([]);
    expect(rows).toHaveLength(9);
    // the live token still works
    expect((await api(w.s, live.secret, "me")).status).toBe(200);
  });

  it("only the header counts: not ?token=, not a cookie, not the body", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    expect((await api(w.s, null, `/api/v1/me?token=${t.secret}`)).status).toBe(401);
    expect(
      (await api(w.s, null, "/api/v1/me", { headers: { Cookie: `token=${t.secret}` } })).status,
    ).toBe(401);
    expect(
      (await api(w.s, null, "/api/v1/work-orders", { method: "POST", body: { token: t.secret } }))
        .status,
    ).toBe(401);
    // and a token works only under /api/v1: it is no session anywhere else
    expect((await api(w.s, t.secret, "/api/session")).status).toBe(401);
    expect((await api(w.s, t.secret, "/api/admin/people")).status).toBe(401);
    // a session token is unknown here
    expect((await api(w.s, w.admin.token, "me")).status).toBe(401);
  });

  it("an unknown route is 404 after the token, 401 before it; the document's own route needs no token", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    for (const path of ["nothing", "work-orders/x/y/z", "me/more"]) {
      const a = await api(w.s, t.secret, path);
      expect(a.status, path).toBe(404);
      expect(a.body).toEqual({ error: "not_found", message: API_ERRORS.not_found });
      expect((await api(w.s, null, path)).status, path).toBe(401);
    }
    // not behind a token (pass B serves the document; until then it is a plain 404, never a 401)
    expect((await api(w.s, null, "openapi.json")).status).not.toBe(401);
  });

  it("20 refused tokens per address in 10 minutes, then 429 with Retry-After; a valid token is never refused", async () => {
    const w = await world();
    const good = await tokenFor(w.s, w.mia);
    const bad = `lkup_${"B".repeat(43)}`;
    for (let i = 0; i < 20; i++) expect((await api(w.s, bad, "me")).status, `try ${i}`).toBe(401);
    const limited = await api(w.s, bad, "me");
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("too_many_attempts");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(600);
    // more tries in the window: still 429, and nothing more in the audit
    for (let i = 0; i < 5; i++) expect((await api(w.s, bad, "me")).status).toBe(429);
    expect(audits(w.s, "api_token_refused")).toHaveLength(20);
    expect(audits(w.s, "api_rate_limited")).toHaveLength(1);
    expect(audits(w.s, "api_rate_limited")[0]?.detail).toEqual({ scope: "address" });
    // a valid token from the same address is not refused by it
    expect((await api(w.s, good.secret, "me")).status).toBe(200);
    // the window passes: 401 again, and a new window gets its own rows
    w.s.clock.advance(10 * 60_000);
    expect((await api(w.s, bad, "me")).status).toBe(401);
    for (let i = 0; i < 19; i++) await api(w.s, bad, "me");
    expect((await api(w.s, bad, "me")).status).toBe(429);
    expect(audits(w.s, "api_rate_limited")).toHaveLength(2);
    expect(audits(w.s, "api_token_refused")).toHaveLength(40);
  });

  it("a read token's POST or PATCH is 403 read_only_token before its body is read", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "read");
    for (const method of ["POST", "PATCH"]) {
      const res = await w.s.app.request(
        `/api/v1/work-orders${method === "PATCH" ? `/${w.ids.wo1}` : ""}`,
        {
          method,
          headers: { Authorization: `Bearer ${t.secret}`, "Content-Type": "application/json" },
          // not JSON at all: a gate that read the body would answer 400
          body: "this is not json",
        },
      );
      expect(res.status, method).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("read_only_token");
    }
    // a read token reads
    expect((await api(w.s, t.secret, "work-orders")).status).toBe(200);
  });

  it("a body above 256 KB is 413 even before the token is looked at", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    for (const secret of [t.secret, null]) {
      const res = await w.s.app.request("/api/v1/work-orders", {
        method: "POST",
        headers: {
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          "Content-Type": "application/json",
          "Content-Length": String(256 * 1024 + 1),
        },
        body: "{}",
      });
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: string }).error).toBe("too_large");
    }
    const exact = await w.s.app.request("/api/v1/me", {
      headers: { Authorization: `Bearer ${t.secret}`, "Content-Length": String(256 * 1024) },
    });
    expect(exact.status).toBe(200);
  });

  it("600 requests a minute per token, then 429 rate_limited with Retry-After and one audit row", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const other = await tokenFor(w.s, w.tom);
    for (let i = 0; i < API_TOKEN_REQUESTS; i++) {
      const a = await api(w.s, t.secret, "me");
      if (a.status !== 200) throw new Error(`request ${i}: ${a.status}`);
    }
    const limited = await api(w.s, t.secret, "me");
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    for (let i = 0; i < 3; i++) expect((await api(w.s, t.secret, "me")).status).toBe(429);
    const rows = audits(w.s, "api_rate_limited");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: w.mia,
      node: t.id,
      detail: { scope: "token", token_id: t.id },
    });
    // another token is its own bucket
    expect((await api(w.s, other.secret, "me")).status).toBe(200);
    // after the window the token works, and a new window gets its own row
    w.s.clock.advance(60_000);
    expect((await api(w.s, t.secret, "me")).status).toBe(200);
  }, 60_000);

  it("120 writes (POST, PATCH) a minute per token: the 121st is 429 whatever the route says", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    for (let i = 0; i < API_TOKEN_WRITES; i++) {
      const a = await api(w.s, t.secret, "me", { method: "POST", body: {} });
      expect(a.status).not.toBe(429);
    }
    const limited = await api(w.s, t.secret, "me", { method: "POST", body: {} });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("rate_limited");
    // reads are on the other limit
    expect((await api(w.s, t.secret, "me")).status).toBe(200);
    expect(audits(w.s, "api_rate_limited")).toHaveLength(1);
  });

  it("503 restoring while a restore swaps the database, with or without a token", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    w.s.runtime.restoring = true;
    try {
      for (const secret of [t.secret, null]) {
        const a = await api(w.s, secret, "me");
        expect(a.status).toBe(503);
        expect(a.body).toEqual({ error: "restoring", message: API_ERRORS.restoring });
      }
    } finally {
      w.s.runtime.restoring = false;
    }
  });

  it("each use touches last_used_at and the node, at most once a minute", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const used = () =>
      w.s.runtime.db.get<{ last_used_at: number | null }>(
        "SELECT last_used_at FROM api_token WHERE node_id = $id",
        { id: t.id },
      )?.last_used_at;
    expect(used()).toBeNull();
    const first = w.s.clock.now();
    await api(w.s, t.secret, "me");
    expect(used()).toBe(first);
    w.s.clock.advance(30_000);
    await api(w.s, t.secret, "me");
    expect(used()).toBe(first);
    w.s.clock.advance(30_000);
    await api(w.s, t.secret, "me");
    expect(used()).toBe(first + 60_000);
    // a refused use is not a use
    const revoked = await tokenFor(w.s, w.tom);
    w.s.runtime.apiTokens.revoke(revoked.id, w.mia);
    await api(w.s, revoked.secret, "me");
    expect(
      w.s.runtime.db.get<{ last_used_at: number | null }>(
        "SELECT last_used_at FROM api_token WHERE node_id = $id",
        { id: revoked.id },
      )?.last_used_at,
    ).toBeNull();
  });

  it("a token is no session: the token secret on /api/*, a session on /api/v1 — both 401", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.admin.person_id, "write");
    expect((await api(w.s, t.secret, "/api/session")).status).toBe(401);
    expect((await api(w.s, t.secret, "/api/export/everything.json")).status).toBe(401);
    expect((await api(w.s, w.admin.token, "me")).status).toBe(401);
    expect((await api(w.s, w.admin.token, "work-orders")).status).toBe(401);
  });
});

describe("the reads: list and get (contracts §115.6, §115.7)", () => {
  it("lists every resource as the person's own bootstrap does, records as stored, numbers included", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const wos = await api(w.s, t.secret, "work-orders?include_deleted=true");
    expect(wos.status).toBe(200);
    expect(Object.keys(wos.body).sort()).toEqual(["data", "next_cursor", "sync_token"]);
    expect(wos.body.next_cursor).toBeNull();
    expect(wos.body.sync_token).toBe(`${w.s.runtime.epoch}.${w.s.runtime.authority.seq_high}`);
    const rows = asRecords(wos);
    expect(idsOf(rows)).toEqual([w.ids.wo1, w.ids.wo2, w.ids.wo3, w.ids.woGone].sort());
    const wo1 = rows.find((r) => r.id === w.ids.wo1);
    expect(wo1).toMatchObject({
      id: w.ids.wo1,
      site_id: w.site,
      title: "Tom's",
      assignee_id: w.tom,
      asset_id: w.ids.asset,
    });
    expect(wo1?.number).toMatch(/^WO-\d+$/);
    // the record is the stored fields: unix ms, no envelope, no clocks
    expect(typeof wo1?.created_at).toBe("number");
    expect(wo1).not.toHaveProperty("_clocks");
    expect(rows.find((r) => r.id === w.ids.woGone)?.deleted_at).toBeTypeOf("number");
    // the numbers of the others
    const reqs = asRecords(await api(w.s, t.secret, "requests"));
    expect(reqs.every((r) => /^REQ-\d+$/.test(r.number as string))).toBe(true);
    const assets = asRecords(await api(w.s, t.secret, "assets"));
    expect(assets.map((a) => a.code)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^A-\d+$/)]),
    );
    // append-only: a movement and a reading carry retracted_by
    const moves = asRecords(await api(w.s, t.secret, "stock-movements"));
    expect(moves).toEqual([
      expect.objectContaining({ id: w.ids.move, delta: 5, reason: "receipt", retracted_by: null }),
    ]);
    const readings = asRecords(await api(w.s, t.secret, "meter-readings"));
    expect(readings[0]).toMatchObject({ id: w.ids.reading, value: 10, retracted_by: null });
    // every resource of the table answers 200 for a manager
    for (const r of API_RESOURCES) {
      const a = await api(w.s, t.secret, r.path);
      expect(a.status, r.path).toBe(200);
    }
  });

  it("people, sites, storerooms, categories and PM schedules are readable and read only", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const people = asRecords(await api(w.s, t.secret, "people"));
    expect(people.map((p) => p.name)).toEqual(
      expect.arrayContaining(["Mia Manager", "Tom Tech", "Olga Operator"]),
    );
    expect(asRecords(await api(w.s, t.secret, "sites")).map((x) => x.id)).toContain(w.site);
    expect(asRecords(await api(w.s, t.secret, "storerooms")).map((x) => x.id)).toContain(
      w.ids.room,
    );
    expect(idsOf(asRecords(await api(w.s, t.secret, "categories")))).toEqual([w.ids.cat]);
    expect(idsOf(asRecords(await api(w.s, t.secret, "pm-schedules")))).toEqual([w.ids.pm]);
    // pass A has no write route; read-only resources never will
    for (const path of ["people", "sites", "storerooms", "categories", "pm-schedules"]) {
      expect((await api(w.s, t.secret, path, { method: "POST", body: {} })).status).toBe(404);
    }
  });

  it("get: 200 with the record (a deleted one too), 404 for unknown, unreadable and not-a-ULID", async () => {
    const w = await world();
    const mia = await tokenFor(w.s, w.mia);
    const ok = await api(w.s, mia.secret, `work-orders/${w.ids.wo1}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ data: expect.objectContaining({ id: w.ids.wo1, title: "Tom's" }) });
    const gone = await api(w.s, mia.secret, `work-orders/${w.ids.woGone}`);
    expect(gone.status).toBe(200);
    expect((gone.body.data as Record<string, unknown>).deleted_at).toBeTypeOf("number");
    const notFound = { error: "not_found", message: API_ERRORS.not_found };
    // unknown, not a ULID, another resource's id, another site's record
    for (const path of [
      `work-orders/${ulid(5)}`,
      "work-orders/nope",
      `work-orders/${w.ids.req1}`,
      `work-orders/${w.ids.woB}`,
    ]) {
      const a = await api(w.s, mia.secret, path);
      expect(a.status, path).toBe(404);
      expect(a.body, path).toEqual(notFound);
    }
    // the same answer for "no such record" and "not yours": no existence oracle
    const olga = await tokenFor(w.s, w.olga);
    const hidden = await api(w.s, olga.secret, `work-orders/${w.ids.wo3}`);
    const absent = await api(w.s, olga.secret, `work-orders/${ulid(6)}`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(absent.body);
    // get takes include_deleted (for the lines of an order) and nothing else
    expect(
      (await api(w.s, mia.secret, `work-orders/${w.ids.wo1}?include_deleted=true`)).status,
    ).toBe(200);
    expect((await api(w.s, mia.secret, `work-orders/${w.ids.wo1}?foo=1`)).status).toBe(400);
  });

  it("reads through the person's rights: an operator sees only their own request and their own work order", async () => {
    const w = await world();
    const olga = await tokenFor(w.s, w.olga);
    expect(idsOf(asRecords(await api(w.s, olga.secret, "requests")))).toEqual([w.ids.req1]);
    expect(idsOf(asRecords(await api(w.s, olga.secret, "work-orders")))).toEqual([w.ids.wo2]);
    expect((await api(w.s, olga.secret, `requests/${w.ids.req2}`)).status).toBe(404);
    expect((await api(w.s, olga.secret, `requests/${w.ids.req3}`)).status).toBe(404);
    expect((await api(w.s, olga.secret, `requests/${w.ids.req1}`)).status).toBe(200);
    // no inventory for an operator
    expect(asRecords(await api(w.s, olga.secret, "parts"))).toEqual([]);
    expect(asRecords(await api(w.s, olga.secret, "stock-movements"))).toEqual([]);
    // a technician sees the site's work, not another site's
    const tom = await tokenFor(w.s, w.tom);
    expect(idsOf(asRecords(await api(w.s, tom.secret, "work-orders")))).toEqual(
      [w.ids.wo1, w.ids.wo2, w.ids.wo3].sort(),
    );
    expect((await api(w.s, tom.secret, `work-orders/${w.ids.woB}`)).status).toBe(404);
    // and the manager of the other site sees only theirs
    const bea = await tokenFor(w.s, w.bea);
    expect(idsOf(asRecords(await api(w.s, bea.secret, "work-orders")))).toEqual([w.ids.woB]);
    expect(idsOf(asRecords(await api(w.s, bea.secret, "assets")))).toEqual([w.ids.assetB]);
  });

  it("a purchase order carries its readable lines, without deleted ones unless include_deleted", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const list = asRecords(await api(w.s, t.secret, "purchase-orders"));
    expect(list).toHaveLength(1);
    expect(list[0]?.number).toMatch(/^PO-\d+$/);
    const lines = list[0]?.lines as Array<Record<string, unknown>>;
    expect(idsOf(lines)).toEqual([w.ids.line1]);
    expect(lines[0]).toMatchObject({ purchase_order_id: w.ids.po, qty: 3, part_id: w.ids.part });
    const all = asRecords(await api(w.s, t.secret, "purchase-orders?include_deleted=true"));
    expect(idsOf(all[0]?.lines as Array<Record<string, unknown>>)).toEqual(
      [w.ids.line1, w.ids.line2].sort(),
    );
    const one = await api(w.s, t.secret, `purchase-orders/${w.ids.po}`);
    expect(idsOf((one.body.data as { lines: Array<Record<string, unknown>> }).lines)).toEqual([
      w.ids.line1,
    ]);
    const oneAll = await api(w.s, t.secret, `purchase-orders/${w.ids.po}?include_deleted=true`);
    expect(
      idsOf((oneAll.body.data as { lines: Array<Record<string, unknown>> }).lines),
    ).toHaveLength(2);
    // a technician at the site reads it too; an operator reads neither
    const tom = await tokenFor(w.s, w.tom);
    expect(asRecords(await api(w.s, tom.secret, "purchase-orders"))).toHaveLength(1);
    const olga = await tokenFor(w.s, w.olga);
    expect(asRecords(await api(w.s, olga.secret, "purchase-orders"))).toEqual([]);
  });
});

describe("filters, pages and the cursor (contracts §115.6)", () => {
  it("include_deleted: editable lists leave deleted ones out unless asked; append-only lists everything", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const live = idsOf(asRecords(await api(w.s, t.secret, "work-orders")));
    expect(live).not.toContain(w.ids.woGone);
    const all = idsOf(asRecords(await api(w.s, t.secret, "work-orders?include_deleted=true")));
    expect(all).toContain(w.ids.woGone);
    expect(idsOf(asRecords(await api(w.s, t.secret, "work-orders?include_deleted=false")))).toEqual(
      live,
    );
    // a retracted movement and its retract row are both listed, with or without the parameter
    const retract = rec(
      "inventory_movement",
      {
        site_id: w.site,
        part_id: w.ids.part,
        storeroom_id: w.ids.room,
        delta: -5,
        reason: "adjustment",
        by: w.mia,
        retracts: w.ids.move,
      },
      w.s.clock.now(),
      "retract",
    );
    await seed(w.s, [retract]);
    for (const q of ["", "?include_deleted=true"]) {
      const moves = asRecords(await api(w.s, t.secret, `stock-movements${q}`));
      expect(idsOf(moves)).toEqual([w.ids.move, retract.entity_id].sort());
      expect(moves.find((m) => m.id === w.ids.move)?.retracted_by).toBe(retract.entity_id);
    }
  });

  it("site_id keeps one site's rows, and the org-wide parts and vendors with it", async () => {
    const w = await world();
    const admin = await tokenFor(w.s, w.admin.person_id);
    const bea = await tokenFor(w.s, w.bea);
    const parts = idsOf(asRecords(await api(w.s, admin.secret, `parts?site_id=${w.site}`)));
    expect(parts).toEqual([w.ids.part, w.ids.partOrg].sort());
    expect(idsOf(asRecords(await api(w.s, bea.secret, `parts?site_id=${w.siteB}`)))).toEqual(
      [w.ids.partB, w.ids.partOrg].sort(),
    );
    expect(idsOf(asRecords(await api(w.s, bea.secret, `vendors?site_id=${w.siteB}`)))).toEqual([
      w.ids.vendorOrg,
    ]);
    expect(idsOf(asRecords(await api(w.s, bea.secret, `work-orders?site_id=${w.siteB}`)))).toEqual([
      w.ids.woB,
    ]);
    // sites are filtered by their own id
    expect(idsOf(asRecords(await api(w.s, bea.secret, `sites?site_id=${w.siteB}`)))).toEqual([
      w.siteB,
    ]);
    // a site the person does not read: an empty list (the org-wide rows aside), never an error
    const mia = await tokenFor(w.s, w.mia);
    const none = await api(w.s, mia.secret, `work-orders?site_id=${w.siteB}`);
    expect(none.status).toBe(200);
    expect(asRecords(none)).toEqual([]);
    expect(asRecords(await api(w.s, mia.secret, `work-orders?site_id=${ulid(77)}`))).toEqual([]);
    expect(idsOf(asRecords(await api(w.s, admin.secret, `parts?site_id=${w.siteB}`)))).toEqual([
      w.ids.partOrg,
    ]);
  });

  it("bad queries are 400 invalid_query: unknown or repeated parameter, bad limit, site_id on people, bad values", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    for (const q of [
      "work-orders?foo=1",
      "work-orders?updated_since=1",
      "work-orders?limit=0",
      "work-orders?limit=501",
      "work-orders?limit=abc",
      "work-orders?limit=-1",
      "work-orders?limit=1&limit=2",
      "work-orders?limit=",
      "work-orders?site_id=nope",
      "work-orders?include_deleted=yes",
      "work-orders?include_deleted=1",
      "work-orders?changed_since=nope",
      "work-orders?changed_since=.5",
      `work-orders?changed_since=${w.s.runtime.epoch}`,
      `work-orders?changed_since=${w.s.runtime.epoch}.x`,
      `people?site_id=${w.site}`,
      `categories?site_id=${w.site}`,
    ]) {
      const a = await api(w.s, t.secret, q);
      expect(a.status, q).toBe(400);
      expect(a.body.error, q).toBe("invalid_query");
      expect(a.body.message, q).toBe(API_ERRORS.invalid_query);
    }
    // the limits themselves are fine
    for (const q of ["work-orders?limit=1", "work-orders?limit=500", "work-orders?limit=100"]) {
      expect((await api(w.s, t.secret, q)).status, q).toBe(200);
    }
  });

  it("pages by id: any limit gives the same records, the cursor chain ends with null, sync_token is the first page's", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    // more work orders to page through
    const at = w.s.clock.now();
    await seed(
      w.s,
      Array.from({ length: 7 }, (_, i) =>
        rec("work_order", { site_id: w.site, title: `Extra ${i}` }, at + i),
      ),
    );
    const everything = await listAll(
      w.s,
      t.secret,
      "work-orders",
      { include_deleted: "true" },
      500,
    );
    expect(everything.pages).toBe(1);
    expect(everything.data).toHaveLength(11);
    expect(idsOf(everything.data)).toEqual([...idsOf(everything.data)].sort());
    for (const limit of [1, 2, 3, 5, 10, 11, 12]) {
      const paged = await listAll(w.s, t.secret, "work-orders", { include_deleted: "true" }, limit);
      expect(paged.data, `limit ${limit}`).toEqual(everything.data);
      expect(paged.pages).toBe(Math.ceil(11 / limit));
    }
    // writes between pages do not change the sync_token of the listing
    const first = await api(w.s, t.secret, "work-orders?limit=2");
    const token = first.body.sync_token as string;
    await seed(w.s, [rec("work_order", { site_id: w.site, title: "Later" }, w.s.clock.now())]);
    const second = await api(w.s, t.secret, `work-orders?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.status).toBe(200);
    expect(second.body.sync_token).toBe(token);
    // a page of exactly `limit` records has no next page
    const exact = await api(w.s, t.secret, "work-orders?limit=500");
    expect(exact.body.next_cursor).toBeNull();
  });

  it("a cursor is for one request: garbage or other filters are 400 invalid_cursor, another epoch is 409", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const first = await api(w.s, t.secret, "work-orders?limit=1");
    const cursor = first.body.next_cursor as string;
    expect(cursor).toBeTypeOf("string");
    const bad = async (q: string) => {
      const a = await api(w.s, t.secret, q);
      expect(a.status, q).toBe(400);
      expect(a.body.error, q).toBe("invalid_cursor");
    };
    await bad("work-orders?cursor=%%%");
    await bad("work-orders?cursor=bm90IGpzb24");
    await bad(`work-orders?cursor=${Buffer.from("{}").toString("base64url")}`);
    await bad(
      `work-orders?cursor=${Buffer.from(JSON.stringify({ v: 1, m: "all" })).toString("base64url")}`,
    );
    await bad("work-orders?cursor=");
    // other filters than its own, another resource, another mode
    await bad(`work-orders?limit=1&include_deleted=true&cursor=${cursor}`);
    await bad(`work-orders?limit=1&site_id=${w.site}&cursor=${cursor}`);
    await bad(`requests?limit=1&cursor=${cursor}`);
    await bad(`work-orders?limit=1&changed_since=${w.s.runtime.epoch}.0&cursor=${cursor}`);
    // its own filters with another limit are fine
    expect((await api(w.s, t.secret, `work-orders?limit=3&cursor=${cursor}`)).status).toBe(200);
    // a cursor of an older epoch (after a restore): 409, list everything again
    const snap = w.s.runtime.snapshot();
    const restored = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in restored).toBe(false);
    const stale = await api(w.s, t.secret, `work-orders?limit=1&cursor=${cursor}`);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("sync_token_expired");
  });
});

describe("the reader's indexes and queue (contracts §115.6, review of §115 finding 3)", () => {
  /** Counts the store's scans per entity while `fn` runs. */
  async function scans(w: World, fn: () => Promise<void>): Promise<Record<string, number>> {
    const store = w.s.runtime.authority.store as unknown as {
      scan: (entity: string) => Iterable<unknown>;
    };
    const real = store.scan;
    const counts: Record<string, number> = {};
    store.scan = (entity: string) => {
      counts[entity] = (counts[entity] ?? 0) + 1;
      return real(entity);
    };
    try {
      await fn();
    } finally {
      store.scan = real;
    }
    return counts;
  }

  it("the sorted ids of an entity are built once: pages and updates reuse them, a new or removed record builds them again", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const at = w.s.clock.now();
    const extras = Array.from({ length: 9 }, (_, i) =>
      rec("work_order", { site_id: w.site, title: `Extra ${i}` }, at + i),
    );
    await seed(w.s, extras);
    const walk = async (): Promise<string[]> =>
      idsOf((await listAll(w.s, t.secret, "work-orders", { include_deleted: "true" }, 2)).data);
    const store = w.s.runtime.authority.store;
    // the first walk reads the entity once for all its pages
    const first: { ids: string[] } = { ids: [] };
    const cold = await scans(w, async () => {
      first.ids = await walk();
    });
    expect(first.ids).toHaveLength(13);
    expect(cold.work_order).toBe(1);
    // a change of a field is seen at once and costs no new scan
    const target = extras[3]?.entity_id as string;
    expect(first.ids).toContain(target);
    await seed(w.s, [rec("work_order", { title: "Renamed" }, w.s.clock.now(), "update", target)]);
    const warm = await scans(w, async () => {
      const ids = await walk();
      expect(ids).toEqual(first.ids);
      const row = (await api(w.s, t.secret, `work-orders/${target}`)).body.data as Json;
      expect(row.title).toBe("Renamed");
      const listed = (await listAll(w.s, t.secret, "work-orders", {}, 500)).data.find(
        (r) => r.id === target,
      );
      expect(listed?.title).toBe("Renamed");
    });
    expect(warm.work_order ?? 0).toBe(0);
    // a record added is in the next listing, at its place in the id order
    const added = rec("work_order", { site_id: w.site, title: "Added" }, w.s.clock.now());
    await seed(w.s, [added]);
    let after: string[] = [];
    const rebuilt = await scans(w, async () => {
      after = await walk();
    });
    expect(rebuilt.work_order).toBe(1);
    expect(after).toEqual([...first.ids, added.entity_id].sort());
    // a record taken out of the store (a forget) is gone from the next one
    store.remove("work_order", target);
    expect(await walk()).toEqual(after.filter((id) => id !== target));
  });

  it("a purchase order's lines are grouped once per generation of the lines; a new line shows at once", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const at = w.s.clock.now();
    const orders = Array.from({ length: 4 }, (_, i) =>
      rec("purchase_order", { site_id: w.site, vendor_id: w.ids.vendor }, at + i),
    );
    await seed(w.s, orders);
    const lines = orders.map((o, i) =>
      rec(
        "purchase_order_line",
        {
          site_id: w.site,
          purchase_order_id: o.entity_id,
          part_id: w.ids.part,
          storeroom_id: w.ids.room,
          qty: i + 1,
        },
        at + 10 + i,
      ),
    );
    await seed(w.s, lines);
    const walk = async (
      limit: number,
    ): Promise<{ counts: Record<string, number>; pages: number }> => {
      let pages = 0;
      const counts = await scans(w, async () => {
        const all = await listAll(w.s, t.secret, "purchase-orders", {}, limit);
        pages = all.pages;
        expect(all.data).toHaveLength(5);
        for (const o of orders) {
          const row = all.data.find((r) => r.id === o.entity_id);
          expect(((row?.lines ?? []) as Json[]).map((l) => l.qty)).toHaveLength(1);
        }
      });
      return { counts, pages };
    };
    // the first walk builds the ids of the orders and the grouping of the lines
    const cold = await walk(500);
    expect(cold.counts.purchase_order_line).toBeGreaterThan(0);
    expect(cold.counts.purchase_order).toBeGreaterThan(0);
    // nothing was added or removed since: five pages, then two, read neither entity again (the
    // read predicate's own memos fill in once, on the second walk)
    await walk(2);
    const five = await walk(1);
    const two = await walk(3);
    expect(five.pages).toBe(5);
    expect(two.pages).toBe(2);
    for (const again of [five, two]) {
      expect(again.counts.purchase_order ?? 0).toBe(0);
      expect(again.counts.purchase_order_line ?? 0).toBe(0);
    }
    // a line added is on its order the next time
    const extra = rec(
      "purchase_order_line",
      {
        site_id: w.site,
        purchase_order_id: orders[0]?.entity_id,
        part_id: w.ids.partOrg,
        storeroom_id: w.ids.room,
        qty: 9,
      },
      w.s.clock.now(),
    );
    await seed(w.s, [extra]);
    const one = (await api(w.s, t.secret, `purchase-orders/${orders[0]?.entity_id}`)).body
      .data as Json;
    expect((one.lines as Json[]).map((l) => l.qty).sort()).toEqual([1, 9]);
  });

  it("changes mode reads the log in place: no copy of its tail, whatever the page", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const first = await api(w.s, t.secret, "work-orders?limit=1");
    const token = first.body.sync_token as string;
    await seed(
      w.s,
      Array.from({ length: 5 }, (_, i) =>
        rec("work_order", { site_id: w.site, title: `Changed ${i}` }, w.s.clock.now() + i),
      ),
    );
    const log = w.s.runtime.authority.log as unknown as Record<string, unknown>;
    const forbid = (name: string) => {
      Object.defineProperty(log, name, {
        configurable: true,
        value: () => {
          throw new Error(`the log was copied by ${name}`);
        },
      });
    };
    for (const name of ["slice", "filter", "map", "concat"]) forbid(name);
    try {
      const all = await listAll(w.s, t.secret, "work-orders", { changed_since: token }, 2);
      expect(all.data).toHaveLength(5);
    } finally {
      for (const name of ["slice", "filter", "map", "concat"]) delete log[name];
    }
  });

  it("list computations run one at a time and the event loop is let in after each", async () => {
    const queue = new ListQueue();
    const events: string[] = [];
    const task = (name: string, fail = false) =>
      queue.run(() => {
        events.push(`start ${name}`);
        events.push(`end ${name}`);
        if (fail) throw new Error(`${name} failed`);
        return name;
      });
    // a timer-like probe: one tick per turn of the event loop, for as long as the line runs
    let running = true;
    const tick = () => {
      events.push("tick");
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    // three requests arrive together
    const settled = await Promise.allSettled([task("a"), task("b", true), task("c")]);
    running = false;
    expect(settled.map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual([
      "a",
      "failed",
      "c",
    ]);
    // never overlapping, in order, and a turn of the loop between every two computations
    expect(events.filter((e) => e !== "tick")).toEqual([
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
    const between = (x: string, y: string) =>
      events.slice(events.indexOf(x), events.indexOf(y)).includes("tick");
    expect(between("end a", "start b")).toBe(true);
    expect(between("end b", "start c")).toBe(true);
  });

  it("lists go through the queue: a burst of requests is answered in order and every answer is whole", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => api(w.s, t.secret, "work-orders?limit=2")),
    );
    for (const a of answers) {
      expect(a.status).toBe(200);
      expect(a.body.data).toEqual(answers[0]?.body.data);
    }
  });
});

describe("changes mode: changed_since the server's sequence (contracts §115.6)", () => {
  it("returns the records an accepted entry touched after the token, with a new token, deleted ones included", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const first = await listAll(w.s, t.secret, "work-orders");
    const since = first.sync_token;
    // nothing changed: nothing, and the same sequence
    const quiet = await api(w.s, t.secret, `work-orders?changed_since=${since}`);
    expect(quiet.status).toBe(200);
    expect(asRecords(quiet)).toEqual([]);
    expect(quiet.body.sync_token).toBe(since);
    const at = w.s.clock.now();
    await seed(w.s, [
      rec("work_order", { title: "Renamed" }, at, "update", w.ids.wo1),
      rec("work_order", {}, at + 1, "delete", w.ids.wo3),
      rec("work_order", { site_id: w.site, title: "Brand new" }, at + 2),
      rec("work_order", { site_id: w.siteB, title: "Not mine" }, at + 3),
    ]);
    const changed = await api(w.s, t.secret, `work-orders?changed_since=${since}`);
    expect(changed.status).toBe(200);
    const rows = asRecords(changed);
    expect(rows.map((r) => r.title)).toEqual(["Renamed", "Nobody's", "Brand new"]);
    expect(rows[1]?.deleted_at).toBeTypeOf("number");
    expect(changed.body.sync_token).toBe(`${w.s.runtime.epoch}.${w.s.runtime.authority.seq_high}`);
    // polling again with the new token: nothing, until something else happens
    const again = await api(w.s, t.secret, `work-orders?changed_since=${changed.body.sync_token}`);
    expect(asRecords(again)).toEqual([]);
    // site_id applies; so does the person's right to read
    const bea = await tokenFor(w.s, w.bea);
    const beas = await api(w.s, bea.secret, `work-orders?changed_since=${since}`);
    expect(asRecords(beas).map((r) => r.title)).toEqual(["Not mine"]);
    const filtered = await api(
      w.s,
      t.secret,
      `work-orders?changed_since=${since}&site_id=${w.site}`,
    );
    expect(asRecords(filtered)).toHaveLength(3);
    // pages of the changes: the cursor walks them in order of change
    const p1 = await api(w.s, t.secret, `work-orders?changed_since=${since}&limit=2`);
    expect(asRecords(p1)).toHaveLength(2);
    const p2 = await api(
      w.s,
      t.secret,
      `work-orders?changed_since=${since}&limit=2&cursor=${p1.body.next_cursor}`,
    );
    expect([...asRecords(p1), ...asRecords(p2)].map((r) => r.title)).toEqual([
      "Renamed",
      "Nobody's",
      "Brand new",
    ]);
    expect(p2.body.next_cursor).toBeNull();
    expect(p1.body.sync_token).toBe(p2.body.sync_token);
  });

  it("a change an old phone made offline is not missed: its stamp is two days back, its sequence is new", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    // the work orders were written three days ago, the phone's clock is two days behind
    w.s.clock.advance(3 * DAY);
    const since = (await listAll(w.s, t.secret, "work-orders")).sync_token;
    // a manager's phone whose clock is two days behind pushes an edit made "then"
    const keys = await generateKeyPair();
    const node = new ClientNode({
      node_id: ulid(),
      keys,
      policies: serverPolicies().policies,
      clock: new testkit.ManualClock(w.s.clock.now() - 2 * DAY),
    });
    const invite = await w.s.runtime.createInvite(w.mia, 60_000);
    const paired = await w.s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: invite.code,
        node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone", label: "old" },
      }),
    });
    expect(paired.status).toBe(200);
    const session = (await paired.json()) as {
      token: string;
      person_id: string;
      role: "manager";
      site_ids: string[];
    };
    node.signIn(session.person_id);
    const phone = clientFor(w.s, node, session);
    await phone.sync();
    await node.localWrite({
      entity: "work_order",
      entity_id: w.ids.wo1 as string,
      kind: "update",
      payload: { title: "Edited offline" },
    });
    const out = await phone.sync();
    expect(out.push?.rejected).toEqual([]);
    const row = w.s.runtime.authority.store.get("work_order", w.ids.wo1 as string);
    expect(Number(row?.fields.updated_at)).toBeLessThan(w.s.clock.now() - DAY);
    // by time the change is invisible; by the sequence it is the next page
    const changed = await api(w.s, t.secret, `work-orders?changed_since=${since}`);
    expect(asRecords(changed).map((r) => r.title)).toEqual(["Edited offline"]);
  });

  it("a token of another epoch, from the future or below the retention floor is 409 sync_token_expired", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "read", null);
    const stale = (await listAll(w.s, t.secret, "work-orders")).sync_token;
    const expired = (q: string) => api(w.s, t.secret, `work-orders?changed_since=${q}`);
    const future = await expired(`${w.s.runtime.epoch}.${w.s.runtime.authority.seq_high + 1}`);
    expect(future.status).toBe(409);
    expect(future.body).toEqual({
      error: "sync_token_expired",
      message: API_ERRORS.sync_token_expired,
    });
    expect((await expired(`${ulid(3)}.0`)).status).toBe(409);
    // below the floor after retention: ops pruned, the token before them cannot be answered
    await seed(w.s, [rec("work_order", { site_id: w.site, title: "Before" }, w.s.clock.now())]);
    w.s.runtime.journal.exportNow();
    w.s.clock.advance(181 * DAY);
    await seed(w.s, [rec("work_order", { site_id: w.site, title: "After" }, w.s.clock.now())]);
    w.s.runtime.journal.exportNow();
    const report = w.s.runtime.retention.runNow();
    expect(report.ops_pruned).toBeGreaterThan(0);
    const floor = w.s.runtime.authority.floor_seq;
    expect(floor).toBeGreaterThan(Number(stale.split(".")[1]));
    const below = await expired(stale);
    expect(below.status).toBe(409);
    expect(below.body.error).toBe("sync_token_expired");
    // at the floor it is answered; and a fresh listing's token always is
    expect((await expired(`${w.s.runtime.epoch}.${floor}`)).status).toBe(200);
    const fresh = (await listAll(w.s, t.secret, "work-orders")).sync_token;
    expect((await expired(fresh)).status).toBe(200);
    // a restore: the old token's epoch is gone, and the token (a row of the snapshot) still works
    const snap = w.s.runtime.snapshot();
    await w.s.runtime.restore({ file: snap.file, journal: false });
    const afterRestore = await expired(fresh);
    expect(afterRestore.status).toBe(409);
    expect((await api(w.s, t.secret, "me")).status).toBe(200);
    expect((await expired((await listAll(w.s, t.secret, "work-orders")).sync_token)).status).toBe(
      200,
    );
  });

  it("a purchase order is touched by an entry on one of its lines; a retract touches the row it cancels", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia);
    const at = w.s.clock.now();
    const washer = rec("part", { site_id: w.site, name: "Washer" }, at);
    await seed(w.s, [washer]);
    const poSince = (await listAll(w.s, t.secret, "purchase-orders")).sync_token;
    const moveSince = (await listAll(w.s, t.secret, "stock-movements")).sync_token;
    const line3 = rec(
      "purchase_order_line",
      {
        site_id: w.site,
        purchase_order_id: w.ids.po,
        part_id: washer.entity_id,
        storeroom_id: w.ids.room,
        qty: 9,
      },
      at,
    );
    const retract = rec(
      "inventory_movement",
      {
        site_id: w.site,
        part_id: w.ids.part,
        storeroom_id: w.ids.room,
        delta: -5,
        reason: "adjustment",
        by: w.mia,
        retracts: w.ids.move,
      },
      at + 1,
      "retract",
    );
    await seed(w.s, [line3, retract]);
    const pos = await api(w.s, t.secret, `purchase-orders?changed_since=${poSince}`);
    expect(idsOf(asRecords(pos))).toEqual([w.ids.po]);
    expect(idsOf(asRecords(pos)[0]?.lines as Array<Record<string, unknown>>)).toContain(
      line3.entity_id,
    );
    const moves = await api(w.s, t.secret, `stock-movements?changed_since=${moveSince}`);
    expect(idsOf(asRecords(moves))).toEqual([w.ids.move, retract.entity_id].sort());
    // a deleted line shows in the lines of a changed order
    await seed(w.s, [rec("purchase_order_line", {}, w.s.clock.now(), "delete", w.ids.line1)]);
    const afterDelete = await api(
      w.s,
      t.secret,
      `purchase-orders?changed_since=${pos.body.sync_token}`,
    );
    expect(idsOf(asRecords(afterDelete))).toEqual([w.ids.po]);
    expect(idsOf(asRecords(afterDelete)[0]?.lines as Array<Record<string, unknown>>)).toContain(
      w.ids.line1,
    );
  });
});

/** The fields the engine's own create / append schema of an entity names (its `.shape`). */
function fieldsOf(entity: string): Set<string> {
  const kind = TABLES[entity as SyncedEntityName].kind === "append-only" ? "append" : "create";
  const schema = payloadSchema(entity as SyncedEntityName, kind) as unknown as {
    shape?: Record<string, unknown>;
  };
  return new Set(Object.keys(schema.shape ?? {}));
}

describe("the resource table (contracts §115.7)", () => {
  const registry = schemaRegistry();
  const FORBIDDEN = new Set([
    "id",
    "created_at",
    "updated_at",
    "_extra",
    "_clocks",
    "number",
    "deleted_at",
    "deleted_by",
    "checklist_snapshot",
    "procedure_id",
    "template_id",
    "source_request_id",
    "source_pm_id",
    "source_work_order_id",
    "auto",
    "sent_at",
    "invoice_no",
    "invoice_amount",
    "invoice_date",
    "triaged_by",
    "triaged_at",
    "work_order_id_triage",
    "merged_into_id",
    "reject_reason",
    "photo_blob_sha",
    "by",
    "at",
    "retracts",
  ]);

  it("names only real columns of its entity, never a field the server owns, and every path once", () => {
    const paths = API_RESOURCES.map((r) => r.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const r of API_RESOURCES) {
      const columns = fieldsOf(r.entity);
      const check = (what: string, keys: readonly string[], table = columns): void => {
        for (const k of keys) {
          expect(table.has(k) || k === "lines", `${r.path} ${what}: ${k} is no column`).toBe(true);
          expect(FORBIDDEN.has(k), `${r.path} ${what}: ${k} must not be writable`).toBe(false);
        }
      };
      if (r.create) {
        check("create", r.create.fields);
        for (const k of r.create.required) expect(r.create.fields).toContain(k);
      }
      if (r.patch) check("patch", r.patch.fields);
      // the field the authority numbers on the first accepted create is the one the table names
      expect(registry.get(r.entity)?.numbering?.field, `${r.path} numbered`).toBe(r.numbered);
      if (r.lines) {
        const lineColumns = fieldsOf(r.lines.entity);
        check("lines", r.lines.fields, lineColumns);
        expect(lineColumns.has(r.lines.parent)).toBe(true);
      }
      // a verb has its body, a read-only resource has none
      expect(r.verbs.includes("create")).toBe(r.create !== undefined);
      expect(r.verbs.includes("patch")).toBe(r.patch !== undefined);
      // append-only resources are created and never patched — but for the two read-only ones (the
      // costs of a work order, contracts §123.5), which have no verb at all
      if (TABLES[r.entity].kind === "append-only") {
        expect(r.verbs).toEqual(r.money ? [] : ["create"]);
      }
    }
    // a status is changed by its own route or a rule, never by a body (an asset's is its own state)
    for (const path of ["work-orders", "requests", "purchase-orders"]) {
      const r = API_RESOURCES.find((x) => x.path === path);
      expect(r?.create?.fields, path).not.toContain("status");
      expect(r?.patch?.fields ?? [], path).not.toContain("status");
    }
    // the read-only five of the section, and the two cost resources of §123.5
    expect(API_RESOURCES.filter((r) => r.verbs.length === 0).map((r) => r.path)).toEqual([
      "labor-entries",
      "additional-costs",
      "pm-schedules",
      "people",
      "sites",
      "storerooms",
      "categories",
    ]);
  });
});

// ----- the writes (contracts §115.7, §115.8) ---------------------------------------------------

type Json = Record<string, unknown>;

const post = (w: World, secret: string | null, path: string, body?: unknown, headers?: Json) =>
  api(w.s, secret, path, { method: "POST", body, headers: headers as Record<string, string> });
const patch = (w: World, secret: string | null, path: string, body?: unknown, headers?: Json) =>
  api(w.s, secret, path, { method: "PATCH", body, headers: headers as Record<string, string> });
const record = (a: ApiAnswer): Json => a.body.data as Json;
const logLength = (w: World): number => w.s.runtime.authority.log.length;
const lastOp = (w: World) => {
  const entry = w.s.runtime.authority.log[w.s.runtime.authority.log.length - 1];
  if (!entry) throw new Error("the log is empty");
  return entry.op;
};
const statesOf = (w: World, entity: string) => [...w.s.runtime.authority.store.scan(entity)];
/**
 * The world moves between a request's plan and its push: `before` runs once, just before the first
 * `tokenOps` of the next request (every precheck has passed by then). Returns the undo.
 */
function beforePush(w: World, before: () => Promise<void>): () => void {
  const rt = w.s.runtime;
  const real = rt.tokenOps.bind(rt);
  let moved = false;
  rt.tokenOps = async (node, writes) => {
    if (!moved) {
      moved = true;
      await before();
    }
    return real(node, writes);
  };
  return () => {
    rt.tokenOps = real;
  };
}
function woBodyOf(w: World, title = "Once"): Json {
  return { site_id: w.site, title };
}
function titledIn(w: World, title: string) {
  return statesOf(w, "work_order").filter((s) => s.cls === "editable" && s.fields.title === title);
}

describe("writes: create and patch (contracts §115.7, §115.8)", () => {
  it("a work order is created open with its number, signed by the token's node as the person; the answer is the record read back", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const phone = await pairClient(w.s, (await w.s.runtime.createInvite(w.mia, 3_600_000)).code);
    const before = logLength(w);
    const now = w.s.clock.now();
    const a = await post(w, t.secret, "work-orders", {
      site_id: w.site,
      title: "  Replace belt ",
      description: "Hall 2",
      priority: "high",
      assignee_id: w.tom,
      asset_id: w.ids.asset,
      due_at: T0 + DAY,
      estimate_min: 45,
      external_ref: "ERP-1",
      require_scan: "start",
    });
    expect(a.status).toBe(201);
    const wo = record(a);
    expect(wo).toMatchObject({
      site_id: w.site,
      title: "Replace belt",
      description: "Hall 2",
      priority: "high",
      type: "corrective",
      status: "open",
      assignee_id: w.tom,
      asset_id: w.ids.asset,
      due_at: T0 + DAY,
      estimate_min: 45,
      external_ref: "ERP-1",
      require_scan: "start",
      created_at: now,
      updated_at: now,
    });
    expect(wo.number).toMatch(/^WO-\d+$/);
    expect(a.headers.get("location")).toBe(`/api/v1/work-orders/${wo.id}`);
    expect(a.headers.get("idempotent-replayed")).toBeNull();
    // the same record the list and the get give
    expect((await api(w.s, t.secret, `work-orders/${wo.id}`)).body.data).toEqual(wo);
    // one op, the person's, signed by the token's node (never the system's)
    expect(logLength(w)).toBe(before + 1);
    expect(lastOp(w)).toMatchObject({
      entity: "work_order",
      entity_id: wo.id,
      kind: "create",
      actor_id: w.mia,
      node_id: t.id,
      result: { status: "accepted" },
    });
    // the phone of the same person sees it, made by that person
    await phone.sync();
    expect(phone.node.replica.get("work_order", wo.id as string)).toBeDefined();
  });

  it("a patch becomes one update with the fields that differ; equal values and an empty body write nothing; null clears", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const id = w.ids.wo3;
    const before = logLength(w);
    const described = await patch(w, t.secret, `work-orders/${id}`, { description: "Needs parts" });
    expect(described.status).toBe(200);
    expect(logLength(w)).toBe(before + 1);
    const a = await patch(w, t.secret, `work-orders/${id}`, {
      priority: "critical",
      description: null,
      title: "Nobody's",
    });
    expect(a.status).toBe(200);
    expect(record(a)).toMatchObject({ id, priority: "critical" });
    expect(record(a).description ?? null).toBeNull();
    expect(logLength(w)).toBe(before + 2);
    // `title` was equal: only the two changed fields (and the stamp) ride in the op
    expect(Object.keys(lastOp(w).payload).sort()).toEqual([
      "description",
      "priority",
      "updated_at",
    ]);
    expect(lastOp(w)).toMatchObject({ kind: "update", actor_id: w.mia, node_id: t.id });
    // the same patch again, and an empty one: 200 with the record, no op
    for (const body of [{ priority: "critical", description: null }, {}]) {
      const again = await patch(w, t.secret, `work-orders/${id}`, body);
      expect(again.status).toBe(200);
      expect(record(again)).toMatchObject({ id, priority: "critical" });
    }
    expect(logLength(w)).toBe(before + 2);
    // an absent value and null are one
    const cleared = await patch(w, t.secret, `work-orders/${id}`, { asset_id: null });
    expect(cleared.status).toBe(200);
    expect(logLength(w)).toBe(before + 2);
  });

  it("a key outside the lists is 400 invalid with detail.field, on create and on patch — nothing is written", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const never = [
      "id",
      "number",
      "status",
      "created_at",
      "updated_at",
      "_extra",
      "deleted_at",
      "closed_at",
      "hold_reason",
      "source_request_id",
      "checklist_snapshot",
      "procedure_id",
      "template_id",
      "bogus",
    ];
    for (const key of never) {
      const created = await post(w, t.secret, "work-orders", {
        site_id: w.site,
        title: "X",
        [key]: key === "status" ? "done" : "1",
      });
      expect(created.status, `create ${key}`).toBe(400);
      expect(created.body).toMatchObject({
        error: "invalid",
        message: API_ERRORS.invalid,
        detail: { field: key, message: `${key} is not writable through API v1` },
      });
      const patched = await patch(w, t.secret, `work-orders/${w.ids.wo3}`, { [key]: "1" });
      expect(patched.status, `patch ${key}`).toBe(400);
      expect((patched.body.detail as Json).field).toBe(key);
    }
    // site_id is set at creation and fixed after
    const moved = await patch(w, t.secret, `work-orders/${w.ids.wo3}`, { site_id: w.siteB });
    expect(moved.status).toBe(400);
    expect((moved.body.detail as Json).field).toBe("site_id");
    expect(logLength(w)).toBe(before);
  });

  it("the body schema is the engine's: required keys, types, enums and limits, with the issues listed", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const missing = await post(w, t.secret, "work-orders", {});
    expect(missing.status).toBe(400);
    const issues = (a: ApiAnswer) =>
      (a.body.detail as { issues: Array<{ path: string; message: string }> }).issues;
    expect(
      issues(missing)
        .map((i) => i.path)
        .sort(),
    ).toEqual(["site_id", "title"]);
    const bad = await post(w, t.secret, "work-orders", {
      site_id: "not-a-ulid",
      title: "",
      priority: "urgent",
      due_at: -5,
      helper_ids: "x",
    });
    expect(bad.status).toBe(400);
    expect(
      issues(bad)
        .map((i) => i.path)
        .sort(),
    ).toEqual(["due_at", "helper_ids", "priority", "site_id", "title"]);
    for (const i of issues(bad)) expect(i.message.length).toBeGreaterThan(0);
    // a patch: the same schema, nothing required
    const badPatch = await patch(w, t.secret, `work-orders/${w.ids.wo3}`, {
      priority: "urgent",
      estimate_min: 0,
    });
    expect(badPatch.status).toBe(400);
    expect(
      issues(badPatch)
        .map((i) => i.path)
        .sort(),
    ).toEqual(["estimate_min", "priority"]);
    expect(logLength(w)).toBe(before);
  });

  it("a request is created new, numbered, and is the token's person's own unless it names a reporter", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.tom, "write");
    const a = await post(w, t.secret, "requests", {
      site_id: w.site,
      title: "Leak at press",
      priority: "high",
      asset_id: w.ids.asset,
      location_id: w.ids.loc,
    });
    expect(a.status).toBe(201);
    expect(record(a)).toMatchObject({
      title: "Leak at press",
      status: "new",
      priority: "high",
      reporter_id: w.tom,
      asset_id: w.ids.asset,
    });
    expect(record(a).number).toMatch(/^REQ-\d+$/);
    const named = await post(w, t.secret, "requests", {
      site_id: w.site,
      title: "From the floor",
      reporter_name: "Walk-in Sam",
      reporter_contact: "555-0100",
    });
    expect(named.status).toBe(201);
    expect(record(named).reporter_id).toBeUndefined();
    expect(record(named)).toMatchObject({
      reporter_name: "Walk-in Sam",
      reporter_contact: "555-0100",
    });
    const patched = await patch(w, t.secret, `requests/${record(a).id}`, {
      title: "Leak at press 2",
      priority: "critical",
    });
    expect(patched.status).toBe(200);
    expect(record(patched)).toMatchObject({ title: "Leak at press 2", priority: "critical" });
    // triage is not the API's: no status, no work order
    for (const key of ["status", "work_order_id", "reject_reason", "triaged_by"]) {
      const refused = await patch(w, t.secret, `requests/${record(a).id}`, { [key]: "x" });
      expect(refused.status, key).toBe(400);
    }
  });

  it("assets and parts are numbered when the code is absent or null and keep a code that is given; locations and vendors too", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const admin = await tokenFor(w.s, w.admin.person_id, "write");
    const asset = await post(w, t.secret, "assets", {
      site_id: w.site,
      name: "Saw",
      manufacturer: "Acme",
    });
    expect(asset.status).toBe(201);
    expect(record(asset).code).toMatch(/^A-\d+$/);
    const nulled = await post(w, t.secret, "assets", {
      site_id: w.site,
      name: "Saw 2",
      code: null,
    });
    expect(record(nulled).code).toMatch(/^A-\d+$/);
    const given = await post(w, t.secret, "assets", {
      site_id: w.site,
      name: "Saw 3",
      code: "SAW-9",
    });
    expect(record(given).code).toBe("SAW-9");
    const renamed = await patch(w, t.secret, `assets/${record(asset).id}`, {
      name: "Band saw",
      serial: "S1",
    });
    expect(renamed.status).toBe(200);
    expect(record(renamed)).toMatchObject({
      name: "Band saw",
      serial: "S1",
      code: record(asset).code,
    });
    const part = await post(w, t.secret, "parts", {
      site_id: w.site,
      name: "Fuse",
      unit_cost: 2.5,
      min_qty: 4,
    });
    expect(part.status).toBe(201);
    expect(record(part).code).toMatch(/^P-\d+$/);
    expect(record(part)).toMatchObject({ unit_cost: 2.5, min_qty: 4 });
    // org-wide: null (the admin's right), and the part's site fixed after
    const org = await post(w, admin.secret, "parts", { site_id: null, name: "Lubricant" });
    expect(org.status).toBe(201);
    expect(record(org).site_id).toBeNull();
    const fixed = await patch(w, t.secret, `parts/${record(part).id}`, { site_id: w.siteB });
    expect(fixed.status).toBe(400);
    const loc = await post(w, t.secret, "locations", { site_id: w.site, name: "Dock", code: "D1" });
    expect(loc.status).toBe(201);
    const child = await post(w, t.secret, "locations", {
      site_id: w.site,
      name: "Bay 1",
      parent_id: record(loc).id,
    });
    expect(record(child).parent_id).toBe(record(loc).id);
    const rename = await patch(w, t.secret, `locations/${record(loc).id}`, {
      name: "Loading dock",
    });
    expect(record(rename).name).toBe("Loading dock");
    const vendor = await post(w, admin.secret, "vendors", {
      name: "Fastenal",
      email: "a@b.example",
    });
    expect(vendor.status).toBe(201);
    expect(record(vendor).site_id ?? null).toBeNull();
    const sited = await post(w, t.secret, "vendors", {
      site_id: w.site,
      name: "Local",
      phone: "555",
    });
    expect(sited.status).toBe(201);
    const vendorPatch = await patch(w, t.secret, `vendors/${record(sited).id}`, { note: "Net 30" });
    expect(record(vendorPatch).note).toBe("Net 30");
  });

  it("meters and downtime events: create and patch", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const meter = await post(w, t.secret, "meters", {
      site_id: w.site,
      asset_id: w.ids.asset,
      name: "Cycles",
      unit: "cycles",
    });
    expect(meter.status).toBe(201);
    expect(record(meter)).toMatchObject({ name: "Cycles", unit: "cycles", kind: "counter" });
    const renamed = await patch(w, t.secret, `meters/${record(meter).id}`, {
      name: "Press cycles",
      note: "x",
    });
    expect(record(renamed)).toMatchObject({ name: "Press cycles", note: "x" });
    const kind = await patch(w, t.secret, `meters/${record(meter).id}`, { kind: "gauge" });
    expect(kind.status).toBe(400);
    const down = await post(w, t.secret, "downtime-events", {
      site_id: w.site,
      asset_id: w.ids.asset,
      started_at: T0 - 3600_000,
      reason: "changeover",
    });
    expect(down.status, JSON.stringify(down.body)).toBe(201);
    const ended = await patch(w, t.secret, `downtime-events/${record(down).id}`, {
      ended_at: T0,
      note: "cleared",
    });
    expect(ended.status).toBe(200);
    expect(record(ended)).toMatchObject({ ended_at: T0, note: "cleared", reason: "changeover" });
    // contracts §147.2: the mark of a stop the LK On device recorded is nobody's to write through the API
    const marked = await post(w, t.secret, "downtime-events", {
      site_id: w.site,
      asset_id: w.ids.asset,
      started_at: T0 - 1800_000,
      source: "device",
    });
    expect(marked.status).toBe(400);
    const remarked = await patch(w, t.secret, `downtime-events/${record(down).id}`, {
      source: "device",
    });
    expect(remarked.status).toBe(400);
  });

  it("stock movements and meter readings are append-only: created, never patched; site, read_at and by/at are filled", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const now = w.s.clock.now();
    const move = await post(w, t.secret, "stock-movements", {
      part_id: w.ids.part,
      storeroom_id: w.ids.room,
      delta: 7,
      reason: "receipt",
      note: "delivery",
    });
    expect(move.status).toBe(201);
    expect(record(move)).toMatchObject({
      part_id: w.ids.part,
      storeroom_id: w.ids.room,
      site_id: w.site,
      delta: 7,
      reason: "receipt",
      by: w.mia,
      at: now,
    });
    expect(lastOp(w)).toMatchObject({
      kind: "append",
      entity: "inventory_movement",
      node_id: t.id,
    });
    const reading = await post(w, t.secret, "meter-readings", { meter_id: w.ids.meter, value: 12 });
    expect(reading.status).toBe(201);
    expect(record(reading)).toMatchObject({
      meter_id: w.ids.meter,
      site_id: w.site,
      value: 12,
      read_at: now,
      by: w.mia,
      reset: false,
    });
    const earlier = await post(w, t.secret, "meter-readings", {
      meter_id: w.ids.meter,
      value: 5,
      read_at: T0 - 5000,
    });
    expect(earlier.status, JSON.stringify(earlier.body)).toBe(201);
    expect(record(earlier).read_at).toBe(T0 - 5000);
    // a counter that goes down without a reset is the engine's refusal
    const down = await post(w, t.secret, "meter-readings", { meter_id: w.ids.meter, value: 3 });
    expect(down.status).toBe(409);
    expect(down.body.error).toBe("rejected");
    const reset = await post(w, t.secret, "meter-readings", {
      meter_id: w.ids.meter,
      value: 3,
      reset: true,
    });
    expect(reset.status).toBe(201);
    // a storeroom or a meter that is unknown (or not readable) is 400, not a guess
    const noRoom = await post(w, t.secret, "stock-movements", {
      part_id: w.ids.part,
      storeroom_id: ulid(9),
      delta: 1,
      reason: "receipt",
    });
    expect(noRoom.status).toBe(400);
    expect((noRoom.body.detail as { issues: Json[] }).issues[0]).toMatchObject({
      path: "storeroom_id",
    });
    const otherRoom = await post(w, t.secret, "stock-movements", {
      part_id: w.ids.part,
      storeroom_id: w.ids.roomB,
      delta: 1,
      reason: "receipt",
    });
    expect(otherRoom.status).toBe(400);
    const noMeter = await post(w, t.secret, "meter-readings", { meter_id: ulid(9), value: 1 });
    expect(noMeter.status).toBe(400);
    // no patch route for an append-only resource, nor a delete
    for (const [method, path] of [
      ["PATCH", `stock-movements/${record(move).id}`],
      ["PATCH", `meter-readings/${record(reading).id}`],
      ["DELETE", `work-orders/${w.ids.wo1}`],
      ["POST", "people"],
      ["POST", "sites"],
      ["PATCH", `pm-schedules/${w.ids.pm}`],
    ] as const) {
      const a = await api(w.s, t.secret, path, { method, body: {} });
      expect(a.status, `${method} ${path}`).toBe(404);
      expect(a.body.error).toBe("not_found");
    }
  });
});

describe("writes: the purchase order draft (contracts §115.7, §115.8)", () => {
  it("a draft with its lines in one request: numbered, each line carries the order's site and id, one op per record", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const a = await post(w, t.secret, "purchase-orders", {
      site_id: w.site,
      vendor_id: w.ids.vendor,
      expected_on: "2026-10-20",
      note: "Rush",
      lines: [
        {
          part_id: w.ids.part,
          storeroom_id: w.ids.room,
          qty: 4,
          unit_price: 3.25,
          vendor_part_no: "B-1",
        },
        { part_id: w.ids.partOrg, storeroom_id: w.ids.room, qty: 2, note: "grease" },
      ],
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const po = record(a);
    expect(po).toMatchObject({
      site_id: w.site,
      vendor_id: w.ids.vendor,
      status: "draft",
      expected_on: "2026-10-20",
      note: "Rush",
    });
    expect(po.number).toMatch(/^PO-\d+$/);
    expect(a.headers.get("location")).toBe(`/api/v1/purchase-orders/${po.id}`);
    const lines = po.lines as Json[];
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.part_id).sort()).toEqual([w.ids.part, w.ids.partOrg].sort());
    for (const line of lines) {
      expect(line).toMatchObject({ site_id: w.site, purchase_order_id: po.id });
    }
    expect(lines.find((l) => l.part_id === w.ids.part)).toMatchObject({
      qty: 4,
      unit_price: 3.25,
      vendor_part_no: "B-1",
      storeroom_id: w.ids.room,
    });
    // one op for the order, one for each line, all by the token's node as the person
    expect(logLength(w)).toBe(before + 3);
    const ops = w.s.runtime.authority.log.slice(before).map((e) => e.op);
    expect(ops.map((o) => [o.entity, o.kind])).toEqual([
      ["purchase_order", "create"],
      ["purchase_order_line", "create"],
      ["purchase_order_line", "create"],
    ]);
    for (const op of ops) expect(op).toMatchObject({ actor_id: w.mia, node_id: t.id });
    expect((await api(w.s, t.secret, `purchase-orders/${po.id}`)).body.data).toEqual(po);
    // an order is created and read, nothing more: no patch, no status, no lines route
    for (const [method, path] of [
      ["PATCH", `purchase-orders/${po.id}`],
      ["POST", `purchase-orders/${po.id}/status`],
      ["POST", `purchase-orders/${po.id}/lines`],
    ] as const) {
      expect((await api(w.s, t.secret, path, { method, body: {} })).status).toBe(404);
    }
  });

  it("the lines are checked before anything is signed: none, too many, a part and storeroom twice, a key outside the list", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const base = { site_id: w.site, vendor_id: w.ids.vendor };
    const line = { part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 };
    const issues = (a: ApiAnswer) => (a.body.detail as { issues: Array<{ path: string }> }).issues;
    expect((await post(w, t.secret, "purchase-orders", base)).status).toBe(400);
    const empty = await post(w, t.secret, "purchase-orders", { ...base, lines: [] });
    expect(empty.status).toBe(400);
    expect(issues(empty)[0]?.path).toBe("lines");
    const many = await post(w, t.secret, "purchase-orders", {
      ...base,
      lines: Array.from({ length: 101 }, () => line),
    });
    expect(many.status).toBe(400);
    const twice = await post(w, t.secret, "purchase-orders", {
      ...base,
      lines: [line, { ...line, part_id: w.ids.partOrg }, { ...line, qty: 5 }],
    });
    expect(twice.status).toBe(400);
    expect(twice.body).toMatchObject({ error: "invalid", detail: { index: 2 } });
    expect(issues(twice)[0]?.path).toBe("lines.2");
    const field = await post(w, t.secret, "purchase-orders", {
      ...base,
      lines: [{ ...line, site_id: w.siteB }],
    });
    expect(field.status).toBe(400);
    expect(field.body.detail).toMatchObject({ field: "lines.0.site_id" });
    const noQty = await post(w, t.secret, "purchase-orders", {
      ...base,
      lines: [{ part_id: w.ids.part, storeroom_id: w.ids.room }],
    });
    expect(issues(noQty)[0]?.path).toBe("lines.0.qty");
    const status = await post(w, t.secret, "purchase-orders", {
      ...base,
      status: "sent",
      lines: [line],
    });
    expect(status.status).toBe(400);
    expect(status.body.detail).toMatchObject({ field: "status" });
    expect(logLength(w)).toBe(before);
    expect(statesOf(w, "purchase_order")).toHaveLength(1);
  });

  it("a draft is whole or absent: every line's part and storeroom are checked before anything is signed, and no order is made (review of §115, finding 6)", async () => {
    const w = await world();
    // a manager of both plants reads a part of site B: readable for the token, wrong for the order
    const dualId = await w.s.runtime.createPerson({
      name: "Dee Dual",
      role: "manager",
      site_id: w.site,
    });
    if ("ok" in dualId) throw new Error(dualId.error);
    await seed(w.s, [
      rec(
        "membership",
        { person_id: dualId.person_id, site_id: w.siteB, role: "manager" },
        w.s.clock.now(),
      ),
    ]);
    const admin = await tokenFor(w.s, dualId.person_id, "write");
    const t = await tokenFor(w.s, w.mia, "write");
    const gone = rec("part", { site_id: w.site, name: "Gone" }, w.s.clock.now());
    await seed(w.s, [gone]);
    await seed(w.s, [rec("part", {}, w.s.clock.now(), "delete", gone.entity_id)]);
    const before = logLength(w);
    const orders = statesOf(w, "purchase_order").length;
    const base = { site_id: w.site, vendor_id: w.ids.vendor };
    const good = { part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 };
    const issue = (a: ApiAnswer) =>
      (a.body.detail as { issues: Array<{ path: string; message: string }> }).issues[0];
    const cases: Array<[string, string, Json, string, string]> = [
      // [what, token, the second line, the path of the issue, a word of its message]
      [
        "a part of another site",
        admin.secret,
        { ...good, part_id: w.ids.partB },
        "lines.1.part_id",
        "another site",
      ],
      [
        "a storeroom of another site",
        admin.secret,
        { ...good, part_id: w.ids.partOrg, storeroom_id: w.ids.roomB },
        "lines.1.storeroom_id",
        "another site",
      ],
      [
        "a part that is not there",
        t.secret,
        { ...good, part_id: ulid(77) },
        "lines.1.part_id",
        "unknown part",
      ],
      [
        "a part that was deleted",
        t.secret,
        { ...good, part_id: gone.entity_id },
        "lines.1.part_id",
        "unknown part",
      ],
      [
        "a storeroom that is not there",
        t.secret,
        { ...good, part_id: w.ids.partOrg, storeroom_id: ulid(78) },
        "lines.1.storeroom_id",
        "unknown storeroom",
      ],
      // unreadable is as good as unknown: the manager of site A does not see site B
      [
        "a part the person cannot read",
        t.secret,
        { ...good, part_id: w.ids.partB },
        "lines.1.part_id",
        "unknown part",
      ],
    ];
    for (const [what, secret, second, path, word] of cases) {
      const a = await post(w, secret, "purchase-orders", { ...base, lines: [good, second] });
      expect([what, a.status], JSON.stringify(a.body)).toEqual([what, 400]);
      expect(a.body.error, what).toBe("invalid");
      expect(a.body.detail, what).toMatchObject({ index: 1 });
      expect(issue(a)?.path, what).toBe(path);
      expect(issue(a)?.message, what).toContain(word);
      // nothing signed, no order, no first line
      expect(logLength(w), what).toBe(before);
      expect(statesOf(w, "purchase_order"), what).toHaveLength(orders);
    }
    // an org-wide part is fine on any site's order, and the same lines without the bad one are taken
    const ok = await post(w, t.secret, "purchase-orders", {
      ...base,
      lines: [good, { ...good, part_id: w.ids.partOrg }],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(statesOf(w, "purchase_order")).toHaveLength(orders + 1);
  });

  it("a viewer's draft is 403 forbidden and nothing is signed", async () => {
    const w = await world();
    const viewer = await tokenFor(w.s, w.vic, "write");
    const before = logLength(w);
    const denied = await post(w, viewer.secret, "purchase-orders", {
      site_id: w.site,
      vendor_id: w.ids.vendor,
      lines: [{ part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 }],
    });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: "forbidden", message: API_ERRORS.forbidden });
    expect(typeof (denied.body.detail as Json).reason).toBe("string");
    expect(logLength(w)).toBe(before);
  });

  it("the whole draft goes in one push: a line the authority refuses does not stop the later ones, and applied names every accepted write", async () => {
    // Review of §115, finding 2: `Authority.push` judges each op of a batch in turn against the
    // state the earlier accepted ones left, and a refused one does not stop the rest. The
    // prechecks pass here; the world moves between the plan and the push (a part is deleted), so
    // the engine's own `parent_deleted: part` refuses line 2 after the order and line 1 stood.
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const doomed = rec("part", { site_id: w.site, name: "Doomed" }, w.s.clock.now());
    await seed(w.s, [doomed]);
    const before = logLength(w);
    const undo = beforePush(w, () =>
      seed(w.s, [rec("part", {}, w.s.clock.now(), "delete", doomed.entity_id)]),
    );
    const refused = await post(w, t.secret, "purchase-orders", {
      site_id: w.site,
      vendor_id: w.ids.vendor,
      lines: [
        { part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 },
        { part_id: doomed.entity_id, storeroom_id: w.ids.room, qty: 1 },
        { part_id: w.ids.partOrg, storeroom_id: w.ids.room, qty: 1 },
      ],
    });
    undo();
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toBe("rejected");
    const detail = refused.body.detail as {
      reason: string;
      applied: Array<{ entity: string; id: string }>;
    };
    expect(detail.reason).toBe("parent_deleted: part");
    // the order, line 1 and line 3: the refusal of line 2 did not stop line 3
    expect(detail.applied.map((x) => x.entity)).toEqual([
      "purchase_order",
      "purchase_order_line",
      "purchase_order_line",
    ]);
    const kept = statesOf(w, "purchase_order_line").filter(
      (s) => s.cls === "editable" && s.fields.purchase_order_id === detail.applied[0]?.id,
    );
    expect(kept.map((s) => s.cls === "editable" && s.fields.part_id).sort()).toEqual(
      [w.ids.part, w.ids.partOrg].sort(),
    );
    // all four ops are in the log (the refused one too), in one run of consecutive sequence numbers
    const entries = w.s.runtime.authority.log.slice(before);
    const mine = entries.filter((e) => e.op.node_id === t.id);
    expect(mine.map((e) => e.op.result.status)).toEqual([
      "accepted",
      "accepted",
      "rejected",
      "accepted",
    ]);
    const seqs = mine.map((e) => e.op.server_seq);
    expect(seqs).toEqual(seqs.map((_, i) => (seqs[0] ?? 0) + i));
  });
});

describe("writes: the work order's status route (contracts §115.8)", () => {
  /** A fresh work order (made through the API, open) and a manager's write token. */
  async function fresh(w: World): Promise<{ id: string; secret: string; node: string }> {
    const t = await tokenFor(w.s, w.mia, "write");
    const a = await post(w, t.secret, "work-orders", { site_id: w.site, title: "Status test" });
    expect(a.status).toBe(201);
    return { id: record(a).id as string, secret: t.secret, node: t.id };
  }
  const move = (w: World, secret: string, id: string, body: Json, headers?: Json) =>
    post(w, secret, `work-orders/${id}/status`, body, headers);
  const transitions = (w: World, id: string) =>
    statesOf(w, "wo_status_transition")
      .filter((s) => s.fields.work_order_id === id)
      .map((s) => [s.fields.from_status, s.fields.to_status]);

  it("only the edges of the machine, each refusal before anything is signed; every move is the update and its transition", async () => {
    const w = await world();
    const { id, secret, node } = await fresh(w);
    const before = logLength(w);
    // from open only in_progress is allowed
    for (const body of [
      { to: "done" },
      { to: "closed" },
      { to: "open" },
      { to: "on_hold", hold_reason: "waiting_parts" },
    ]) {
      const a = await move(w, secret, id, body);
      expect(a.status, JSON.stringify(body)).toBe(409);
      expect(a.body).toMatchObject({
        error: "transition_not_allowed",
        message: API_ERRORS.transition_not_allowed,
        detail: { from: "open", to: body.to },
      });
    }
    expect(logLength(w)).toBe(before);
    // the move: the work order's update and the transition row, the token's node, the person
    const started = await move(w, secret, id, { to: "in_progress" });
    expect(started.status).toBe(200);
    expect(record(started)).toMatchObject({ id, status: "in_progress" });
    expect(started.headers.get("location")).toBeNull();
    const ops = w.s.runtime.authority.log.slice(before).map((e) => e.op);
    expect(ops.map((o) => [o.entity, o.kind])).toEqual([
      ["work_order", "update"],
      ["wo_status_transition", "append"],
    ]);
    for (const op of ops) expect(op).toMatchObject({ actor_id: w.mia, node_id: node });
    expect(ops[1]?.payload).toMatchObject({
      work_order_id: id,
      from_status: "open",
      to_status: "in_progress",
      by: w.mia,
    });
    expect(transitions(w, id)).toEqual([["open", "in_progress"]]);
    // in_progress → open (back), → in_progress again
    expect((await move(w, secret, id, { to: "open" })).status).toBe(200);
    expect((await move(w, secret, id, { to: "in_progress" })).status).toBe(200);
    expect(transitions(w, id)).toEqual([
      ["open", "in_progress"],
      ["in_progress", "open"],
      ["open", "in_progress"],
    ]);
    // a status the machine does not know, or none, or a key besides the list
    expect((await move(w, secret, id, { to: "archived" })).status).toBe(400);
    expect((await move(w, secret, id, {})).status).toBe(400);
    const extra = await move(w, secret, id, { to: "done", priority: "high" });
    expect(extra.status).toBe(400);
    expect(extra.body.detail).toMatchObject({ field: "priority" });
  });

  it("a hold needs its reason (not waiting_approval), a custom reason only with other; leaving the hold clears both", async () => {
    const w = await world();
    const { id, secret } = await fresh(w);
    const label = rec(
      "hold_reason_def",
      { label: "Waiting for the crane", site_id: null },
      w.s.clock.now(),
    );
    await seed(w.s, [label]);
    expect((await move(w, secret, id, { to: "in_progress" })).status).toBe(200);
    const before = logLength(w);
    const issues = (a: ApiAnswer) =>
      (a.body.detail as { issues: Array<{ path: string }> }).issues.map((i) => i.path);
    const none = await move(w, secret, id, { to: "on_hold" });
    expect(none.status).toBe(400);
    expect(issues(none)).toEqual(["hold_reason"]);
    // approvals are not in v1
    expect(
      (await move(w, secret, id, { to: "on_hold", hold_reason: "waiting_approval" })).status,
    ).toBe(400);
    expect((await move(w, secret, id, { to: "on_hold", hold_reason: "nonsense" })).status).toBe(
      400,
    );
    const wrong = await move(w, secret, id, {
      to: "on_hold",
      hold_reason: "waiting_parts",
      hold_reason_def_id: label.entity_id,
    });
    expect(wrong.status).toBe(400);
    expect(issues(wrong)).toEqual(["hold_reason_def_id"]);
    // a hold reason has no place on a move that is no hold
    const stray = await move(w, secret, id, { to: "done", hold_reason: "other" });
    expect(stray.status).toBe(400);
    expect(logLength(w)).toBe(before);

    const held = await move(w, secret, id, { to: "on_hold", hold_reason: "waiting_parts" });
    expect(held.status).toBe(200);
    expect(record(held)).toMatchObject({ status: "on_hold", hold_reason: "waiting_parts" });
    expect(transitions(w, id).at(-1)).toEqual(["in_progress", "on_hold"]);
    expect(
      statesOf(w, "wo_status_transition").find((s) => s.fields.to_status === "on_hold")?.fields
        .reason,
    ).toBe("waiting_parts");
    // on hold the machine goes on to in_progress or back to open only
    expect((await move(w, secret, id, { to: "done" })).status).toBe(409);
    const resumed = await move(w, secret, id, { to: "in_progress" });
    expect(resumed.status).toBe(200);
    expect(record(resumed).hold_reason ?? null).toBeNull();

    const custom = await move(w, secret, id, {
      to: "on_hold",
      hold_reason: "other",
      hold_reason_def_id: label.entity_id,
    });
    expect(custom.status, JSON.stringify(custom.body)).toBe(200);
    expect(record(custom)).toMatchObject({
      hold_reason: "other",
      hold_reason_def_id: label.entity_id,
    });
    const again = await move(w, secret, id, { to: "in_progress" });
    expect(again.status).toBe(200);
    expect(record(again).hold_reason ?? null).toBeNull();
    expect(record(again).hold_reason_def_id ?? null).toBeNull();
  });

  it("Done takes the Done fields and stamps who closed it and when; they belong to Done only; reopening clears the stamp", async () => {
    const w = await world();
    const { id, secret } = await fresh(w);
    const code = rec(
      "failure_code",
      { kind: "cause", name: "Worn bearing", code: "C1" },
      w.s.clock.now(),
    );
    await seed(w.s, [code]);
    expect((await move(w, secret, id, { to: "in_progress" })).status).toBe(200);
    // the Done fields on any other move are 400
    for (const to of ["open", "on_hold"]) {
      const a = await move(w, secret, id, {
        to,
        cause: "x",
        ...(to === "on_hold" ? { hold_reason: "other" } : {}),
      });
      expect(a.status, to).toBe(400);
      expect((a.body.detail as { issues: Array<{ path: string }> }).issues[0]?.path).toBe("cause");
    }
    const before = logLength(w);
    const now = w.s.clock.now();
    const done = await move(w, secret, id, {
      to: "done",
      cause: "Bearing worn out",
      action: "Replaced",
      cause_code_id: code.entity_id,
      rca: { whys: ["No grease", "Plan missed"], root_cause: "Lubrication plan" },
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(record(done)).toMatchObject({
      status: "done",
      cause: "Bearing worn out",
      action: "Replaced",
      cause_code_id: code.entity_id,
      rca: { whys: ["No grease", "Plan missed"], root_cause: "Lubrication plan" },
      closed_at: now,
      closed_by: w.mia,
    });
    expect(logLength(w)).toBe(before + 2);
    expect(transitions(w, id).at(-1)).toEqual(["in_progress", "done"]);
    // a Done field of the wrong kind is the schema's 400
    const bad = await move(w, secret, id, { to: "closed", cause: "late" });
    expect(bad.status).toBe(400);
    expect((await move(w, secret, id, { to: "closed" })).status).toBe(200);
    const reopened = await move(w, secret, id, { to: "open" });
    expect(reopened.status).toBe(200);
    expect(record(reopened).closed_at ?? null).toBeNull();
    expect(record(reopened).closed_by ?? null).toBeNull();
  });

  it("a required close field the engine wants is its refusal after signing: 409 rejected, nothing applied, the status unchanged", async () => {
    const w = await world();
    const { id, secret } = await fresh(w);
    const org = [...statesOf(w, "org")][0];
    if (org?.cls !== "editable") throw new Error("no org");
    await seed(w.s, [
      rec(
        "org",
        { settings: { ...(org.fields.settings as Json | null), required_close_fields: ["cause"] } },
        w.s.clock.now(),
        "update",
        org.entity_id,
      ),
    ]);
    expect((await move(w, secret, id, { to: "in_progress" })).status).toBe(200);
    const refused = await move(w, secret, id, { to: "done", action: "Replaced" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "rejected", message: API_ERRORS.rejected });
    const detail = refused.body.detail as { reason: string; applied: unknown[] };
    expect(detail.reason).toMatch(/^close_fields_missing/);
    expect(detail.applied).toEqual([]);
    expect((await api(w.s, secret, `work-orders/${id}`)).body.data).toMatchObject({
      status: "in_progress",
    });
    // with the field it goes through
    expect((await move(w, secret, id, { to: "done", cause: "Worn" })).status).toBe(200);
  });

  it("an unknown, unreadable, not-a-ULID or deleted work order is 404, 404, 404 and 409 record_deleted", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    for (const id of [ulid(5), "nope", w.ids.woB as string]) {
      const a = await move(w, t.secret, id, { to: "in_progress" });
      expect(a.status, id).toBe(404);
      expect(a.body).toMatchObject({ error: "not_found", message: API_ERRORS.not_found });
    }
    const gone = await move(w, t.secret, w.ids.woGone as string, { to: "in_progress" });
    expect(gone.status).toBe(409);
    expect(gone.body).toMatchObject({
      error: "record_deleted",
      message: API_ERRORS.record_deleted,
    });
    const patched = await patch(w, t.secret, `work-orders/${w.ids.woGone}`, { priority: "high" });
    expect(patched.status).toBe(409);
    expect(patched.body.error).toBe("record_deleted");
    expect(logLength(w)).toBe(before);
  });

  it("one request, one push: a concurrent patch of the same work order never splits the status change from its transition (20 tries)", async () => {
    // Review of §115, finding 2: with the two writes pushed one after the other, a write of the
    // same token on the same work order between them made the transition `transition_not_applied`
    // (the §60.2 pairing is «the node's last op on the work order»): the status moved, no
    // transition row, a 409 for the caller. The authority runs one push at a time, so the two
    // writes in ONE push are adjacent whatever else is going on.
    const w = await world();
    const tech = await tokenFor(w.s, w.tom, "write");
    for (let k = 0; k < 20; k++) {
      const made = await post(w, tech.secret, "work-orders", {
        site_id: w.site,
        title: `race ${k}`,
        assignee_id: w.tom,
      });
      expect(made.status).toBe(201);
      const id = record(made).id as string;
      const [st, pa] = await Promise.all([
        move(w, tech.secret, id, { to: "in_progress" }),
        patch(w, tech.secret, `work-orders/${id}`, { priority: k % 2 === 0 ? "high" : "low" }),
      ]);
      expect([k, st.status, JSON.stringify(st.body.detail ?? "")]).toEqual([k, 200, '""']);
      expect([k, pa.status]).toEqual([k, 200]);
      const wo = w.s.runtime.authority.store.get("work_order", id);
      expect(wo?.cls === "editable" ? wo.fields.status : null).toBe("in_progress");
      expect(transitions(w, id)).toEqual([["open", "in_progress"]]);
      w.s.clock.advance(1000);
    }
  }, 60_000);

  it("the two writes of a move are adjacent in the log, and applied lists every accepted write of the request", async () => {
    const w = await world();
    const { id, secret } = await fresh(w);
    const before = logLength(w);
    expect((await move(w, secret, id, { to: "in_progress" })).status).toBe(200);
    const entries = w.s.runtime.authority.log.slice(before);
    expect(entries.map((e) => [e.op.entity, e.op.result.status])).toEqual([
      ["work_order", "accepted"],
      ["wo_status_transition", "accepted"],
    ]);
    expect(entries[1]?.op.server_seq).toBe((entries[0]?.op.server_seq ?? 0) + 1);
  });
});

describe("writes: the matrix is the person's own (contracts §115.8, §115.12)", () => {
  it("a write the matrix refuses for the token's person is 403 forbidden with its reason: nothing signed, nothing logged", async () => {
    const w = await world();
    const operator = await tokenFor(w.s, w.olga, "write");
    const viewer = await tokenFor(w.s, w.vic, "write");
    const manager = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const states = statesOf(w, "work_order").length;
    const attempts: Array<[string, string, string, Json]> = [
      [operator.secret, "POST", "work-orders", { site_id: w.site, title: "No" }],
      [operator.secret, "PATCH", `work-orders/${w.ids.wo2}`, { priority: "low" }],
      [viewer.secret, "POST", `work-orders/${w.ids.wo2}/status`, { to: "in_progress" }],
      [viewer.secret, "POST", "requests", { site_id: w.site, title: "No" }],
      [viewer.secret, "PATCH", `assets/${w.ids.asset}`, { name: "No" }],
      // a manager of one site writes nothing at the other
      [manager.secret, "POST", "work-orders", { site_id: w.siteB, title: "Elsewhere" }],
      [manager.secret, "POST", "assets", { site_id: w.siteB, name: "Elsewhere" }],
    ];
    for (const [secret, method, path, body] of attempts) {
      const a = await api(w.s, secret, path, { method, body });
      // a record the person cannot see is a 404 (`PATCH` of an unreadable one), else 403
      expect([403, 404], `${method} ${path}: ${JSON.stringify(a.body)}`).toContain(a.status);
      if (a.status === 403) {
        expect(a.body).toMatchObject({ error: "forbidden", message: API_ERRORS.forbidden });
        expect(typeof (a.body.detail as Json).reason).toBe("string");
        expect((a.body.detail as Json).reason).not.toBe("");
      }
    }
    expect(logLength(w)).toBe(before);
    expect(statesOf(w, "work_order")).toHaveLength(states);
    // every attempt above was a 403 (the operator and the viewer can read what they patch)
    const operatorPatch = await api(w.s, operator.secret, `work-orders/${w.ids.wo2}`, {
      method: "PATCH",
      body: { priority: "low" },
    });
    expect(operatorPatch.status).toBe(403);
    const elsewhere = await api(w.s, manager.secret, "work-orders", {
      method: "POST",
      body: { site_id: w.siteB, title: "Elsewhere" },
    });
    expect(elsewhere.status).toBe(403);
  });

  it("an operator reports a request of their own and may not file it for another; the person's matrix decides, not the token", async () => {
    const w = await world();
    const operator = await tokenFor(w.s, w.olga, "write");
    const own = await post(w, operator.secret, "requests", {
      site_id: w.site,
      title: "Guard missing",
    });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(record(own).reporter_id).toBe(w.olga);
    expect(lastOp(w)).toMatchObject({ actor_id: w.olga, node_id: operator.id });
    // the operator reads it back (their own), and not the others'
    const list = await api(w.s, operator.secret, "requests");
    expect(idsOf(asRecords(list))).toContain(record(own).id);
    expect(idsOf(asRecords(list))).not.toContain(w.ids.req2);
    const before = logLength(w);
    const other = await post(w, operator.secret, "requests", {
      site_id: w.site,
      title: "In Tom's name",
      reporter_id: w.tom,
    });
    expect(other.status).toBe(403);
    expect(logLength(w)).toBe(before);
  });

  it("a read token never reaches the body of any write route: not even its media type is looked at", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "read");
    const before = logLength(w);
    for (const r of API_RESOURCES) {
      const routes: Array<[string, string]> = [];
      if (r.verbs.includes("create")) routes.push(["POST", `/api/v1/${r.path}`]);
      if (r.verbs.includes("patch")) routes.push(["PATCH", `/api/v1/${r.path}/${ulid(3)}`]);
      if (r.verbs.includes("status")) routes.push(["POST", `/api/v1/${r.path}/${ulid(3)}/status`]);
      for (const [method, path] of routes) {
        // a body that is not JSON, of a type that is not JSON: past the gate this would be 415
        const res = await w.s.app.request(path, {
          method,
          headers: { Authorization: `Bearer ${t.secret}`, "Content-Type": "text/plain" },
          body: "this is not json",
        });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(((await res.json()) as { error: string }).error).toBe("read_only_token");
      }
    }
    expect(logLength(w)).toBe(before);
  });
});

describe("Idempotency-Key (contracts §115.9)", () => {
  const KEY = "order-1001";
  const rows = (w: World) =>
    w.s.runtime.db.all<{
      node_id: string;
      key: string;
      request_hash: string;
      created_at: number;
      status_code: number | null;
      entity: string | null;
      entity_id: string | null;
      body: string | null;
      plan: string | null;
    }>("SELECT * FROM api_idempotency ORDER BY created_at, key");
  const sha = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();
  const woBody = (w: World, title = "Once") => ({ site_id: w.site, title });
  const titled = (w: World, title: string) =>
    statesOf(w, "work_order").filter((s) => s.cls === "editable" && s.fields.title === title);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * A process that dies mid-request: lets the first `limit` ops of the pushes that follow into the
   * authority and throws once that many are through — also after a push that completed them (the
   * crash between the push and the row update) and, with `limit` 0, before anything is pushed.
   * Written against `Authority.push` so it holds however a request splits its writes. Returns the
   * undo.
   */
  function crashAfter(w: World, limit: number): () => void {
    const authority = w.s.runtime.authority;
    const real = authority.push.bind(authority);
    let through = 0;
    authority.push = async (ops, ctx, epoch) => {
      const head = ops.slice(0, Math.max(0, limit - through));
      through += head.length;
      const res = head.length > 0 ? await real(head, ctx, epoch) : undefined;
      if (through >= limit) throw new Error("simulated crash");
      return res as Awaited<ReturnType<typeof real>>;
    };
    return () => {
      authority.push = real;
    };
  }

  it("the same key twice is one record: the second answer is the first, replayed", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const first = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const before = logLength(w);
    const second = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(second.headers.get("location")).toBe(first.headers.get("location"));
    expect(second.body).toEqual(first.body);
    expect(logLength(w)).toBe(before);
    expect(titled(w, "Once")).toHaveLength(1);
    // the key is recorded with the outcome
    const [row] = rows(w);
    expect(row).toMatchObject({
      node_id: t.id,
      key: KEY,
      status_code: 201,
      entity: "work_order",
      entity_id: record(first).id,
      body: null,
    });
    expect(row?.request_hash).toBe(
      sha(`POST /api/v1/work-orders\n${canonicalJson(woBody(w))}`).toString("hex"),
    );
    // the same body in another key order is the same request
    const reordered = await post(
      w,
      t.secret,
      "work-orders",
      { title: "Once", site_id: w.site },
      {
        "Idempotency-Key": KEY,
      },
    );
    expect(reordered.headers.get("idempotent-replayed")).toBe("true");
    // without the header a retried POST makes a second record
    await post(w, t.secret, "work-orders", woBody(w));
    await post(w, t.secret, "work-orders", woBody(w));
    expect(titled(w, "Once")).toHaveLength(3);
    // a GET ignores the header, even a bad one
    const get = await api(w.s, t.secret, "me", { headers: { "Idempotency-Key": "a b" } });
    expect(get.status).toBe(200);
  });

  it("the ids are derived from the node, the key and the row's creation time: op id and record id", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const at = w.s.clock.now();
    const a = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(a.status).toBe(201);
    expect(record(a).id).toBe(derivedUlidOf(at, sha(`api|${t.id}|${KEY}|id|0`)));
    expect(lastOp(w).op_id).toBe(derivedUlidOf(at, sha(`api|${t.id}|${KEY}|op|0`)));
    // a draft with two lines: the i-th write gets the i-th ids
    const po = await post(
      w,
      t.secret,
      "purchase-orders",
      {
        site_id: w.site,
        vendor_id: w.ids.vendor,
        lines: [
          { part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 },
          { part_id: w.ids.partOrg, storeroom_id: w.ids.room, qty: 2 },
        ],
      },
      { "Idempotency-Key": "po-7" },
    );
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const [created] = rows(w).filter((r) => r.key === "po-7");
    const T = created?.created_at ?? 0;
    expect(record(po).id).toBe(derivedUlidOf(T, sha(`api|${t.id}|po-7|id|0`)));
    const lineIds = (record(po).lines as Json[]).map((l) => l.id).sort();
    expect(lineIds).toEqual(
      [1, 2].map((i) => derivedUlidOf(T, sha(`api|${t.id}|po-7|id|${i}`))).sort(),
    );
    const ops = w.s.runtime.authority.log.slice(-3).map((e) => e.op.op_id);
    expect(ops).toEqual([0, 1, 2].map((i) => derivedUlidOf(T, sha(`api|${t.id}|po-7|op|${i}`))));
    // the status route: the update is write 0 (an op id only), the transition row write 1
    const status = await post(
      w,
      t.secret,
      `work-orders/${record(a).id}/status`,
      { to: "in_progress" },
      {
        "Idempotency-Key": "st-1",
      },
    );
    expect(status.status).toBe(200);
    const [st] = rows(w).filter((r) => r.key === "st-1");
    const transition = statesOf(w, "wo_status_transition").find(
      (x) => x.fields.work_order_id === record(a).id,
    );
    expect(transition?.entity_id).toBe(
      derivedUlidOf(st?.created_at ?? 0, sha(`api|${t.id}|st-1|id|1`)),
    );
  });

  it("another body, or the same body on another route, under a taken key is 422; another token's key is its own", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const other = await tokenFor(w.s, w.tom, "write");
    expect(
      (await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY })).status,
    ).toBe(201);
    const before = logLength(w);
    for (const [path, body] of [
      ["work-orders", woBody(w, "Twice")],
      ["requests", woBody(w)],
    ] as const) {
      const a = await post(w, t.secret, path, body, { "Idempotency-Key": KEY });
      expect(a.status).toBe(422);
      expect(a.body).toMatchObject({
        error: "idempotency_key_reused",
        message: API_ERRORS.idempotency_key_reused,
      });
      expect(a.headers.get("idempotent-replayed")).toBeNull();
    }
    expect(logLength(w)).toBe(before);
    const theirs = await post(w, other.secret, "work-orders", woBody(w), {
      "Idempotency-Key": KEY,
    });
    expect(theirs.status).toBe(201);
    expect(theirs.headers.get("idempotent-replayed")).toBeNull();
    expect(titled(w, "Once")).toHaveLength(2);
  });

  it("a key of 1 to 200 visible ASCII characters is taken; anything else is 400 invalid before the body is judged", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    for (const bad of ["", " ", "a b", "x".repeat(201), "tab\there"]) {
      const a = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": bad });
      expect(a.status, JSON.stringify(bad)).toBe(400);
      expect(a.body).toMatchObject({ error: "invalid", detail: { header: "Idempotency-Key" } });
    }
    expect(logLength(w)).toBe(before);
    for (const good of ["a", "x".repeat(200), "ORD/2026-10_04:7~x!#$%&'()*+.;<=>?@[]^`{|}"]) {
      const a = await post(w, t.secret, "work-orders", woBody(w, good.slice(0, 20)), {
        "Idempotency-Key": good,
      });
      expect(a.status, good).toBe(201);
    }
  });

  it("a replay shows the record as it is now, and is 404 when the record can no longer be read", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const first = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    const id = record(first).id;
    expect((await patch(w, t.secret, `work-orders/${id}`, { priority: "critical" })).status).toBe(
      200,
    );
    const replay = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(replay.status).toBe(201);
    expect(record(replay)).toMatchObject({ id, priority: "critical" });
    expect(record(first).priority).toBe("medium");
    const unreadable = vi.spyOn(w.s.runtime, "canReadState").mockReturnValue(false);
    try {
      const gone = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
      expect(gone.status).toBe(404);
      expect(gone.body.error).toBe("not_found");
      expect(gone.headers.get("idempotent-replayed")).toBe("true");
    } finally {
      unreadable.mockRestore();
    }
  });

  it("a patch and a status move replay too: one op each, the second answer a replay", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const id = w.ids.wo3;
    const before = logLength(w);
    const p1 = await patch(
      w,
      t.secret,
      `work-orders/${id}`,
      { priority: "low" },
      { "Idempotency-Key": "p-1" },
    );
    const p2 = await patch(
      w,
      t.secret,
      `work-orders/${id}`,
      { priority: "low" },
      { "Idempotency-Key": "p-1" },
    );
    expect([p1.status, p2.status]).toEqual([200, 200]);
    expect(p2.headers.get("idempotent-replayed")).toBe("true");
    expect(logLength(w)).toBe(before + 1);
    const s1 = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "s-1" },
    );
    const s2 = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "s-1" },
    );
    expect([s1.status, s2.status]).toEqual([200, 200]);
    expect(s2.headers.get("idempotent-replayed")).toBe("true");
    expect(record(s2)).toMatchObject({ status: "in_progress" });
    expect(logLength(w)).toBe(before + 3);
    // the same key on the same record with another body is another request
    const s3 = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "open" },
      { "Idempotency-Key": "s-1" },
    );
    expect(s3.status).toBe(422);
    // and the same body on another record too
    const s4 = await post(
      w,
      t.secret,
      `work-orders/${w.ids.wo2}/status`,
      { to: "in_progress" },
      {
        "Idempotency-Key": "s-1",
      },
    );
    expect(s4.status).toBe(422);
  });

  it("two concurrent requests with one key are one 201 and one 409 idempotency_in_progress; later the key replays", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const [a, b] = await Promise.all([
      post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY }),
      post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body).toMatchObject({
      error: "idempotency_in_progress",
      message: API_ERRORS.idempotency_in_progress,
    });
    expect(titled(w, "Once")).toHaveLength(1);
    const later = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(later.status).toBe(201);
    expect(later.headers.get("idempotent-replayed")).toBe("true");
    expect(titled(w, "Once")).toHaveLength(1);
  });

  it("a row left in progress (the crash between the push and the row update): the re-run makes no second record", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const body = woBody(w, "Survived");
    const crash = crashAfter(w, 1);
    const died = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    crash();
    expect(died.status).toBe(500);
    // the row stands without an outcome and holds the plan; the record was made
    const [row] = rows(w);
    expect(row).toMatchObject({ status_code: null, entity_id: null });
    expect(row?.plan).not.toBeNull();
    const T = row?.created_at ?? 0;
    const woId = derivedUlidOf(T, sha(`api|${t.id}|${KEY}|id|0`));
    expect(titled(w, "Survived")).toHaveLength(1);
    const after = logLength(w);
    w.s.clock.advance(30_000);
    // the retry: not a replay (the row has no outcome), the authority's receipt is the outcome
    const rerun = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    expect(rerun.status, JSON.stringify(rerun.body)).toBe(201);
    expect(record(rerun)).toMatchObject({ id: woId, title: "Survived" });
    expect(record(rerun).number).toMatch(/^WO-\d+$/);
    expect(rerun.headers.get("idempotent-replayed")).toBeNull();
    expect(titled(w, "Survived")).toHaveLength(1);
    expect(logLength(w)).toBe(after);
    // the outcome is fixed and the plan is no longer kept
    expect(rows(w)[0]).toMatchObject({
      status_code: 201,
      entity_id: woId,
      created_at: T,
      plan: null,
    });
    // and now it is a plain replay
    const replay = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
  });

  it("a draft that stopped half way is finished by the re-run, its first records taken from their receipts", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const body = {
      site_id: w.site,
      vendor_id: w.ids.vendor,
      lines: [
        { part_id: w.ids.part, storeroom_id: w.ids.room, qty: 1 },
        { part_id: w.ids.partOrg, storeroom_id: w.ids.room, qty: 2 },
      ],
    };
    const ordersBefore = statesOf(w, "purchase_order").length;
    // the process died after the order and its first line
    const crash = crashAfter(w, 2);
    const died = await post(w, t.secret, "purchase-orders", body, {
      "Idempotency-Key": "po-half",
    });
    crash();
    expect(died.status).toBe(500);
    const T = rows(w)[0]?.created_at ?? 0;
    const poId = derivedUlidOf(T, sha(`api|${t.id}|po-half|id|0`));
    expect(statesOf(w, "purchase_order")).toHaveLength(ordersBefore + 1);
    const after = logLength(w);
    w.s.clock.advance(5000);
    const rerun = await post(w, t.secret, "purchase-orders", body, {
      "Idempotency-Key": "po-half",
    });
    expect(rerun.status, JSON.stringify(rerun.body)).toBe(201);
    expect(record(rerun).id).toBe(poId);
    expect(record(rerun).lines as Json[]).toHaveLength(2);
    expect(statesOf(w, "purchase_order")).toHaveLength(ordersBefore + 1);
    expect(logLength(w)).toBe(after + 1);
  });

  it("a status move or a patch that died after its push is not refused for its own result when it runs again", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const id = w.ids.wo3;
    // the update and its transition are pushed (2 ops), then the process dies
    const crashMove = crashAfter(w, 2);
    const moved = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "s-9" },
    );
    crashMove();
    expect(moved.status).toBe(500);
    const crashEdit = crashAfter(w, 1);
    const edited = await patch(
      w,
      t.secret,
      `work-orders/${id}`,
      { title: "Renamed" },
      { "Idempotency-Key": "p-9" },
    );
    crashEdit();
    expect(edited.status).toBe(500);
    const after = logLength(w);
    expect(rows(w).map((r) => r.status_code)).toEqual([null, null]);
    w.s.clock.advance(1000);
    // in_progress → in_progress would be 409 transition_not_allowed if it were planned again: the
    // plan stored with the key is pushed as it was, and the receipts say it ran
    const again = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "s-9" },
    );
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(record(again)).toMatchObject({ id, status: "in_progress" });
    expect(again.headers.get("idempotent-replayed")).toBeNull();
    // the patch ran; "nothing left to write" is not its answer, its own plan is
    const edited2 = await patch(
      w,
      t.secret,
      `work-orders/${id}`,
      { title: "Renamed" },
      { "Idempotency-Key": "p-9" },
    );
    expect(edited2.status).toBe(200);
    expect(record(edited2).title).toBe("Renamed");
    expect(logLength(w)).toBe(after);
    expect(rows(w).map((r) => r.status_code)).toEqual([200, 200]);
  });

  it("a status request that died between its two writes, run again with the same key, records the transition it planned (review of §115, finding 5)", async () => {
    // Before: the re-run planned again from the status the first run had already reached and
    // wrote the transition row `in_progress -> in_progress`.
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const made = await post(w, t.secret, "work-orders", { site_id: w.site, title: "Rerun" });
    const id = record(made).id as string;
    const crash = crashAfter(w, 1);
    const died = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "move-1" },
    );
    crash();
    expect(died.status).toBe(500);
    const woNow = w.s.runtime.authority.store.get("work_order", id);
    expect(woNow?.cls === "editable" && woNow.fields.status).toBe("in_progress");
    const rowsOf = () =>
      statesOf(w, "wo_status_transition")
        .filter((r) => r.fields.work_order_id === id)
        .map((r) => `${r.fields.from_status} -> ${r.fields.to_status}`);
    expect(rowsOf()).toEqual([]);
    w.s.clock.advance(5000);
    const again = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "move-1" },
    );
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(record(again).status).toBe("in_progress");
    expect(rowsOf()).toEqual(["open -> in_progress"]);
  });

  it("a re-run pushes exactly the stored plan, whatever the world did meanwhile: the outcome is the plan's, not a new guess", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const other = await tokenFor(w.s, w.mia, "write");
    const made = await post(w, t.secret, "work-orders", { site_id: w.site, title: "Raced" });
    const id = record(made).id as string;
    // the first run dies before anything is pushed: a plan `open -> in_progress` is stored
    const crash = crashAfter(w, 0);
    const died = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "late-1" },
    );
    crash();
    expect(died.status).toBe(500);
    // somebody else moves the work order first
    expect(
      (await post(w, other.secret, `work-orders/${id}/status`, { to: "in_progress" })).status,
    ).toBe(200);
    w.s.clock.advance(1000);
    const transitionRows = () =>
      statesOf(w, "wo_status_transition").filter((r) => r.fields.work_order_id === id);
    expect(transitionRows()).toHaveLength(1);
    // the stored plan is pushed as it was: the engine refuses it, the refusal is the key's outcome
    const again = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "late-1" },
    );
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error).toBe("rejected");
    expect(transitionRows()).toHaveLength(1);
    const replay = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "in_progress" },
      { "Idempotency-Key": "late-1" },
    );
    expect(replay.status).toBe(409);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
  });

  it("a row with neither an outcome nor a plan cannot be run safely: 409 idempotency_in_progress, nothing is written", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const body = woBody(w, "Planless");
    w.s.runtime.db.run(
      "INSERT INTO api_idempotency (node_id, key, request_hash, created_at) VALUES ($n, $k, $h, $t)",
      {
        n: t.id,
        k: KEY,
        h: sha(`POST /api/v1/work-orders\n${canonicalJson(body)}`).toString("hex"),
        t: w.s.clock.now(),
      },
    );
    const before = logLength(w);
    const a = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    expect(a.status).toBe(409);
    expect(a.body.error).toBe("idempotency_in_progress");
    expect(logLength(w)).toBe(before);
    expect(rows(w)[0]?.status_code).toBeNull();
  });

  it("a keyed request keeps its plan while it runs and drops it with the outcome, refused or not", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    let during: string | null | undefined;
    const rt = w.s.runtime;
    const real = rt.tokenOps.bind(rt);
    rt.tokenOps = async (node, writes) => {
      during = rows(w)[0]?.plan;
      return real(node, writes);
    };
    const ok = await post(w, t.secret, "work-orders", woBody(w, "Planned"), {
      "Idempotency-Key": "k-plan",
    });
    rt.tokenOps = real;
    expect(ok.status).toBe(201);
    const stored = JSON.parse(during ?? "null") as {
      id: string;
      status: number;
      writes: unknown[];
    };
    expect(stored).toMatchObject({ id: record(ok).id, status: 201 });
    expect(stored.writes).toHaveLength(1);
    expect(rows(w)[0]?.plan).toBeNull();
    // a refusal by the authority fixes the outcome too
    const org = [...statesOf(w, "org")][0];
    if (org?.cls !== "editable") throw new Error("no org");
    await seed(w.s, [
      rec(
        "org",
        { settings: { ...(org.fields.settings as Json | null), required_close_fields: ["cause"] } },
        w.s.clock.now(),
        "update",
        org.entity_id,
      ),
    ]);
    const id = record(ok).id as string;
    await post(w, t.secret, `work-orders/${id}/status`, { to: "in_progress" });
    const refused = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "done" },
      { "Idempotency-Key": "k-refused" },
    );
    expect(refused.status).toBe(409);
    expect(rows(w).map((r) => [r.key, r.status_code, r.plan])).toEqual([
      ["k-plan", 201, null],
      ["k-refused", 409, null],
    ]);
  });

  it("the prune never takes the row of a request that is still running, and a lookup does not either (review of §115, finding 8)", async () => {
    // A re-run starts 1 s before its row turns 24 hours old; while it pushes, the clock passes the
    // edge, another write prunes and a second request with the same key looks the row up. The
    // row was taken away mid-flight: `finish` updated nothing and the next retry made a second record.
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const body = woBody(w, "Edge");
    const crash = crashAfter(w, 1);
    const died = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    crash();
    expect(died.status).toBe(500);
    const T = rows(w)[0]?.created_at ?? 0;
    expect(titled(w, "Edge")).toHaveLength(1);
    w.s.clock.advance(DAY - 1000);
    let sameKey: ApiAnswer | undefined;
    const undo = beforePush(w, async () => {
      // the clock passes the edge by more than the prune interval; another write prunes; the same
      // key is asked for again
      w.s.clock.advance(11 * 60_000);
      const other = await post(w, t.secret, "work-orders", woBody(w, "Other"));
      expect(other.status).toBe(201);
      sameKey = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    });
    const rerun = await post(w, t.secret, "work-orders", body, { "Idempotency-Key": KEY });
    undo();
    expect(rerun.status, JSON.stringify(rerun.body)).toBe(201);
    expect(sameKey?.status).toBe(409);
    expect(sameKey?.body.error).toBe("idempotency_in_progress");
    // the row survived and holds the outcome
    expect(rows(w).find((r) => r.key === KEY)).toMatchObject({
      status_code: 201,
      created_at: T,
      plan: null,
    });
    // one record: the probe with the same key made none, and neither did the re-run
    expect(titled(w, "Edge")).toHaveLength(1);
  });

  it("a refusal before anything is signed leaves the key unused", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const viewer = await tokenFor(w.s, w.vic, "write");
    const before = logLength(w);
    const attempts: Array<[ApiAnswer, number]> = [
      [
        await post(w, t.secret, "work-orders", { site_id: w.site }, { "Idempotency-Key": "k1" }),
        400,
      ],
      [
        await post(
          w,
          t.secret,
          "work-orders",
          { ...woBody(w), number: "WO-9" },
          { "Idempotency-Key": "k2" },
        ),
        400,
      ],
      [await post(w, viewer.secret, "work-orders", woBody(w), { "Idempotency-Key": "k3" }), 403],
      [
        await post(
          w,
          t.secret,
          `work-orders/${w.ids.wo3}/status`,
          { to: "done" },
          { "Idempotency-Key": "k4" },
        ),
        409,
      ],
      [
        await patch(
          w,
          t.secret,
          `work-orders/${ulid(8)}`,
          { priority: "low" },
          { "Idempotency-Key": "k5" },
        ),
        404,
      ],
      [
        await patch(
          w,
          t.secret,
          `work-orders/${w.ids.woGone}`,
          { priority: "low" },
          { "Idempotency-Key": "k6" },
        ),
        409,
      ],
      [
        await post(
          w,
          t.secret,
          "stock-movements",
          { part_id: w.ids.part, storeroom_id: ulid(9), delta: 1, reason: "receipt" },
          { "Idempotency-Key": "k7" },
        ),
        400,
      ],
    ];
    for (const [a, status] of attempts) expect(a.status, JSON.stringify(a.body)).toBe(status);
    expect(logLength(w)).toBe(before);
    expect(rows(w)).toEqual([]);
    // the keys are free: the same keys with a good request work, and are not "reused"
    expect(
      (await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": "k1" })).status,
    ).toBe(201);
    expect(
      (await post(w, t.secret, "work-orders", woBody(w, "Two"), { "Idempotency-Key": "k2" }))
        .status,
    ).toBe(201);
    expect(
      (
        await post(
          w,
          t.secret,
          `work-orders/${w.ids.wo3}/status`,
          { to: "in_progress" },
          { "Idempotency-Key": "k4" },
        )
      ).status,
    ).toBe(200);
    expect(rows(w)).toHaveLength(3);
  });

  it("a refusal after signing is the key's outcome: it replays as that refusal, and the log does not grow", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const org = [...statesOf(w, "org")][0];
    if (org?.cls !== "editable") throw new Error("no org");
    await seed(w.s, [
      rec(
        "org",
        { settings: { ...(org.fields.settings as Json | null), required_close_fields: ["cause"] } },
        w.s.clock.now(),
        "update",
        org.entity_id,
      ),
    ]);
    const id = w.ids.wo3;
    expect(
      (await post(w, t.secret, `work-orders/${id}/status`, { to: "in_progress" })).status,
    ).toBe(200);
    const first = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "done" },
      { "Idempotency-Key": "d-1" },
    );
    expect(first.status).toBe(409);
    expect(first.body.error).toBe("rejected");
    const after = logLength(w);
    // the refused update is in the log; the retry adds nothing and says the same
    const second = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "done" },
      { "Idempotency-Key": "d-1" },
    );
    expect(second.status).toBe(409);
    expect(second.body).toEqual(first.body);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(logLength(w)).toBe(after);
    expect(rows(w)[0]).toMatchObject({ status_code: 409, entity: null, entity_id: null });
    expect(JSON.parse(rows(w)[0]?.body ?? "{}")).toEqual(first.body);
    // a request that has the field is another request, under another key
    const fixed = await post(
      w,
      t.secret,
      `work-orders/${id}/status`,
      { to: "done", cause: "Worn" },
      { "Idempotency-Key": "d-2" },
    );
    expect(fixed.status).toBe(200);
  });

  it("a stored refusal is at most 4 KB: a long list of applied writes is replaced by a flag", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const parts = Array.from({ length: 99 }, (_, i) =>
      rec("part", { site_id: w.site, name: `Part ${i}` }, w.s.clock.now()),
    );
    await seed(w.s, parts);
    const last = rec("part", { site_id: w.site, name: "Last" }, w.s.clock.now());
    await seed(w.s, [last]);
    const lines = parts.map((p) => ({ part_id: p.entity_id, storeroom_id: w.ids.room, qty: 1 }));
    lines.push({ part_id: last.entity_id, storeroom_id: w.ids.room, qty: 1 });
    const body = { site_id: w.site, vendor_id: w.ids.vendor, lines };
    // the last part is deleted after the prechecks and before the push: the engine refuses line 100
    const undo = beforePush(w, () =>
      seed(w.s, [rec("part", {}, w.s.clock.now(), "delete", last.entity_id)]),
    );
    const first = await post(w, t.secret, "purchase-orders", body, { "Idempotency-Key": "big" });
    undo();
    expect(first.status, JSON.stringify(first.body).slice(0, 300)).toBe(409);
    expect((first.body.detail as { applied: unknown[] }).applied).toHaveLength(100);
    const [row] = rows(w);
    expect(Buffer.byteLength(row?.body ?? "", "utf8")).toBeLessThanOrEqual(4096);
    const replay = await post(w, t.secret, "purchase-orders", body, { "Idempotency-Key": "big" });
    expect(replay.status).toBe(409);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body).toMatchObject({
      error: "rejected",
      detail: { reason: (first.body.detail as Json).reason, applied_truncated: true },
    });
    expect((replay.body.detail as Json).applied).toBeUndefined();
  }, 60_000);

  it("rows older than 24 hours are deleted, at most every 10 minutes; a key used after that is a new request", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const first = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(first.status).toBe(201);
    w.s.clock.advance(DAY - 1000);
    const within = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(within.headers.get("idempotent-replayed")).toBe("true");
    w.s.clock.advance(2000);
    // the row is 24 hours and a second old: the same request is a new one
    const after = await post(w, t.secret, "work-orders", woBody(w), { "Idempotency-Key": KEY });
    expect(after.status).toBe(201);
    expect(after.headers.get("idempotent-replayed")).toBeNull();
    expect(record(after).id).not.toBe(record(first).id);
    expect(titled(w, "Once")).toHaveLength(2);
    expect(rows(w)).toHaveLength(1);
    expect(rows(w)[0]?.created_at).toBe(w.s.clock.now());
    // the prune: a write every so often only. An expired row put back stays until ten minutes
    // have passed since the last prune
    const stale = (key: string) =>
      w.s.runtime.db.run(
        "INSERT INTO api_idempotency (node_id, key, request_hash, created_at, status_code) VALUES ($n, $k, 'h', $t, 200)",
        { n: t.id, k: key, t: w.s.clock.now() - DAY - 5000 },
      );
    stale("old-1");
    w.s.clock.advance(60_000);
    await post(w, t.secret, "work-orders", woBody(w, "Some"));
    expect(rows(w).map((r) => r.key)).toContain("old-1");
    w.s.clock.advance(10 * 60_000);
    await post(w, t.secret, "work-orders", woBody(w, "More"));
    expect(rows(w).map((r) => r.key)).not.toContain("old-1");
    expect(rows(w).map((r) => r.key)).toContain(KEY);
    await sleep(0);
  });
});

describe("the body and the error table (contracts §115.8, §115.10)", () => {
  const raw = (
    w: World,
    secret: string,
    path: string,
    init: RequestInit & { headers?: Record<string, string> },
  ) =>
    w.s.app.request(path, {
      ...init,
      headers: { Authorization: `Bearer ${secret}`, ...(init.headers ?? {}) },
    });

  it("the body must be application/json (415), at most 256 KB read or declared (413), a JSON object (400)", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const before = logLength(w);
    const json = { "Content-Type": "application/json" };
    const cases: Array<
      [string, RequestInit & { headers?: Record<string, string> }, number, string]
    > = [
      ["no type", { method: "POST", body: "{}" }, 415, "unsupported_media_type"],
      [
        "text",
        { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" },
        415,
        "unsupported_media_type",
      ],
      [
        "form",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "a=1",
        },
        415,
        "unsupported_media_type",
      ],
      ["not JSON", { method: "POST", headers: json, body: "{nope" }, 400, "invalid"],
      ["empty", { method: "POST", headers: json, body: "" }, 400, "invalid"],
      ["an array", { method: "POST", headers: json, body: "[]" }, 400, "invalid"],
      ["null", { method: "POST", headers: json, body: "null" }, 400, "invalid"],
      ["a string", { method: "POST", headers: json, body: '"x"' }, 400, "invalid"],
      [
        "bad UTF-8",
        {
          method: "POST",
          headers: json,
          body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
        },
        400,
        "invalid",
      ],
      [
        "too large, read",
        { method: "POST", headers: json, body: JSON.stringify({ title: "x".repeat(257 * 1024) }) },
        413,
        "too_large",
      ],
    ];
    for (const [name, init, status, error] of cases) {
      for (const path of [
        "/api/v1/work-orders",
        `/api/v1/work-orders/${w.ids.wo3}`,
        `/api/v1/work-orders/${w.ids.wo3}/status`,
      ]) {
        const res = await raw(w, t.secret, path, {
          ...init,
          method: path === `/api/v1/work-orders/${w.ids.wo3}` ? "PATCH" : "POST",
        });
        const body = (await res.json()) as Json;
        expect(res.status, `${name} ${path}`).toBe(status);
        expect(body.error, `${name} ${path}`).toBe(error);
        expect(body.message).toBe(API_ERRORS[error as keyof typeof API_ERRORS]);
      }
    }
    // exactly 256 KB is read; the schema then refuses its content
    const limit = 256 * 1024;
    const padded = JSON.stringify({ site_id: w.site, title: "x" });
    const exact = `${padded.slice(0, -1)}${" ".repeat(limit - padded.length)}}`;
    expect(exact.length).toBe(limit);
    const ok = await raw(w, t.secret, "/api/v1/work-orders", {
      method: "POST",
      headers: json,
      body: exact,
    });
    expect(ok.status).toBe(201);
    expect(logLength(w)).toBe(before + 1);
    // a media type with a parameter is still JSON
    const charset = await raw(w, t.secret, "/api/v1/work-orders", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ site_id: w.site, title: "With charset" }),
    });
    expect(charset.status).toBe(201);
  });

  it("every code of the table has its status and its fixed sentence", async () => {
    const w = await world();
    const mk = (who: string, scope: "read" | "write" = "write") => tokenFor(w.s, who, scope);
    const t = await mk(w.mia);
    const reader = await mk(w.mia, "read");
    const viewer = await mk(w.vic);
    const covered = new Set<string>();
    const expectError = (code: keyof typeof API_ERRORS, status: number, a: ApiAnswer): void => {
      expect(a.status, `${code}: ${JSON.stringify(a.body)}`).toBe(status);
      expect(a.body.error).toBe(code);
      expect(a.body.message).toBe(API_ERRORS[code]);
      covered.add(code);
    };

    expectError("invalid", 400, await post(w, t.secret, "work-orders", [1]));
    expectError("invalid_query", 400, await api(w.s, t.secret, "work-orders?limit=0"));
    expectError("invalid_cursor", 400, await api(w.s, t.secret, "work-orders?cursor=garbage"));
    expectError("invalid_token", 401, await api(w.s, null, "me"));
    expectError("read_only_token", 403, await post(w, reader.secret, "work-orders", woBodyOf(w)));
    const forbidden = await post(w, viewer.secret, "requests", { site_id: w.site, title: "No" });
    expectError("forbidden", 403, forbidden);
    expect(typeof (forbidden.body.detail as Json).reason).toBe("string");
    expectError("not_found", 404, await api(w.s, t.secret, "nothing-here"));
    const rejected = await post(w, t.secret, "meter-readings", { meter_id: w.ids.meter, value: 1 });
    expectError("rejected", 409, rejected);
    expect(rejected.body.detail).toMatchObject({ reason: "meter_reading_decreasing", applied: [] });
    expectError(
      "record_deleted",
      409,
      await patch(w, t.secret, `work-orders/${w.ids.woGone}`, { priority: "low" }),
    );
    const transition = await post(w, t.secret, `work-orders/${w.ids.wo3}/status`, { to: "done" });
    expectError("transition_not_allowed", 409, transition);
    expect(transition.body.detail).toEqual({ from: "open", to: "done" });
    expectError(
      "sync_token_expired",
      409,
      await api(w.s, t.secret, `work-orders?changed_since=${ulid(5)}.0`),
    );
    const racing = await Promise.all([
      post(w, t.secret, "work-orders", woBodyOf(w, "Racing"), { "Idempotency-Key": "race" }),
      post(w, t.secret, "work-orders", woBodyOf(w, "Racing"), { "Idempotency-Key": "race" }),
    ]);
    expectError("idempotency_in_progress", 409, racing.find((a) => a.status === 409) as ApiAnswer);
    expectError(
      "too_large",
      413,
      await post(w, t.secret, "work-orders", { title: "x".repeat(257 * 1024) }),
    );
    const media = await raw(w, t.secret, "/api/v1/work-orders", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expectError("unsupported_media_type", 415, {
      status: media.status,
      body: (await media.json()) as Json,
      headers: media.headers,
    });
    expectError(
      "idempotency_key_reused",
      422,
      await post(w, t.secret, "work-orders", woBodyOf(w, "Other"), { "Idempotency-Key": "race" }),
    );
    // 121 writes in a minute (each refused as invalid, all counted)
    const busy = await mk(w.tom);
    let limited: ApiAnswer | undefined;
    for (let i = 0; i < API_TOKEN_WRITES + 1; i++)
      limited = await post(w, busy.secret, "work-orders", {});
    expectError("rate_limited", 429, limited as ApiAnswer);
    expect(Number((limited as ApiAnswer).headers.get("retry-after"))).toBeGreaterThan(0);
    // 21 tokens that do not verify from one address
    let attempts: ApiAnswer | undefined;
    for (let i = 0; i < 21; i++) attempts = await api(w.s, `lkup_${"Q".repeat(43)}`, "me");
    expectError("too_many_attempts", 429, attempts as ApiAnswer);
    expect(Number((attempts as ApiAnswer).headers.get("retry-after"))).toBeGreaterThan(0);
    w.s.runtime.restoring = true;
    try {
      expectError("restoring", 503, await post(w, t.secret, "work-orders", woBodyOf(w)));
    } finally {
      w.s.runtime.restoring = false;
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi
      .spyOn(w.s.runtime, "tokenOps")
      .mockRejectedValue(new Error("disk is on fire"));
    try {
      const a = await post(w, t.secret, "work-orders", woBodyOf(w, "Doomed"));
      expectError("internal_error", 500, a);
      expect(JSON.stringify(a.body)).not.toContain("disk");
    } finally {
      failing.mockRestore();
      spy.mockRestore();
    }
    expect([...covered].sort()).toEqual(Object.keys(API_ERRORS).sort());
  });

  it("the authority's own not_found is 404 not_found; any other reason is 409 rejected with what was applied before it", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const refuse = (reason: string) =>
      vi.spyOn(w.s.runtime, "tokenOps").mockImplementationOnce(async (_node, writes) => ({
        accepted: [],
        rejected: writes.map((x) => ({ op_id: x.op_id ?? "", reason })),
        epoch: w.s.runtime.authority.epoch,
        seq_high: w.s.runtime.authority.seq_high,
        receipts: [],
      }));
    const gone = refuse("not_found");
    const a = await patch(w, t.secret, `work-orders/${w.ids.wo3}`, { priority: "low" });
    expect(a.status).toBe(404);
    expect(a.body).toMatchObject({ error: "not_found", message: API_ERRORS.not_found });
    gone.mockRestore();
    const other = refuse("approval_required");
    const b = await patch(w, t.secret, `work-orders/${w.ids.wo3}`, { priority: "low" });
    expect(b.status).toBe(409);
    expect(b.body).toMatchObject({
      error: "rejected",
      detail: { reason: "approval_required", applied: [] },
    });
    other.mockRestore();
  });

  it("an error after the key's row was taken leaves it for a re-run: the retry makes the one record", async () => {
    const w = await world();
    const t = await tokenFor(w.s, w.mia, "write");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = w.s.runtime.tokenOps.bind(w.s.runtime);
    // the push goes through, then the answer cannot be made: the outcome is never fixed
    const failing = vi
      .spyOn(w.s.runtime, "tokenOps")
      .mockImplementationOnce(async (node, writes) => {
        await real(node, writes);
        throw new Error("lost the connection");
      });
    let first: ApiAnswer;
    try {
      first = await post(w, t.secret, "work-orders", woBodyOf(w, "Retried"), {
        "Idempotency-Key": "retry",
      });
    } finally {
      failing.mockRestore();
      spy.mockRestore();
    }
    expect(first.status).toBe(500);
    expect(titledIn(w, "Retried")).toHaveLength(1);
    w.s.clock.advance(1000);
    const second = await post(w, t.secret, "work-orders", woBodyOf(w, "Retried"), {
      "Idempotency-Key": "retry",
    });
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(titledIn(w, "Retried")).toHaveLength(1);
    expect(record(second).id).toBe(titledIn(w, "Retried")[0]?.entity_id);
  });
});
