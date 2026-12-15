// Pending devices (plan 5.8 path b, contracts §26): a device asks without an invite, an admin
// approves or rejects, the device's first poll after the approval opens the session.

import { ClientNode, type EditableState, generateKeyPair, ulid } from "@lkup/sync";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { getPairRequest, notifyPendingDevice, type PairRequestSummary } from "./pair-requests.ts";
import { serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FINGERPRINT,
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

const HOUR = 60 * 60 * 1000;

async function newNode(): Promise<ClientNode> {
  return new ClientNode({
    node_id: ulid(Date.now(), Math.random),
    keys: await generateKeyPair(),
    policies: serverPolicies().policies,
  });
}

function nodeBody(node: ClientNode, kind = "phone", label: string | null = "Pixel 9") {
  return {
    node_id: node.node_id,
    public_key: node.keys.publicKeyB64,
    kind,
    ...(label === null ? {} : { label }),
  };
}

interface Ticket {
  request_id: string;
  poll_token: string;
  expires_at: number;
}

function ask(
  app: Hono,
  node: ClientNode,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ node: nodeBody(node), name: "Tom Tech", ...extra }),
    }),
  );
}

async function askOk(app: Hono, node: ClientNode, extra: Record<string, unknown> = {}) {
  const res = await ask(app, node, extra);
  expect(res.status).toBe(202);
  return (await res.json()) as Ticket;
}

function poll(
  app: Hono,
  ticket: Pick<Ticket, "request_id" | "poll_token">,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/pair/request/${ticket.request_id}`, {
      headers: { Authorization: `Bearer ${ticket.poll_token}`, ...headers },
    }),
  );
}

async function pollBody(app: Hono, ticket: Ticket): Promise<Record<string, unknown>> {
  const res = await poll(app, ticket);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function list(admin: TestClient): Promise<PairRequestSummary[]> {
  const res = await admin.fetch("/api/admin/pair-requests");
  expect(res.status).toBe(200);
  return ((await res.json()) as { requests: PairRequestSummary[] }).requests;
}

function cancel(
  app: Hono,
  ticket: Pick<Ticket, "request_id" | "poll_token">,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/pair/request/${ticket.request_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ticket.poll_token}`, ...headers },
    }),
  );
}

