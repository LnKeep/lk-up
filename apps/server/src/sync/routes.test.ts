import { existsSync } from "node:fs";
import { ClientNode, generateKeyPair, sha256Hex, ulid, verifyReceipt } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_CHUNK_BYTES } from "./blobs.ts";
import { serverPolicies } from "./policies.ts";
import {
  createTestServer,
  FINGERPRINT,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  nodeProofFor,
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

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function newNode(): Promise<ClientNode> {
  return new ClientNode({
    node_id: ulid(Date.now(), Math.random),
    keys: await generateKeyPair(),
    policies: serverPolicies().policies,
  });
}

function pairBody(code: string, node: ClientNode, kind = "phone"): unknown {
  return { code, node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind } };
}

describe("POST /api/pair", () => {
  it("pairs a node with a valid invite, case-insensitively, and returns the session", async () => {
    const s = await server();
    const node = await newNode();
    const res = await s.app.request("/api/pair", json(pairBody("aaaabbbb", node, "browser")));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      role: "admin",
      site_ids: [mainSiteId(s)],
      node_id: node.node_id,
      instance_id: s.instanceId,
      epoch: s.runtime.epoch,
      fingerprint: FINGERPRINT,
      offline_limit_s: 72 * 3600,
    });
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.person_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const row = s.runtime.db.get<{ kind: string; person_id: string }>(
      "SELECT kind, person_id FROM node WHERE id = $id",
      { id: node.node_id },
    );
    expect(row).toEqual({ kind: "browser", person_id: body.person_id });
    expect(s.runtime.db.get("SELECT used_by_node FROM invite")).toEqual({
      used_by_node: node.node_id,
    });
  });

  it("answers 400 for a malformed body and 403 for wrong, used and expired invites", async () => {
    const s = await server();
    const node = await newNode();
    for (const body of [
      {},
      { code: FIRST_INVITE },
      {
        code: FIRST_INVITE,
        node: { node_id: "x", public_key: node.keys.publicKeyB64, kind: "phone" },
      },
      { code: FIRST_INVITE, node: { node_id: node.node_id, public_key: "nope", kind: "phone" } },
      {
        code: FIRST_INVITE,
        node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "server" },
      },
      {
        code: 12,
        node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind: "phone" },
      },
    ]) {
      const res = await s.app.request("/api/pair", json(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const wrong = await s.app.request("/api/pair", json(pairBody("ZZZZ-ZZZZ", node)));
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: "invite_invalid" });

    const admin = await pairClient(s, FIRST_INVITE);
    const used = await s.app.request("/api/pair", json(pairBody(FIRST_INVITE, node)));
    expect(used.status).toBe(403);
    expect(await used.json()).toEqual({ error: "invite_used" });

    const created = await admin.fetch("/api/admin/people", {
      method: "POST",
      body: JSON.stringify({ name: "Olga", role: "operator" }),
    });
    const { person_id } = (await created.json()) as { person_id: string };
    const invited = await admin.fetch("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify({ person_id, expires_in_s: 60 }),
    });
    const invite = (await invited.json()) as { code: string; expires_at: number };
    expect(invite.code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(invite.expires_at).toBe(s.clock.now() + 60_000);
    s.clock.advance(61_000);
    const expired = await s.app.request("/api/pair", json(pairBody(invite.code, node)));
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: "invite_expired" });
  });

  it("re-binds an existing node of the same key to another person and refuses another key", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await inviteFor(admin, "Tom", "technician");
    // A phone of its own: the re-bind ends the sessions of the node, and the admin's must stay.
    const phone = await pairClient(s, (await inviteFor(admin, "Hana", "technician")).code);
    // Contracts §128.3: handing a known device to another person takes proof of its key.
    const proof = await nodeProofFor(s, phone.node.keys, phone.node.node_id);
    const res = await s.app.request(
      "/api/pair",
      json({ ...(pairBody(tech.code, phone.node, "phone") as object), node_proof: proof }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { person_id: string }).person_id).toBe(tech.person_id);
    expect(s.runtime.authority.getNode(phone.node.node_id)?.actor_id).toBe(tech.person_id);
    // The previous person's session on that device ended with the re-bind.
    expect((await phone.fetch("/api/session")).status).toBe(401);

    const other = await inviteFor(admin, "Ann", "manager");
    const imposter = await newNode();
    const clash = await s.app.request(
      "/api/pair",
      json({
        code: other.code,
        node: {
          node_id: admin.node.node_id,
          public_key: imposter.keys.publicKeyB64,
          kind: "phone",
        },
      }),
    );
    expect(clash.status).toBe(403);
    expect(await clash.json()).toEqual({ error: "node_key_mismatch" });
  });
});