function approve(admin: TestClient, id: string, body: unknown): Promise<Response> {
  return admin.fetch(`/api/admin/pair-requests/${id}/approve`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

function reject(admin: TestClient, id: string): Promise<Response> {
  return admin.fetch(`/api/admin/pair-requests/${id}/reject`, { method: "POST" });
}

async function auditWhats(admin: TestClient): Promise<string[]> {
  const res = await admin.fetch("/api/admin/audit");
  const events = ((await res.json()) as { events: Array<{ what: string }> }).events;
  return events.map((e) => e.what).reverse();
}

describe("POST /api/pair/request → approve → poll (contracts §26)", () => {
  it("a phone asks, the admin approves it as a new technician, the first poll opens the session once", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();

    const ticket = await askOk(s.app, phone, { note: "  second shift  " });
    expect(ticket.request_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(ticket.poll_token.length).toBeGreaterThanOrEqual(40);
    expect(ticket.expires_at).toBe(s.clock.now() + 24 * HOUR);
    expect(await pollBody(s.app, ticket)).toEqual({ status: "pending" });

    const [row] = await list(admin);
    expect(row).toEqual({
      id: ticket.request_id,
      name: "Tom Tech",
      note: "second shift",
      kind: "phone",
      label: "Pixel 9",
      ip: null,
      created_at: s.clock.now(),
      expires_at: ticket.expires_at,
      status: "pending",
      person_id: null,
      decided_at: null,
    });
    // nothing about the poll token ever leaves the server
    expect(JSON.stringify(await list(admin))).not.toContain(ticket.poll_token);

    s.clock.advance(60_000);
    const approved = await approve(admin, ticket.request_id, {
      person: { name: "Tom Tech", role: "technician", site_id: mainSiteId(s) },
    });
    expect(approved.status).toBe(200);
    const { person_id } = (await approved.json()) as { person_id: string };
    expect(s.runtime.roleOf(person_id)).toBe("technician");
    // no session before the device comes back
    expect(s.runtime.listSessions(person_id)).toEqual([]);

    const first = await pollBody(s.app, ticket);
    expect(first).toMatchObject({
      status: "approved",
      person_id,
      role: "technician",
      site_ids: [mainSiteId(s)],
      node_id: phone.node_id,
      instance_id: s.instanceId,
      epoch: s.runtime.epoch,
      fingerprint: FINGERPRINT,
      offline_limit_s: 72 * 3600,
    });
    expect(typeof first.token).toBe("string");
    // later polls: claimed, no second session
    expect(await pollBody(s.app, ticket)).toEqual({ status: "claimed" });
    expect(s.runtime.listSessions(person_id)).toHaveLength(1);

    // the session is a real one: the node syncs with its own key
    phone.signIn(person_id);
    const client = clientFor(s, phone, {
      token: first.token as string,
      person_id,
      role: "technician",
      site_ids: [mainSiteId(s)],
    });
    const session = await client.fetch("/api/session");
    expect(await session.json()).toMatchObject({ person_id, role: "technician" });
    const synced = await client.sync();
    expect(synced.boot?.states.length).toBeGreaterThan(0);
    // the pair_request table never travels through sync
    expect(JSON.stringify(synced.boot)).not.toContain(ticket.request_id);

    const node = s.runtime.listNodes().find((n) => n.node_id === phone.node_id);
    expect(node).toMatchObject({ person_id, kind: "phone", label: "Pixel 9", revoked_at: null });
    const [claimed] = await list(admin);
    expect(claimed).toMatchObject({ status: "claimed", person_id, decided_at: s.clock.now() });

    const whats = await auditWhats(admin);
    expect(whats.slice(-4)).toEqual(["pair_requested", "person_created", "pair_approved", "pair"]);
    const events = s.runtime.listAudit();
    const byWhat = (what: string) => events.find((e) => e.what === what);
    expect(byWhat("pair_requested")).toMatchObject({
      who: null,
      node: phone.node_id,
      detail: { request_id: ticket.request_id, kind: "phone", name: "Tom Tech" },
    });
    expect(byWhat("pair_approved")).toMatchObject({
      who: admin.person_id,
      detail: { request_id: ticket.request_id, person_id, created: true },
    });
    expect(byWhat("pair")).toMatchObject({
      who: person_id,
      node: phone.node_id,
      detail: { kind: "phone", method: "request", request_id: ticket.request_id },
    });
  });

  it("approves for an existing person; refuses unknown people and people without a membership", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const mia = await inviteFor(admin, "Mia Manager", "manager");
    const phone = await newNode();
    const ticket = await askOk(s.app, phone, { name: "Mia" });

    const both = await approve(admin, ticket.request_id, {
      person_id: mia.person_id,
      person: { name: "x", role: "operator" },
    });
    expect(both.status).toBe(400);
    expect((await approve(admin, ticket.request_id, {})).status).toBe(400);
    expect((await approve(admin, ticket.request_id, { person_id: 42 })).status).toBe(400);
    const badPerson = await approve(admin, ticket.request_id, {
      person: { name: " ", role: "technician" },
    });
    expect(badPerson.status).toBe(400);
    const badRole = await approve(admin, ticket.request_id, {
      person: { name: "Tom", role: "boss" },
    });
    expect(badRole.status).toBe(400);
    const badEmail = await approve(admin, ticket.request_id, {
      person: { name: "Tom", role: "technician", email: "not an email" },
    });
    expect(badEmail.status).toBe(400);
    const badSite = await approve(admin, ticket.request_id, {
      person: { name: "Tom", role: "technician", site_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
    });
    expect(badSite.status).toBe(404);
    expect(await badSite.json()).toEqual({ error: "site_not_found" });

    const unknown = await approve(admin, ticket.request_id, {
      person_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "person_not_found" });

    // a person with no membership has no role to sign in with
    const loneId = ulid(s.clock.now(), Math.random);
    const now = s.clock.now();
    const loneOps = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: loneId,
        kind: "create",
        payload: { name: "Lone", created_at: now, updated_at: now },
      },
    ]);
    expect(loneOps.rejected).toEqual([]);
    const lone = await approve(admin, ticket.request_id, { person_id: loneId });
    expect(lone.status).toBe(409);
    expect(await lone.json()).toEqual({ error: "no_membership" });

    // still pending after all the refusals
    expect(await pollBody(s.app, ticket)).toEqual({ status: "pending" });
    const ok = await approve(admin, ticket.request_id, { person_id: mia.person_id });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ person_id: mia.person_id });
    expect(await pollBody(s.app, ticket)).toMatchObject({
      status: "approved",
      person_id: mia.person_id,
      role: "manager",
    });
    // the approval is final
    const again = await approve(admin, ticket.request_id, { person_id: mia.person_id });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "request_closed" });
    // only Mia's own creation (through /api/admin/people): the approval created nobody
    const created = s.runtime.listAudit().filter((e) => e.what === "person_created");
    expect(created.map((e) => e.detail?.person_id)).toEqual([mia.person_id]);
  });

  it("a rejected request says so and cannot be approved; unknown ids are 404", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();
    const ticket = await askOk(s.app, phone);

    const res = await reject(admin, ticket.request_id);
    expect(res.status).toBe(204);
    expect(await pollBody(s.app, ticket)).toEqual({ status: "rejected" });
    const late = await approve(admin, ticket.request_id, {
      person: { name: "Tom", role: "technician" },
    });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "request_closed" });
    expect((await reject(admin, ticket.request_id)).status).toBe(409);
    // no person was created for the late approval
    expect(s.runtime.listPeople().map((p) => p.name)).toEqual(["Admin"]);

    const missing = await reject(admin, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "request_not_found" });
    expect((await reject(admin, "not-an-id")).status).toBe(404);
    expect((await approve(admin, "01ARZ3NDEKTSV4RRFFQ69G5FAV", { person_id: "x" })).status).toBe(
      404,
    );

    const [row] = await list(admin);
    expect(row).toMatchObject({ status: "rejected", decided_at: s.clock.now() });
    expect(s.runtime.listAudit().find((e) => e.what === "pair_rejected")).toMatchObject({
      who: admin.person_id,
      detail: { request_id: ticket.request_id, name: "Tom Tech" },
    });
  });

  it("pending requests expire after 24 hours, approved ones 24 hours after the approval", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const a = await askOk(s.app, await newNode());
    s.clock.advance(23 * HOUR);
    const b = await askOk(s.app, await newNode(), { name: "Second" });
    expect(await pollBody(s.app, a)).toEqual({ status: "pending" });
    s.clock.advance(HOUR);
    expect(await pollBody(s.app, a)).toEqual({ status: "expired" });
    const late = await approve(admin, a.request_id, { person: { name: "x", role: "operator" } });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "request_closed" });

    // b is approved at 24 h and waits another day for its device
    expect((await approve(admin, b.request_id, { person_id: admin.person_id })).status).toBe(200);
    s.clock.advance(23 * HOUR);
    expect((await list(admin)).find((r) => r.id === b.request_id)?.status).toBe("approved");
    s.clock.advance(2 * HOUR);
    expect(await pollBody(s.app, b)).toEqual({ status: "expired" });
    const rows = await list(admin);
    expect(rows.map((r) => r.status)).toEqual(["expired", "expired"]);
    expect(s.runtime.listSessions(admin.person_id)).toHaveLength(1); // only the admin's own
  });

  it("keeps one open request per key: asking again replaces the earlier one", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();
    const first = await askOk(s.app, phone);
    s.clock.advance(1000);
    const second = await askOk(s.app, phone, { name: "Tom again" });
    expect(await pollBody(s.app, first)).toEqual({ status: "expired" });
    expect(await pollBody(s.app, second)).toEqual({ status: "pending" });
    const pending = (await list(admin)).filter((r) => r.status === "pending");
    expect(pending.map((r) => r.name)).toEqual(["Tom again"]);
    // a second device asks alongside: both are listed, newest first
    s.clock.advance(1000);
    await askOk(s.app, await newNode(), { name: "Ana" });
    expect((await list(admin)).filter((r) => r.status === "pending").map((r) => r.name)).toEqual([
      "Ana",
      "Tom again",
    ]);
  });

  it("two polls in flight open one session", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const ticket = await askOk(s.app, await newNode());
    expect((await approve(admin, ticket.request_id, { person_id: admin.person_id })).status).toBe(
      200,
    );
    const bodies = await Promise.all([
      pollBody(s.app, ticket),
      pollBody(s.app, ticket),
      pollBody(s.app, ticket),
    ]);
    expect(bodies.filter((b) => b.status === "approved")).toHaveLength(1);
    expect(bodies.filter((b) => b.status === "claimed")).toHaveLength(2);
    expect(s.runtime.listSessions(admin.person_id)).toHaveLength(2);
  });
});

describe("DELETE /api/pair/request/:id — the device cancels (contracts §32)", () => {
  it("a cancelled request is gone for the device, closed for the admin, listed and audited", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();
    const ticket = await askOk(s.app, phone);
    s.clock.advance(60_000);

    const res = await cancel(s.app, ticket);
    expect(res.status).toBe(204);
    // later polls and a second cancel: the request is not there any more
    const polled = await poll(s.app, ticket);
    expect(polled.status).toBe(404);
    expect(await polled.json()).toEqual({ error: "request_not_found" });
    const again = await cancel(s.app, ticket);
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "request_not_found" });
    // the administrator can no longer decide it
    const late = await approve(admin, ticket.request_id, { person_id: admin.person_id });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "request_closed" });
    expect((await reject(admin, ticket.request_id)).status).toBe(409);

    // listed among the decided ones, when the device cancelled it
    const rows = await list(admin);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: ticket.request_id,
      status: "cancelled",
      person_id: null,
      decided_at: s.clock.now(),
    });
    expect(s.runtime.listAudit().find((e) => e.what === "pair_cancelled")).toMatchObject({
      who: null,
      node: phone.node_id,
      detail: { request_id: ticket.request_id, name: "Tom Tech", status: "pending" },
    });
    expect((await auditWhats(admin)).slice(-2)).toEqual(["pair_requested", "pair_cancelled"]);

    // the same device may ask again
    const next = await askOk(s.app, phone, { name: "Tom again" });
    expect(await pollBody(s.app, next)).toEqual({ status: "pending" });
  });

  it("cancels an approval the device has not claimed yet; no session is ever opened", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const ticket = await askOk(s.app, await newNode());
    expect((await approve(admin, ticket.request_id, { person_id: admin.person_id })).status).toBe(
      200,
    );
    expect((await cancel(s.app, ticket)).status).toBe(204);
    expect((await poll(s.app, ticket)).status).toBe(404);
    expect(s.runtime.listSessions(admin.person_id)).toHaveLength(1); // only the admin's own
    expect((await list(admin))[0]).toMatchObject({
      status: "cancelled",
      person_id: admin.person_id,
    });
    expect(s.runtime.listAudit().find((e) => e.what === "pair_cancelled")?.detail).toMatchObject({
      status: "approved",
    });
  });

  it("a closed request stays as it is: rejected, expired and claimed answer 409", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const rejected = await askOk(s.app, await newNode());
    expect((await reject(admin, rejected.request_id)).status).toBe(204);
    const claimed = await askOk(s.app, await newNode());
    expect((await approve(admin, claimed.request_id, { person_id: admin.person_id })).status).toBe(
      200,
    );
    expect(await pollBody(s.app, claimed)).toMatchObject({ status: "approved" });
    const expired = await askOk(s.app, await newNode());
    s.clock.advance(24 * HOUR);

    for (const ticket of [rejected, claimed, expired]) {
      const res = await cancel(s.app, ticket);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "request_closed" });
    }
    expect(await pollBody(s.app, rejected)).toEqual({ status: "rejected" });
    expect(await pollBody(s.app, claimed)).toEqual({ status: "claimed" });
    expect(await pollBody(s.app, expired)).toEqual({ status: "expired" });
    expect(s.runtime.listAudit().some((e) => e.what === "pair_cancelled")).toBe(false);
  });

  it("needs the request's own poll token and a current client", async () => {
    const s = await server();
    const ticket = await askOk(s.app, await newNode());
    const other = await askOk(s.app, await newNode());
    const none = await s.app.request(`/api/pair/request/${ticket.request_id}`, {
      method: "DELETE",
    });
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: "unauthorized" });
    const wrong = await cancel(s.app, {
      request_id: ticket.request_id,
      poll_token: other.poll_token,
    });
    expect(wrong.status).toBe(404);
    expect((await cancel(s.app, { ...ticket, request_id: "not-an-id" })).status).toBe(404);
    const old = await cancel(s.app, ticket, { "X-Lkup-Client": "0.1.9" });
    expect(old.status).toBe(426);
    // none of that touched it
    expect(await pollBody(s.app, ticket)).toEqual({ status: "pending" });
    expect(await pollBody(s.app, other)).toEqual({ status: "pending" });
  });
});