describe("client version gate (contracts §7)", () => {
  const old = { "X-Lkup-Client": "0.1.9" };

  it("refuses an old client with 426 before any session check, on every gated prefix", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const expected = {
      error: "client_too_old",
      min_client_version: "0.2.0",
      client_version: "0.1.9",
    };
    for (const [path, init] of [
      ["/api/pair", { method: "POST", headers: old, body: "{}" }],
      ["/api/session", { headers: old }],
      ["/sync/pull?since=0&cursor=0", { headers: old }],
      [`/blobs/${"a".repeat(64)}`, { headers: old }],
      ["/api/admin/journal", { headers: old }],
      [`/sync/sse?token=${admin.token}&v=0.1.9`, {}],
      [`/blobs/${"a".repeat(64)}?token=${admin.token}&v=0.1.9`, {}],
    ] as const) {
      const res = await s.app.request(path, init as RequestInit);
      expect(res.status, path).toBe(426);
      expect(await res.json(), path).toEqual(expected);
    }
    // The gate does not need a session: 426 wins over 401.
    const noToken = await s.app.request("/api/admin/journal", { headers: old });
    expect(noToken.status).toBe(426);
    // A malformed version is a 400, a missing one counts as 0.2.0, a pre-release compares by number.
    const bad = await admin.fetch("/api/session", { headers: { "X-Lkup-Client": "dev" } });
    expect(bad.status).toBe(400);
    expect((await admin.fetch("/api/session")).status).toBe(200);
    const pre = await admin.fetch("/api/session", { headers: { "X-Lkup-Client": "0.2.0-rc.1" } });
    expect(pre.status).toBe(200);
    const newer = await admin.fetch("/sync/bootstrap", { headers: { "X-Lkup-Client": "0.10.0" } });
    expect(newer.status).toBe(200);
  });

  it("follows the configured minimum: a 0.2.0 client is refused once the minimum is 0.3.0", async () => {
    const s = await createTestServer({ minClientVersion: "0.3.0" });
    servers.push(s);
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(health.min_client_version).toBe("0.3.0");
    const node = await newNode();
    const missing = await s.app.request("/api/pair", json(pairBody(FIRST_INVITE, node)));
    expect(missing.status).toBe(426);
    expect(await missing.json()).toEqual({
      error: "client_too_old",
      min_client_version: "0.3.0",
      client_version: "0.2.0",
    });
    const current = await s.app.request("/api/pair", {
      ...json(pairBody(FIRST_INVITE, node)),
      headers: { "Content-Type": "application/json", "X-Lkup-Client": "0.3.0" },
    });
    expect(current.status).toBe(200);
  });
});

describe("bearer sessions", () => {
  it("401 without or with an unknown token, 403 for a revoked node, and sign-out revokes", async () => {
    const s = await server();
    for (const path of [
      "/sync/pull",
      "/sync/bootstrap",
      "/api/session",
      "/api/admin/journal",
      `/blobs/${"a".repeat(64)}`,
    ]) {
      const res = await s.app.request(path);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    const bad = await s.app.request("/api/session", { headers: { Authorization: "Bearer nope" } });
    expect(bad.status).toBe(401);
    const admin = await pairClient(s, FIRST_INVITE);
    const session = await admin.fetch("/api/session");
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({
      person_id: admin.person_id,
      role: "admin",
      site_ids: [mainSiteId(s)],
      site_roles: { [mainSiteId(s)]: "admin" },
      node_id: admin.node.node_id,
      epoch: s.runtime.epoch,
      offline_limit_s: 72 * 3600,
      has_password: false,
    });

    const tech = await inviteFor(admin, "Tom", "technician");
    const phone = await pairClient(s, tech.code);
    const revoke = await admin.fetch(`/api/admin/nodes/${phone.node.node_id}/revoke`, {
      method: "POST",
    });
    expect(revoke.status).toBe(200);
    for (const path of ["/api/session", "/sync/pull?since=0&cursor=0", "/sync/bootstrap"]) {
      const res = await phone.fetch(path);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "node_revoked" });
    }
    const missing = await admin.fetch("/api/admin/nodes/01ARZ3NDEKTSV4RRFFQ69G5FAV/revoke", {
      method: "POST",
    });
    expect(missing.status).toBe(404);

    const out = await admin.fetch("/api/session", { method: "DELETE" });
    expect(out.status).toBe(204);
    expect((await admin.fetch("/api/session")).status).toBe(401);
  });

  it("hands out the configured offline limit on pair and session (0 = no limit)", async () => {
    const s = await createTestServer({ offlineLimitS: 36 });
    servers.push(s);
    const node = await newNode();
    const paired = await s.app.request("/api/pair", json(pairBody(FIRST_INVITE, node, "browser")));
    const body = (await paired.json()) as { token: string; offline_limit_s: number };
    expect(body.offline_limit_s).toBe(36);
    const session = await s.app.request("/api/session", {
      headers: { Authorization: `Bearer ${body.token}` },
    });
    expect(((await session.json()) as { offline_limit_s: number }).offline_limit_s).toBe(36);
    const unlimited = await createTestServer({ offlineLimitS: 0 });
    servers.push(unlimited);
    const other = await newNode();
    const res = await unlimited.app.request("/api/pair", json(pairBody(FIRST_INVITE, other)));
    expect(((await res.json()) as { offline_limit_s: number }).offline_limit_s).toBe(0);
  });

  it("non-admins get 403 on /api/admin/*", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const res = await tech.fetch("/api/admin/journal");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });
});