describe("refusals (contracts §26, §10)", () => {
  it("refuses keys the server knows: bound, revoked, forgotten, and an id with another key", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);

    const bound = await ask(s.app, admin.node);
    expect(bound.status).toBe(403);
    expect(await bound.json()).toEqual({ error: "node_known" });

    const tom = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    expect(
      (await admin.fetch(`/api/admin/nodes/${tom.node.node_id}/revoke`, { method: "POST" })).status,
    ).toBe(200);
    const revoked = await ask(s.app, tom.node);
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual({ error: "node_revoked" });

    const ann = await pairClient(s, (await inviteFor(admin, "Ann", "operator")).code);
    expect(
      (await admin.fetch(`/api/admin/nodes/${ann.node.node_id}/forget`, { method: "POST" })).status,
    ).toBe(200);
    const forgotten = await ask(s.app, ann.node);
    expect(forgotten.status).toBe(403);
    expect(await forgotten.json()).toEqual({ error: "node_forgotten" });
    // the forgotten key under a fresh id
    const sameKey = new ClientNode({
      node_id: ulid(Date.now(), Math.random),
      keys: ann.node.keys,
      policies: serverPolicies().policies,
    });
    expect(await (await ask(s.app, sameKey)).json()).toEqual({ error: "node_forgotten" });
    // the bound admin key under a fresh id
    const adminKey = new ClientNode({
      node_id: ulid(Date.now(), Math.random),
      keys: admin.node.keys,
      policies: serverPolicies().policies,
    });
    expect(await (await ask(s.app, adminKey)).json()).toEqual({ error: "node_known" });
    // a known id with another key
    const other = await newNode();
    const mismatch = await s.app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        node: { ...nodeBody(other), node_id: admin.node.node_id },
        name: "Mallory",
      }),
    });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toEqual({ error: "node_key_mismatch" });

    expect((await list(admin)).filter((r) => r.status === "pending")).toEqual([]);
    const failed = s.runtime.listAudit().filter((e) => e.what === "pair_failed");
    expect(failed).toHaveLength(6);
    expect(failed.every((e) => e.detail?.method === "request")).toBe(true);
  });

  it("a device forgotten while it waits gets node_forgotten on its poll, and the approval stays", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();
    const ticket = await askOk(s.app, phone);
    expect((await approve(admin, ticket.request_id, { person_id: admin.person_id })).status).toBe(
      200,
    );
    // the key shows up as forgotten under another node before the device polls
    const tom = await inviteFor(admin, "Tom", "technician");
    const twin = new ClientNode({
      node_id: ulid(Date.now(), Math.random),
      keys: phone.keys,
      policies: serverPolicies().policies,
    });
    const paired = await s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: tom.code, node: nodeBody(twin) }),
    });
    expect(paired.status).toBe(200);
    expect(
      (await admin.fetch(`/api/admin/nodes/${twin.node_id}/forget`, { method: "POST" })).status,
    ).toBe(200);

    const res = await poll(s.app, ticket);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "node_forgotten" });
    expect((await list(admin)).find((r) => r.id === ticket.request_id)?.status).toBe("approved");
    expect(s.runtime.listNodes().some((n) => n.node_id === phone.node_id)).toBe(false);
  });

  it("validates the body: name 1–100, note ≤ 200, a well-formed node", async () => {
    const s = await server();
    const phone = await newNode();
    for (const extra of [
      { name: "" },
      { name: "   " },
      { name: 7 },
      { name: "x".repeat(101) },
      { note: "x".repeat(201) },
      { note: 5 },
    ]) {
      const res = await ask(s.app, phone, extra);
      expect(res.status, JSON.stringify(extra).slice(0, 40)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const badNode = await s.app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ node: { ...nodeBody(phone), kind: "server" }, name: "Tom" }),
    });
    expect(badNode.status).toBe(400);
    const longLabel = await s.app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ node: nodeBody(phone, "phone", "x".repeat(201)), name: "Tom" }),
    });
    expect(longLabel.status).toBe(400);
    const notJson = await s.app.request("/api/pair/request", { method: "POST", body: "nope" });
    expect(notJson.status).toBe(400);
    // the limits themselves are allowed
    const edge = await ask(s.app, phone, { name: "x".repeat(100), note: "y".repeat(200) });
    expect(edge.status).toBe(202);
    const noNote = await ask(s.app, await newNode(), { note: "   " });
    expect(noNote.status).toBe(202);
  });

  it("the poll needs the request's own token", async () => {
    const s = await server();
    const ticket = await askOk(s.app, await newNode());
    const other = await askOk(s.app, await newNode());
    const none = await s.app.request(`/api/pair/request/${ticket.request_id}`);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: "unauthorized" });
    const wrong = await poll(s.app, {
      request_id: ticket.request_id,
      poll_token: other.poll_token,
    });
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: "request_not_found" });
    const unknown = await poll(s.app, {
      request_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      poll_token: ticket.poll_token,
    });
    expect(unknown.status).toBe(404);
    // a session token is not a poll token
    const admin = await pairClient(s, FIRST_INVITE);
    const session = await poll(s.app, { request_id: ticket.request_id, poll_token: admin.token });
    expect(session.status).toBe(404);
  });

  it("limits requests to 5 per 10 minutes per peer address (429 + Retry-After)", async () => {
    const s = await server();
    const app = createApp({
      version: "0.1.0-test",
      schemaVersion: 1,
      instanceId: s.instanceId,
      epoch: () => s.runtime.epoch,
      fingerprint: FINGERPRINT,
      mode: "authority",
      web: null,
      sync: s.runtime,
      clientIp: (c) => c.req.header("x-test-ip") ?? null,
    });
    const from = async (ip: string, extra: Record<string, unknown> = {}) =>
      ask(app, await newNode(), extra, { "x-test-ip": ip });
    for (let i = 0; i < 4; i++) expect((await from("10.0.0.1")).status).toBe(202);
    // an invalid body counts too
    expect((await from("10.0.0.1", { name: "" })).status).toBe(400);
    const blocked = await from("10.0.0.1");
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "too_many_attempts", retry_after_s: 600 });
    expect(blocked.headers.get("Retry-After")).toBe("600");
    // another address is not affected
    expect((await from("10.0.0.2")).status).toBe(202);
    s.clock.advance(10 * 60 * 1000 + 1);
    const again = await from("10.0.0.1");
    expect(again.status).toBe(202);
    // the address is recorded with the request
    const admin = await pairClient(s, FIRST_INVITE);
    const rows = await list(admin);
    expect(rows[0]?.ip).toBe("10.0.0.1");
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(6);
  });

  it("refuses an old client (426) on both device endpoints, before anything else", async () => {
    const s = await server();
    const old = { "X-Lkup-Client": "0.1.9" };
    const asked = await ask(s.app, await newNode(), {}, old);
    expect(asked.status).toBe(426);
    expect(await asked.json()).toMatchObject({ error: "client_too_old" });
    const ticket = await askOk(s.app, await newNode());
    const polled = await poll(s.app, ticket, old);
    expect(polled.status).toBe(426);
  });

  it("the admin endpoints need an admin session", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const ticket = await askOk(s.app, await newNode());
    for (const [path, method] of [
      ["/api/admin/pair-requests", "GET"],
      [`/api/admin/pair-requests/${ticket.request_id}/approve`, "POST"],
      [`/api/admin/pair-requests/${ticket.request_id}/reject`, "POST"],
    ] as const) {
      const forbidden = await tech.fetch(path, {
        method,
        body: method === "POST" ? JSON.stringify({ person_id: tech.person_id }) : undefined,
      });
      expect(forbidden.status, `${method} ${path} as technician`).toBe(403);
      const anonymous = await s.app.request(path, { method });
      expect(anonymous.status, `${method} ${path} without a session`).toBe(401);
    }
    expect(await pollBody(s.app, ticket)).toEqual({ status: "pending" });
  });

  it("lists the last 20 decided requests after the pending ones", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    for (let i = 0; i < 22; i++) {
      const t = await askOk(s.app, await newNode(), { name: `Old ${i}` });
      s.clock.advance(1000);
      expect((await reject(admin, t.request_id)).status).toBe(204);
    }
    await askOk(s.app, await newNode(), { name: "Waiting" });
    const rows = await list(admin);
    expect(rows).toHaveLength(21);
    expect(rows[0]).toMatchObject({ name: "Waiting", status: "pending" });
    expect(rows[1]).toMatchObject({ name: "Old 21", status: "rejected" });
    expect(rows[20]).toMatchObject({ name: "Old 2", status: "rejected" });
  });
});

// ----- contracts §47: every admin is told about a pending device; a decision marks it read -----

/** The `device_pending` notices on the server, by recipient, oldest first. */
function deviceNotices(s: TestServer, personId?: string): EditableState[] {
  const out: EditableState[] = [];
  for (const st of s.runtime.authority.store.scan("notification")) {
    if (st.cls !== "editable" || st.fields.kind !== "device_pending") continue;
    if (personId === undefined || st.fields.person_id === personId) out.push(st);
  }
  return out.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
}

describe("device_pending notifications (contracts §47)", () => {
  it("tells every admin once — never a technician; a second hand-over writes nothing; approve marks them read", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const ann = await pairClient(s, (await inviteFor(admin, "Ann Admin", "admin", site)).code);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom Tech", "technician", site)).code);
    const phone = await newNode();

    const ticket = await askOk(s.app, phone);
    await s.runtime.notifier.idle();
    for (const a of [admin, ann]) {
      const [note, ...rest] = deviceNotices(s, a.person_id);
      expect(rest).toEqual([]);
      expect(note?.fields).toMatchObject({
        kind: "device_pending",
        entity: "pair_request",
        entity_id: ticket.request_id,
        params: { name: "Tom Tech", kind: "phone", ip: null },
        read_at: null,
      });
    }
    expect(deviceNotices(s, tech.person_id)).toEqual([]);
    // the recipient pulls it; the others do not
    const synced = await ann.sync();
    expect(
      synced.boot?.states.filter((st) => st.entity === "notification").map((st) => st.entity_id),
    ).toEqual(deviceNotices(s, ann.person_id).map((n) => n.entity_id));
    const techSync = await tech.sync();
    expect(techSync.boot?.states.filter((st) => st.entity === "notification")).toEqual([]);

    // handed over again (a retry): the derived ids are found, nothing is written twice
    const row = getPairRequest(s.runtime.db, ticket.request_id);
    expect(row).toBeDefined();
    if (row) await notifyPendingDevice(s.runtime, row);
    await s.runtime.notifier.idle();
    expect(deviceNotices(s)).toHaveLength(2);

    // approve: both notices read (an instance op each, behind the response)
    s.clock.advance(60_000);
    const approved = await approve(admin, ticket.request_id, { person_id: tech.person_id });
    expect(approved.status).toBe(200);
    await expect
      .poll(() => deviceNotices(s).map((n) => typeof n.fields.read_at))
      .toEqual(["number", "number"]);
    expect(deviceNotices(s)).toHaveLength(2);
  });

  it("reject marks the notice read; a new request from the same key replaces the old notice with a new one", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();

    const first = await askOk(s.app, phone);
    await s.runtime.notifier.idle();
    expect(deviceNotices(s, admin.person_id).map((n) => n.fields.read_at)).toEqual([null]);
    s.clock.advance(1000);
    expect((await reject(admin, first.request_id)).status).toBe(204);
    await expect
      .poll(() => deviceNotices(s, admin.person_id).map((n) => typeof n.fields.read_at))
      .toEqual(["number"]);

    // asking again: the old request is replaced; its notice is already read, the new one unread
    s.clock.advance(1000);
    const second = await askOk(s.app, phone);
    await s.runtime.notifier.idle();
    const notes = deviceNotices(s, admin.person_id);
    expect(notes.map((n) => [n.fields.entity_id, n.fields.read_at === null])).toEqual([
      [first.request_id, false],
      [second.request_id, true],
    ]);

    // a third request replaces the second: the second's notice is marked read
    s.clock.advance(1000);
    const third = await askOk(s.app, phone);
    await s.runtime.notifier.idle();
    await expect
      .poll(() =>
        deviceNotices(s, admin.person_id).map((n) => [
          n.fields.entity_id,
          n.fields.read_at === null,
        ]),
      )
      .toEqual([
        [first.request_id, false],
        [second.request_id, false],
        [third.request_id, true],
      ]);

    // the device cancels: read too
    expect((await cancel(s.app, third)).status).toBe(204);
    await expect
      .poll(() => deviceNotices(s, admin.person_id).every((n) => n.fields.read_at !== null))
      .toBe(true);
  });
});