describe("forget device and the contact report (contracts §10)", () => {
  it("records X-Lkup-Unsynced with last_seen_at, at most once a minute unless the count changes", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const seen = () =>
      s.runtime.db.get<{ last_seen_at: number | null; last_unsynced: number | null }>(
        "SELECT last_seen_at, last_unsynced FROM node WHERE id = $id",
        { id: tech.node.node_id },
      );
    const t0 = s.clock.now();
    expect(seen()).toEqual({ last_seen_at: null, last_unsynced: null });
    // The first authenticated request is always written; no header keeps the count unknown.
    expect((await tech.fetch("/sync/bootstrap")).status).toBe(200);
    expect(seen()).toEqual({ last_seen_at: t0, last_unsynced: null });
    // A reported count is written at once...
    s.clock.advance(10_000);
    const pull = (headers: Record<string, string>) =>
      tech.fetch("/sync/pull?since=0&cursor=0", { headers });
    expect((await pull({ "X-Lkup-Unsynced": "3" })).status).toBe(200);
    expect(seen()).toEqual({ last_seen_at: t0 + 10_000, last_unsynced: 3 });
    // ...the same count within a minute is not; a malformed one is ignored.
    s.clock.advance(10_000);
    await pull({ "X-Lkup-Unsynced": "3" });
    await pull({ "X-Lkup-Unsynced": "lots" });
    expect(seen()).toEqual({ last_seen_at: t0 + 10_000, last_unsynced: 3 });
    // A minute later any request refreshes last_seen_at and keeps the last count.
    s.clock.advance(50_000);
    expect((await tech.fetch("/api/session")).status).toBe(200);
    expect(seen()).toEqual({ last_seen_at: t0 + 70_000, last_unsynced: 3 });
    // A changed count is written at once, on push too.
    s.clock.advance(1_000);
    const push = await tech.fetch("/sync/push", {
      method: "POST",
      headers: { "X-Lkup-Unsynced": "0" },
      body: JSON.stringify({ ops: [] }),
    });
    expect(push.status).toBe(200);
    expect(seen()).toEqual({ last_seen_at: t0 + 71_000, last_unsynced: 0 });

    const list = (await (await admin.fetch("/api/admin/nodes")).json()) as {
      nodes: Array<Record<string, unknown>>;
    };
    // Contracts §99.1: the server's signer node is listed beside its own node.
    expect(list.nodes.map((n) => n.kind).sort()).toEqual(["phone", "phone", "server", "signer"]);
    expect(list.nodes.find((n) => n.kind === "server")).toMatchObject({
      node_id: s.instanceId,
      person_id: null,
      label: "this server",
      revoked_at: null,
      forgotten_at: null,
    });
    expect(list.nodes.find((n) => n.node_id === tech.node.node_id)).toEqual({
      node_id: tech.node.node_id,
      person_id: tech.person_id,
      kind: "phone",
      label: "test phone",
      created_at: t0,
      last_seen_at: t0 + 71_000,
      last_unsynced: 0,
      revoked_at: null,
      forgotten_at: null,
    });
    expect((await tech.fetch("/api/admin/nodes")).status).toBe(403);
  });

  it("forgets a node: node_forgotten everywhere, no pairing with its id or key, idempotent, survives a restart", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await inviteFor(admin, "Tom", "technician");
    const phone = await pairClient(s, tech.code);
    await phone.sync();
    const forget = () =>
      admin.fetch(`/api/admin/nodes/${phone.node.node_id}/forget`, { method: "POST" });
    const first = await forget();
    expect(first.status).toBe(200);
    const body = (await first.json()) as { node_id: string; forgotten_at: number };
    expect(body).toEqual({ node_id: phone.node.node_id, forgotten_at: s.clock.now() });
    s.clock.advance(5_000);
    expect(await (await forget()).json()).toEqual(body);
    expect(
      s.runtime.db.get("SELECT forgotten_at, revoked_at FROM node WHERE id = $id", {
        id: phone.node.node_id,
      }),
    ).toEqual({ forgotten_at: body.forgotten_at, revoked_at: body.forgotten_at });

    // Every authenticated request of the device, before node_revoked, and the sign-out too.
    for (const [path, init] of [
      ["/api/session", {}],
      ["/sync/pull?since=0&cursor=0", {}],
      ["/sync/bootstrap", {}],
      ["/sync/push", { method: "POST", body: JSON.stringify({ ops: [] }) }],
      [`/blobs/${"a".repeat(64)}`, {}],
      ["/api/session", { method: "DELETE" }],
    ] as const) {
      const res = await phone.fetch(path, init as RequestInit);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual({ error: "node_forgotten" });
    }
    expect((await s.app.request(`/sync/sse?token=${phone.token}`)).status).toBe(403);

    // A new invite cannot bring the device back: neither its id nor its key; a fresh one works.
    const invited = await admin.fetch("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify({ person_id: tech.person_id }),
    });
    const { code } = (await invited.json()) as { code: string };
    const sameId = await s.app.request("/api/pair", json(pairBody(code, phone.node)));
    expect(sameId.status).toBe(403);
    expect(await sameId.json()).toEqual({ error: "node_forgotten" });
    const sameKey = new ClientNode({
      node_id: ulid(Date.now(), Math.random),
      keys: phone.node.keys,
      policies: serverPolicies().policies,
    });
    const keyBack = await s.app.request("/api/pair", json(pairBody(code, sameKey)));
    expect(keyBack.status).toBe(403);
    expect(await keyBack.json()).toEqual({ error: "node_forgotten" });
    const fresh = await pairClient(s, code);
    expect(fresh.person_id).toBe(tech.person_id);
    expect((await fresh.sync()).boot?.states.some((st) => st.entity === "site")).toBe(true);
    const nodes = (await (await admin.fetch("/api/admin/nodes")).json()) as {
      nodes: Array<{ node_id: string; forgotten_at: number | null; revoked_at: number | null }>;
    };
    expect(nodes.nodes.find((n) => n.node_id === phone.node.node_id)).toMatchObject({
      forgotten_at: body.forgotten_at,
      revoked_at: body.forgotten_at,
    });
    expect(nodes.nodes.find((n) => n.node_id === fresh.node.node_id)).toMatchObject({
      forgotten_at: null,
      revoked_at: null,
    });

    // The server's own node cannot be forgotten; an unknown node is 404; a revoked node stays revoked.
    const own = await admin.fetch(`/api/admin/nodes/${s.instanceId}/forget`, { method: "POST" });
    expect(own.status).toBe(400);
    expect(await own.json()).toEqual({ error: "invalid" });
    const unknown = await admin.fetch("/api/admin/nodes/01ARZ3NDEKTSV4RRFFQ69G5FAV/forget", {
      method: "POST",
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "node_not_found" });
    await admin.fetch(`/api/admin/nodes/${fresh.node.node_id}/revoke`, { method: "POST" });
    expect(await (await fresh.fetch("/api/session")).json()).toEqual({ error: "node_revoked" });

    // A restart reads forgotten_at back from the node table.
    const r = await s.reopen();
    servers.push(r);
    phone.server = r;
    const after = await phone.fetch("/api/session");
    expect(after.status).toBe(403);
    expect(await after.json()).toEqual({ error: "node_forgotten" });
    const again = await r.app.request("/api/pair", json(pairBody(code, sameKey)));
    expect(await again.json()).toEqual({ error: "node_forgotten" });
  });
});