describe("a claim that would re-bind a device (contracts §128.3)", () => {
  it("is refused with node_known once and ends the request: later polls see it expired, with no more refusals", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const phone = await newNode();
    const ticket = await askOk(s.app, phone);
    // The node is paired by someone else with an invite while the request waits…
    const tom = await inviteFor(admin, "Tom", "technician");
    const paired = await s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: tom.code, node: nodeBody(phone) }),
    });
    expect(paired.status).toBe(200);
    // …and the request is approved for another person: the claim would hand the device over without a proof.
    const mona = await inviteFor(admin, "Mona", "technician");
    expect((await approve(admin, ticket.request_id, { person_id: mona.person_id })).status).toBe(
      200,
    );

    const first = await poll(s.app, ticket);
    expect(first.status).toBe(403);
    expect(await first.json()).toEqual({ error: "node_known" });
    for (let i = 0; i < 2; i++) {
      expect(await pollBody(s.app, ticket)).toEqual({ status: "expired" });
    }
    // one refusal, not one per poll; the device is still Tom's; the list no longer shows it approved
    expect((await auditWhats(admin)).filter((w) => w === "pair_failed")).toHaveLength(1);
    expect(
      s.runtime.db.get<{ person_id: string }>("SELECT person_id FROM node WHERE id = $id", {
        id: phone.node_id,
      })?.person_id,
    ).toBe(tom.person_id);
    expect(
      s.runtime.db.get<{ status: string }>("SELECT status FROM pair_request WHERE id = $id", {
        id: ticket.request_id,
      })?.status,
    ).toBe("expired");
  });
});