describe("/sync round trip", () => {
  it("two nodes exchange ops through push, pull and bootstrap with verifiable receipts", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const siteId = mainSiteId(s);

    const first = await admin.sync();
    expect(first.boot?.states.map((st) => st.entity).sort()).toEqual([
      "membership",
      "membership",
      "org",
      "person",
      "person",
      "site",
      "storeroom",
    ]);
    const wo = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(siteId, s.clock.now()),
    });
    const pushed = await admin.sync();
    expect(pushed.push?.accepted).toEqual([wo.op_id]);
    expect(pushed.push?.receipts[0]?.result.assigned).toEqual({
      number: "WO-1",
      _counter: { name: "work_order_number", value: 1 },
    });
    for (const receipt of pushed.push?.receipts ?? []) {
      expect(await verifyReceipt(receipt, s.instanceKey.publicKey)).toBe(true);
    }
    expect(pushed.pull?.ops.map((o) => o.op_id)).toEqual([wo.op_id]);
    expect(admin.node.get("work_order", wo.entity_id)?.fields.number).toBe("WO-1");
    expect(admin.node.pendingOps()).toEqual([]);

    const boot = await tech.sync();
    expect(boot.boot?.states.some((st) => st.entity_id === wo.entity_id)).toBe(true);
    await tech.node.localWrite({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "in_progress", assignee_id: tech.person_id, updated_at: s.clock.now() },
    });
    await tech.node.localWrite({
      entity: "comment",
      kind: "append",
      payload: {
        entity: "work_order",
        entity_id: wo.entity_id,
        body: "On it",
        by: tech.person_id,
        at: s.clock.now(),
      },
    });
    const techOut = await tech.sync();
    expect(techOut.push?.rejected).toEqual([]);
    const adminOut = await admin.sync();
    expect(adminOut.pull?.ops).toHaveLength(2);
    expect(admin.node.get("work_order", wo.entity_id)?.fields.status).toBe("in_progress");
    expect(admin.node.replica.snapshot()).toEqual(tech.node.replica.snapshot());
    const health = await s.app.request("/api/health");
    expect(health.headers.get("x-server-time")).toMatch(/^\d{13}$/);
    expect(((await health.json()) as { seq_high: number }).seq_high).toBe(10);
  });

  it("parallel pushes (a phone retrying while its first request is in flight, two tabs) are committed one at a time", async () => {
    // Before the queue in `Authority.push` two in-flight pushes took the same server_seq and the
    // SQLite `UNIQUE(epoch_id, server_seq)` failed, which exits the process.
    const failures: unknown[] = [];
    const s = await createTestServer({
      onPersistFailure: (err) => {
        failures.push(err);
        throw err;
      },
    });
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    await admin.sync();
    await tech.sync();
    const siteId = mainSiteId(s);
    const before = s.runtime.authority.seq_high;
    const push = (client: TestClient, ops: unknown[]) =>
      client.fetch("/sync/push", {
        method: "POST",
        body: JSON.stringify({ epoch: client.node.epoch, ops }),
      });
    const requests: Array<Promise<Response>> = [];
    for (let i = 0; i < 6; i++) {
      for (const client of [admin, tech]) {
        const op = await client.node.localWrite({
          entity: "work_order",
          kind: "create",
          payload: woPayload(siteId, s.clock.now(), { title: `wo ${i}` }),
        });
        requests.push(push(client, [op]));
        // the same op again while the first request is still running (a retry after a timeout)
        if (i % 2 === 0) requests.push(push(client, [op]));
      }
    }
    const responses = await Promise.all(requests);
    expect(failures).toEqual([]);
    expect(responses.map((r) => r.status)).toEqual(responses.map(() => 200));
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as Array<{
      rejected: unknown[];
    }>;
    expect(bodies.flatMap((b) => b.rejected)).toEqual([]);
    expect(s.runtime.authority.seq_high).toBe(before + 12);
    const numbers = s.runtime.db.all<{ number: string }>(
      "SELECT number FROM work_order ORDER BY number",
    );
    expect(new Set(numbers.map((n) => n.number)).size).toBe(12);
    const seqs = s.runtime.db.all<{ server_seq: number }>(
      "SELECT server_seq FROM ops ORDER BY server_seq",
    );
    expect(seqs.map((r) => r.server_seq)).toEqual(
      Array.from({ length: before + 12 }, (_, i) => i + 1),
    );
  });

  it("a retry after a lost push response returns the original receipts (idempotent)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await admin.sync();
    await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now()),
    });
    const ops = admin.node.pendingOps();
    const body = JSON.stringify({ epoch: admin.node.epoch, ops });
    const first = (await (
      await admin.fetch("/sync/push", { method: "POST", body })
    ).json()) as Record<string, unknown>;
    const second = (await (
      await admin.fetch("/sync/push", { method: "POST", body })
    ).json()) as Record<string, unknown>;
    expect(second).toEqual(first);
    expect(s.runtime.authority.seq_high).toBe(6);
    expect(admin.node.pendingOps()).toHaveLength(1);
    const pulled = await admin.sync();
    expect(pulled.pull?.receipts.map((r) => r.op_id)).toEqual([ops[0]?.op_id]);
    expect(admin.node.pendingOps()).toEqual([]);
  });

  it("maps AuthorityError codes: 409 cursor_unknown / epoch_changed, 400 on malformed bodies", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const cursor = await admin.fetch("/sync/pull?since=0&cursor=999");
    expect(cursor.status).toBe(409);
    expect(await cursor.json()).toEqual({ code: "cursor_unknown" });
    const epoch = await admin.fetch("/sync/push", {
      method: "POST",
      body: JSON.stringify({ epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW", ops: [] }),
    });
    expect(epoch.status).toBe(409);
    expect(await epoch.json()).toEqual({ code: "epoch_changed" });
    for (const [path, init] of [
      ["/sync/push", { method: "POST", body: "{" }],
      ["/sync/push", { method: "POST", body: JSON.stringify({ ops: "x" }) }],
      ["/sync/push", { method: "POST", body: JSON.stringify({ ops: [{ op_id: 1 }] }) }],
      ["/sync/pull?since=abc", {}],
      [
        "/sync/recover",
        { method: "POST", body: JSON.stringify({ node_id: "other", held: [], outbox: [] }) },
      ],
    ] as const) {
      const res = await admin.fetch(path, init);
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid");
    }
    // Ops of another node are rejected by the authority, not logged.
    const other = await newNode();
    other.signIn(admin.person_id);
    const foreign = await other.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), 1),
    });
    const res = await admin.fetch("/sync/push", {
      method: "POST",
      body: JSON.stringify({ ops: [foreign] }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rejected: unknown[] }).rejected).toEqual([
      { op_id: foreign.op_id, reason: "node_mismatch" },
    ]);
  });
});

describe("GET /sync/sse", () => {
  // Keeps what a chunk holds beyond the first frame for the next call.
  function frameReader(reader: ReadableStreamDefaultReader<Uint8Array>): () => Promise<unknown> {
    let text = "";
    const decoder = new TextDecoder();
    return async () => {
      for (;;) {
        const m = /data: (.*)\n\n/.exec(text);
        if (m) {
          text = text.slice(m.index + m[0].length);
          return JSON.parse(m[1] ?? "");
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("stream ended");
        text += decoder.decode(value, { stream: true });
      }
    };
  }

  it("sends the current position, then a seq frame after every commit, with ?token=", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const res = await s.app.request(`/sync/sse?token=${admin.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const nextFrame = frameReader(reader);
    expect(await nextFrame()).toEqual({ type: "seq", epoch: s.runtime.epoch, seq_high: 5 });
    expect(s.runtime.hub.size).toBe(1);
    await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now()),
    });
    await admin.sync();
    // Under Bun nothing gives the event loop a turn between the seed commit and the subscription
    // (WebCrypto generateKey resolves without one), so that commit's own seq hint (setTimeout 0) can
    // arrive once more as a repeat of position 5; the stream does not tell a position twice
    // (contracts §132, `newestOnly`), so the next frame is position 6 on either runtime.
    expect(await nextFrame()).toEqual({ type: "seq", epoch: s.runtime.epoch, seq_high: 6 });
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 120));
    expect(s.runtime.hub.size).toBe(0);
    const unauth = await s.app.request("/sync/sse");
    expect(unauth.status).toBe(401);
  });

  it("never repeats a position it has told, and starts again in a new epoch", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const res = await s.app.request(`/sync/sse?token=${admin.token}`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const nextFrame = frameReader(reader);
    const epoch = s.runtime.epoch;
    expect(await nextFrame()).toEqual({ type: "seq", epoch, seq_high: 5 });
    s.runtime.hub.broadcast({ type: "seq", epoch, seq_high: 5 }); // the same position again
    s.runtime.hub.broadcast({ type: "seq", epoch, seq_high: 4 }); // an older one
    s.runtime.hub.broadcast({ type: "seq", epoch, seq_high: 7 });
    s.runtime.hub.broadcast({ type: "epoch", epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW" });
    s.runtime.hub.broadcast({ type: "seq", epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW", seq_high: 2 });
    expect(await nextFrame()).toEqual({ type: "seq", epoch, seq_high: 7 });
    expect(await nextFrame()).toEqual({ type: "epoch", epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW" });
    expect(await nextFrame()).toEqual({
      type: "seq",
      epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
      seq_high: 2,
    });
    await reader.cancel();
  });
});

describe("blobs", () => {
  const bytes = new TextEncoder().encode("hello, blob world! ".repeat(100));

  async function upload(client: TestClient, data: Uint8Array, chunk = 512): Promise<string> {
    const sha = await sha256Hex(data);
    let index = 0;
    for (let offset = 0; offset < data.byteLength; offset += chunk) {
      const res = await client.fetch(`/blobs/${sha}/chunks/${index}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: data.slice(offset, offset + chunk),
      });
      expect(res.status).toBe(200);
      index += 1;
    }
    return sha;
  }

  it("uploads in chunks, verifies the hash, gates the download by attachment links", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const sha = await upload(admin, bytes);
    const done = await admin.fetch(`/blobs/${sha}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: bytes.byteLength, mime: "text/plain" }),
    });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ sha256: sha, size: bytes.byteLength, mime: "text/plain" });
    expect(existsSync(s.runtime.blobs.finalPath(sha))).toBe(true);
    expect(existsSync(s.runtime.blobs.tmpDir(sha))).toBe(false);

    const mine = await admin.fetch(`/blobs/${sha}`);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("text/plain");
    expect(mine.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(new Uint8Array(await mine.arrayBuffer())).toEqual(bytes);
    const head = await admin.fetch(`/blobs/${sha}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    // An <iframe> or window.open cannot set headers: the token may come as a query parameter.
    const viaQuery = await s.app.request(`/blobs/${sha}?token=${admin.token}`);
    expect(viaQuery.status).toBe(200);
    expect(viaQuery.headers.get("content-type")).toBe("text/plain");

    // Not linked to anything the technician can read: 404. After a link on a work order: 200.
    expect((await tech.fetch(`/blobs/${sha}`)).status).toBe(404);
    await admin.sync();
    const wo = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now()),
    });
    await admin.node.localWrite({
      entity: "attachment_link",
      kind: "append",
      payload: {
        blob_sha: sha,
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "document",
        by: admin.person_id,
        at: s.clock.now(),
      },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    expect((await tech.fetch(`/blobs/${sha}`)).status).toBe(200);
    expect((await tech.fetch(`/blobs/${"b".repeat(64)}`)).status).toBe(404);
    expect((await tech.fetch("/blobs/not-a-sha")).status).toBe(404);
  });

  it("serves a certificate's scan to the person and their site's managers, 404 to a colleague (contracts §87.1)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await pairClient(s, (await inviteFor(admin, "Mia", "manager")).code);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const ann = await pairClient(s, (await inviteFor(admin, "Ann", "technician")).code);
    await mia.sync();
    const skill = await mia.node.localWrite({
      entity: "skill",
      kind: "create",
      payload: {
        site_id: null,
        name: "Forklift",
        created_at: s.clock.now(),
        updated_at: s.clock.now(),
      },
    });
    const cert = await mia.node.localWrite({
      entity: "person_certification",
      kind: "create",
      payload: {
        person_id: tom.person_id,
        skill_id: skill.entity_id,
        valid_until: "2030-01-31",
        created_at: s.clock.now(),
        updated_at: s.clock.now(),
      },
    });
    const sha = await upload(mia, bytes);
    expect(
      (
        await mia.fetch(`/blobs/${sha}/complete`, {
          method: "POST",
          body: JSON.stringify({ size: bytes.byteLength, mime: "text/plain" }),
        })
      ).status,
    ).toBe(200);
    await mia.node.localWrite({
      entity: "attachment_link",
      kind: "append",
      payload: {
        blob_sha: sha,
        entity: "person_certification",
        entity_id: cert.entity_id,
        kind: "document",
        by: mia.person_id,
        at: s.clock.now(),
      },
    });
    expect((await mia.sync()).push?.rejected).toEqual([]);
    expect((await tom.fetch(`/blobs/${sha}`)).status).toBe(200);
    expect((await admin.fetch(`/blobs/${sha}`)).status).toBe(200);
    // a colleague technician of the same site reads neither the certificate nor its scan
    expect((await ann.fetch(`/blobs/${sha}`)).status).toBe(404);
    await ann.sync();
    expect(ann.node.get("person_certification", cert.entity_id)).toBeUndefined();
    await tom.sync();
    expect(tom.node.get("person_certification", cert.entity_id)).toBeDefined();
  });

  it("serves a document revision's file to its site, operators included; 404 to another site (contracts §27)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const main = mainSiteId(s);
    const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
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
    ]);
    expect(seeded.rejected).toEqual([]);
    const operator = await pairClient(s, (await inviteFor(admin, "Olga", "operator", main)).code);
    const operatorB = await pairClient(s, (await inviteFor(admin, "Otto", "operator", siteB)).code);
    const pdf = new TextEncoder().encode("%PDF-1.4 press manual ".repeat(50));
    const sha = await upload(admin, pdf);
    const done = await admin.fetch(`/blobs/${sha}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: pdf.byteLength, mime: "application/pdf" }),
    });
    expect(done.status).toBe(200);
    // nothing names the blob yet: only the uploader reads it
    expect((await operator.fetch(`/blobs/${sha}`)).status).toBe(404);

    await admin.sync();
    const at = s.clock.now();
    const doc = await admin.node.localWrite({
      entity: "document",
      kind: "create",
      payload: { site_id: main, title: "Press manual", created_at: at, updated_at: at },
    });
    const revision = await admin.node.localWrite({
      entity: "document_revision",
      kind: "append",
      payload: {
        document_id: doc.entity_id,
        blob_sha: sha,
        file_name: "press-manual.pdf",
        mime: "application/pdf",
        size: pdf.byteLength,
        by: admin.person_id,
        at,
      },
    });
    await admin.node.localWrite({
      entity: "document",
      entity_id: doc.entity_id,
      kind: "update",
      payload: { current_revision_id: revision.entity_id, updated_at: at },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);

    const got = await operator.fetch(`/blobs/${sha}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(pdf);
    expect((await operator.fetch(`/blobs/${sha}`, { method: "HEAD" })).status).toBe(200);
    expect((await s.app.request(`/blobs/${sha}?token=${operator.token}`)).status).toBe(200);
    // an operator of the other site: 404 on GET, HEAD and the query token alike
    expect((await operatorB.fetch(`/blobs/${sha}`)).status).toBe(404);
    expect((await operatorB.fetch(`/blobs/${sha}`, { method: "HEAD" })).status).toBe(404);
    expect((await s.app.request(`/blobs/${sha}?token=${operatorB.token}`)).status).toBe(404);
    // and the document never reaches their replica
    await operatorB.sync();
    expect(operatorB.node.replica.get("document", doc.entity_id)).toBeUndefined();
    expect(operatorB.node.replica.get("document_revision", revision.entity_id)).toBeUndefined();
    await operator.sync();
    expect(operator.node.replica.get("document_revision", revision.entity_id)).toBeDefined();
  });

  it("answers 409 on a hash mismatch, 400 on a missing chunk, 413 on an oversized chunk", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const wrong = "c".repeat(64);
    await admin.fetch(`/blobs/${wrong}/chunks/0`, { method: "PUT", body: bytes });
    const mismatch = await admin.fetch(`/blobs/${wrong}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: bytes.byteLength, mime: "text/plain" }),
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ error: "hash_mismatch" });
    expect(existsSync(s.runtime.blobs.tmpDir(wrong))).toBe(false);

    const sha = await sha256Hex(bytes);
    await admin.fetch(`/blobs/${sha}/chunks/1`, { method: "PUT", body: bytes });
    const missing = await admin.fetch(`/blobs/${sha}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: bytes.byteLength, mime: "text/plain" }),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "chunk_missing", index: 0 });

    const big = new Uint8Array(MAX_CHUNK_BYTES + 1);
    const tooBig = await admin.fetch(`/blobs/${sha}/chunks/0`, { method: "PUT", body: big });
    expect(tooBig.status).toBe(413);
    const none = await admin.fetch(`/blobs/${"d".repeat(64)}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: 1, mime: "text/plain" }),
    });
    expect(none.status).toBe(400);
    expect(await none.json()).toEqual({ error: "no_chunks" });
  });
});

describe("/api/admin", () => {
  it("lists people with their role, sites and nodes (GET /api/admin/people)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE, "station", "Mac app");
    const maria = await inviteFor(admin, "Maria", "manager");
    const phone = await pairClient(s, maria.code, "phone", "Maria's phone");
    const noNode = await inviteFor(admin, "Olga", "operator");

    const listed = await admin.fetch("/api/admin/people");
    expect(listed.status).toBe(200);
    const { people } = (await listed.json()) as {
      people: {
        person_id: string;
        name: string;
        role: string | null;
        site_ids: string[];
        nodes: { node_id: string; kind: string; label: string | null; revoked_at: number | null }[];
      }[];
    };
    expect(people.map((p) => p.name)).toEqual(["Admin", "Maria", "Olga"]);
    const site = mainSiteId(s);
    expect(people[0]).toMatchObject({
      person_id: admin.person_id,
      role: "admin",
      site_ids: [site],
      nodes: [{ node_id: admin.node.node_id, kind: "station", label: "Mac app", revoked_at: null }],
    });
    expect(people[1]).toMatchObject({
      person_id: maria.person_id,
      role: "manager",
      site_ids: [site],
      nodes: [{ node_id: phone.node.node_id, kind: "phone", label: "Maria's phone" }],
    });
    expect(people[2]).toMatchObject({ person_id: noNode.person_id, role: "operator", nodes: [] });
    for (const p of people) expect(p.nodes.every((n) => n.kind !== "server")).toBe(true);

    await admin.fetch(`/api/admin/nodes/${phone.node.node_id}/revoke`, { method: "POST" });
    const after = (await (await admin.fetch("/api/admin/people")).json()) as {
      people: typeof people;
    };
    expect(after.people[1]?.nodes[0]?.revoked_at).toBe(s.clock.now());

    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const forbidden = await tech.fetch("/api/admin/people");
    expect(forbidden.status).toBe(403);
  });

  it("creates people, reports the journal, snapshots and restores over HTTP", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const bad = await admin.fetch("/api/admin/people", {
      method: "POST",
      body: JSON.stringify({ name: "", role: "boss" }),
    });
    expect(bad.status).toBe(400);
    const created = await admin.fetch("/api/admin/people", {
      method: "POST",
      body: JSON.stringify({ name: "Maria", role: "manager" }),
    });
    expect(created.status).toBe(201);
    const { person_id } = (await created.json()) as { person_id: string };
    expect(s.runtime.authority.getActor(person_id)).toMatchObject({ role: "manager" });
    const noPerson = await admin.fetch("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify({ person_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }),
    });
    expect(noPerson.status).toBe(404);

    const journal = await admin.fetch("/api/admin/journal");
    expect(await journal.json()).toEqual({
      exported_seq: 0,
      exported_at: null,
      seq_high: 7,
      lag_ops: 7,
      log_floor_seq: 0,
    });
    s.runtime.journal.exportNow();
    expect(await (await admin.fetch("/api/admin/journal")).json()).toEqual({
      exported_seq: 7,
      exported_at: s.clock.now(),
      seq_high: 7,
      lag_ops: 0,
      log_floor_seq: 0,
    });

    const snap = await admin.fetch("/api/admin/snapshot", { method: "POST" });
    expect(snap.status).toBe(201);
    const { file, seq_high, epoch } = (await snap.json()) as {
      file: string;
      seq_high: number;
      epoch: string;
    };
    expect(existsSync(file)).toBe(true);
    expect(seq_high).toBe(7);
    expect(epoch).toBe(s.runtime.epoch);

    const invalid = await admin.fetch("/api/admin/restore", {
      method: "POST",
      body: JSON.stringify({ file }),
    });
    expect(invalid.status).toBe(400);
    const missing = await admin.fetch("/api/admin/restore", {
      method: "POST",
      body: JSON.stringify({ file: "gone.db", journal: true }),
    });
    expect(missing.status).toBe(404);
    const restored = await admin.fetch("/api/admin/restore", {
      method: "POST",
      body: JSON.stringify({ file, journal: true }),
    });
    expect(restored.status).toBe(200);
    const body = (await restored.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ restored_from_epoch: epoch, restored_seq: 7, replayed: 0 });
    expect(body.epoch).not.toBe(epoch);
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(health.epoch).toBe(body.epoch);
    expect(health.seq_high).toBe(0);
    // The admin session was inside the snapshot, so it still works; a pull says epoch changed.
    const session = await admin.fetch("/api/session");
    expect(session.status).toBe(200);
    expect(((await session.json()) as { epoch: string }).epoch).toBe(body.epoch);
  });
});
