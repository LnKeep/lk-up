// Password sign-in, the person's own password, admin passwords and PINs, sessions, the audit log,
// snapshots, the server readout and the policy (plan 5.5; contracts "Password sign-in").
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readFilter } from "@lkup/schema";
import { ClientNode, generateKeyPair, ulid } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import type { AuditEvent } from "./audit.ts";
import { serverPolicies } from "./policies.ts";
import { RateLimiter } from "./ratelimit.ts";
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
async function server(opts: Parameters<typeof createTestServer>[0] = {}): Promise<TestServer> {
  const s = await createTestServer(opts);
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

async function newNode(): Promise<ClientNode> {
  return new ClientNode({
    node_id: ulid(Date.now(), Math.random),
    keys: await generateKeyPair(),
    policies: serverPolicies().policies,
  });
}

function signInBody(login: string, password: string, node: ClientNode, kind = "browser") {
  return {
    login,
    password,
    node: { node_id: node.node_id, public_key: node.keys.publicKeyB64, kind, label: "test" },
  };
}

/** Gives the seeded admin a password through the self endpoint (no current password yet). */
async function setOwnPassword(client: TestClient, password: string, current?: string) {
  return client.fetch("/api/session/password", {
    method: "POST",
    body: JSON.stringify({ new_password: password, current_password: current }),
  });
}

async function audit(admin: TestClient, limit?: number): Promise<AuditEvent[]> {
  const res = await admin.fetch(`/api/admin/audit${limit ? `?limit=${limit}` : ""}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { events: AuditEvent[] }).events;
}

describe("POST /api/session/password", () => {
  it("sets the first password without a current one, then requires it to change", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await setOwnPassword(admin, "short")).status).toBe(400);
    expect(await (await setOwnPassword(admin, "short")).json()).toEqual({
      error: "password_too_short",
      min_length: 8,
    });
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    const session = (await (await admin.fetch("/api/session")).json()) as Record<string, unknown>;
    expect(session.has_password).toBe(true);
    // the hash is scrypt and never leaves the server
    const row = s.runtime.db.get<{ password_hash: string }>(
      "SELECT password_hash FROM person_secret WHERE person_id = $id",
      { id: admin.person_id },
    );
    expect(row?.password_hash).toMatch(/^scrypt\$16384\$8\$1\$/);

    const noCurrent = await setOwnPassword(admin, "second password");
    expect(noCurrent.status).toBe(403);
    expect(await noCurrent.json()).toEqual({ error: "bad_credentials" });
    const wrong = await setOwnPassword(admin, "second password", "not it");
    expect(wrong.status).toBe(403);
    expect((await setOwnPassword(admin, "second password", "first password")).status).toBe(204);
    expect(
      (await admin.fetch("/api/session/password", { method: "POST", body: "nope" })).status,
    ).toBe(400);
  });

  it("is refused to operators (plan 5.5: passwords are technician and up)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const op = await pairClient(s, (await inviteFor(admin, "Olga", "operator")).code);
    const res = await setOwnPassword(op, "operator password");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "role_not_eligible" });
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    expect((await setOwnPassword(tech, "technician password")).status).toBe(204);
  });
});

describe("POST /api/sign-in", () => {
  it("opens the same session as /api/pair from email or name, case-insensitively", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    // give the admin an email through an ordinary op
    await admin.node.localWrite({
      entity: "person",
      entity_id: admin.person_id,
      kind: "update",
      payload: { email: "Admin@Plant.example" },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);

    const node = await newNode();
    const res = await s.app.request(
      "/api/sign-in",
      json(signInBody("admin@plant.example", "first password", node)),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      person_id: admin.person_id,
      role: "admin",
      site_ids: [mainSiteId(s)],
      node_id: node.node_id,
      instance_id: s.instanceId,
      epoch: s.runtime.epoch,
      fingerprint: FINGERPRINT,
      offline_limit_s: 72 * 3600,
    });
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = s.runtime.db.get<{ kind: string; person_id: string; label: string }>(
      "SELECT kind, person_id, label FROM node WHERE id = $id",
      { id: node.node_id },
    );
    expect(row).toEqual({ kind: "browser", person_id: admin.person_id, label: "test" });
    // the session works for the sync endpoints
    const client = clientFor(s, node, body as never);
    node.signIn(admin.person_id);
    expect((await client.fetch("/api/session")).status).toBe(200);
    expect((await client.sync()).boot?.states.length).toBeGreaterThan(0);

    // by name, any case, with the same node key again (re-bound, not re-registered)
    const again = await s.app.request(
      "/api/sign-in",
      json(signInBody(" ADMIN ", "first password", node)),
    );
    expect(again.status).toBe(200);
    // the server's own node, the signer (contracts §99.1) and the two of this person
    expect(s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM node")?.n).toBe(4);
  });

  it("answers 403 bad_credentials for an unknown login, a wrong password, an operator and an ambiguous name; 400 for a bad body", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    const node = await newNode();
    const wrong = await s.app.request("/api/sign-in", json(signInBody("Admin", "nope nope", node)));
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: "bad_credentials" });
    const unknown = await s.app.request(
      "/api/sign-in",
      json(signInBody("Nobody", "first password", node)),
    );
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toEqual({ error: "bad_credentials" });

    // an operator with a password set by hand in the table still cannot sign in
    const olga = await inviteFor(admin, "Olga", "operator");
    await s.runtime.setPassword(olga.person_id, "operator password");
    const op = await s.app.request(
      "/api/sign-in",
      json(signInBody("Olga", "operator password", node)),
    );
    expect(op.status).toBe(403);

    // two technicians called Tom: neither can sign in by name (email still works)
    const tom1 = await inviteFor(admin, "Tom", "technician");
    await inviteFor(admin, "tom", "technician");
    await s.runtime.setPassword(tom1.person_id, "tom password");
    const amb = await s.app.request("/api/sign-in", json(signInBody("TOM", "tom password", node)));
    expect(amb.status).toBe(403);

    for (const body of [
      {},
      { login: "Admin" },
      { login: "Admin", password: "x" },
      { login: 1, password: "x", node: { node_id: node.node_id, public_key: "k", kind: "phone" } },
      { login: "Admin", password: "x", node: { node_id: "x", public_key: "k", kind: "phone" } },
    ]) {
      const res = await s.app.request("/api/sign-in", json(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    // the same node gates as pairing
    expect(s.runtime.forgetNode(node.node_id)).toMatchObject({ error: "node_not_found" });
    expect(s.runtime.revokeNode(admin.node.node_id)).toBe(true);
    const revoked = await s.app.request(
      "/api/sign-in",
      json(signInBody("Admin", "first password", admin.node)),
    );
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual({ error: "node_revoked" });
  });

  it("limits failures to 5 per 5 minutes per login and per address (429), and audits everything", async () => {
    const s = await server();
    const limiter = new RateLimiter();
    // a fresh app over the same runtime, with the peer address read from a test header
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
      signInLimiter: limiter,
    });
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    const node = await newNode();
    const attempt = (login: string, password: string, ip: string) =>
      app.request("/api/sign-in", json(signInBody(login, password, node), { "x-test-ip": ip }));

    for (let i = 0; i < 5; i++) {
      expect((await attempt("Admin", "wrong", "10.0.0.1")).status).toBe(403);
    }
    const blocked = await attempt("Admin", "first password", "10.0.0.1");
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "too_many_attempts", retry_after_s: 300 });
    expect(blocked.headers.get("Retry-After")).toBe("300");
    // the address is blocked for other logins too, the login for other addresses
    expect((await attempt("Someone", "x", "10.0.0.1")).status).toBe(429);
    expect((await attempt("admin", "first password", "10.0.0.2")).status).toBe(429);
    // the window passes
    s.clock.advance(5 * 60 * 1000 + 1);
    const ok = await attempt("Admin", "first password", "10.0.0.1");
    expect(ok.status).toBe(200);
    // a success clears the login's failures: 5 more are needed to block again
    expect((await attempt("Admin", "wrong", "10.0.0.3")).status).toBe(403);
    expect((await attempt("Admin", "first password", "10.0.0.3")).status).toBe(200);

    const events = await audit(admin);
    const whats = events.map((e) => e.what);
    expect(whats.filter((w) => w === "sign_in_failed")).toHaveLength(6);
    expect(whats.filter((w) => w === "sign_in_rate_limited")).toHaveLength(3);
    expect(whats.filter((w) => w === "sign_in")).toHaveLength(2);
    const success = events.find((e) => e.what === "sign_in");
    expect(success).toMatchObject({
      who: admin.person_id,
      node: node.node_id,
      ip: "10.0.0.3",
      detail: { login: "Admin", method: "password" },
    });
    const failure = events.find((e) => e.what === "sign_in_failed");
    expect(failure?.detail).toEqual({ login: "Admin", reason: "wrong_password" });
    expect(failure?.who).toBeNull();
    // pairing, the password change and the first invite are in the log too, newest first
    expect(whats).toContain("pair");
    expect(whats).toContain("password_set");
    expect(events[0]?.at).toBeGreaterThanOrEqual(events[events.length - 1]?.at ?? 0);
    expect((await audit(admin, 2)).length).toBe(2);
    expect((await admin.fetch("/api/admin/audit?limit=0")).status).toBe(400);
    // no secret ever reaches the log: neither a hash nor a typed password
    const dump = JSON.stringify(events);
    expect(dump).not.toContain("scrypt$");
    expect(dump).not.toContain("first password");
    expect(dump).not.toContain('"wrong"');
  });
});

describe("admin passwords and PINs", () => {
  it("sets, resets and clears another person's password; PINs only for operators and technicians", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const olga = await inviteFor(admin, "Olga", "operator");
    const set = (id: string, body: unknown) =>
      admin.fetch(`/api/admin/people/${id}/password`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    expect((await set(tom.person_id, { new_password: "tom password" })).status).toBe(204);
    const node = await newNode();
    expect(
      (await s.app.request("/api/sign-in", json(signInBody("Tom", "tom password", node)))).status,
    ).toBe(200);
    // reset = a new password; the old one stops working
    expect((await set(tom.person_id, { new_password: "another one" })).status).toBe(204);
    expect(
      (await s.app.request("/api/sign-in", json(signInBody("Tom", "tom password", node)))).status,
    ).toBe(403);
    expect(
      (await s.app.request("/api/sign-in", json(signInBody("Tom", "another one", node)))).status,
    ).toBe(200);
    // clear
    expect(
      (await admin.fetch(`/api/admin/people/${tom.person_id}/password`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect(
      (await s.app.request("/api/sign-in", json(signInBody("Tom", "another one", node)))).status,
    ).toBe(403);
    // operators get no password, admins get no PIN
    const op = await set(olga.person_id, { new_password: "operator password" });
    expect(op.status).toBe(400);
    expect(await op.json()).toEqual({ error: "role_not_eligible" });
    expect((await set(tom.person_id, { new_password: "short" })).status).toBe(400);
    expect((await set("01ARZ3NDEKTSV4RRFFQ69G5FAV", { new_password: "long enough" })).status).toBe(
      404,
    );

    const pin = (id: string, body: unknown) =>
      admin.fetch(`/api/admin/people/${id}/pin`, { method: "POST", body: JSON.stringify(body) });
    expect((await pin(olga.person_id, { pin: "1234" })).status).toBe(204);
    expect((await pin(tom.person_id, { pin: "123456" })).status).toBe(204);
    expect((await pin(olga.person_id, { pin: "12" })).status).toBe(400);
    expect((await pin(olga.person_id, { pin: "abcd" })).status).toBe(400);
    const adminPin = await pin(admin.person_id, { pin: "1234" });
    expect(adminPin.status).toBe(400);
    expect(await adminPin.json()).toEqual({ error: "role_not_eligible" });
    expect(
      (await admin.fetch(`/api/admin/people/${olga.person_id}/pin`, { method: "DELETE" })).status,
    ).toBe(204);

    // the flags, never the hashes, show in the people list
    const people = (
      (await (await admin.fetch("/api/admin/people")).json()) as {
        people: Array<Record<string, unknown>>;
      }
    ).people;
    const tomRow = people.find((p) => p.person_id === tom.person_id);
    expect(tomRow).toMatchObject({ has_password: false, has_pin: true, email: null });
    expect(people.find((p) => p.person_id === olga.person_id)).toMatchObject({
      has_password: false,
      has_pin: false,
    });
    expect(JSON.stringify(people)).not.toContain("scrypt$");

    const whats = (await audit(admin)).map((e) => e.what);
    expect(whats).toEqual(
      expect.arrayContaining(["password_set", "password_cleared", "pin_set", "pin_cleared"]),
    );
  });

  it("operators and technicians cannot set anyone's password; anonymous is 401", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const tech = await pairClient(s, tom.code);
    const olga = await inviteFor(admin, "Olga", "operator");
    const op = await pairClient(s, olga.code);
    for (const client of [tech, op]) {
      for (const [path, method] of [
        [`/api/admin/people/${admin.person_id}/password`, "POST"],
        [`/api/admin/people/${admin.person_id}/password`, "DELETE"],
        [`/api/admin/people/${olga.person_id}/pin`, "POST"],
        ["/api/admin/sessions", "GET"],
        ["/api/admin/audit", "GET"],
        ["/api/admin/policy", "GET"],
        ["/api/admin/snapshots", "GET"],
      ] as const) {
        const res = await client.fetch(path, {
          method,
          body:
            method === "POST"
              ? JSON.stringify({ new_password: "x".repeat(10), pin: "1234" })
              : undefined,
        });
        expect(res.status, `${method} ${path} as ${client.role}`).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden" });
        const anonymous = await s.app.request(path, { method });
        expect(anonymous.status, `${method} ${path} anonymous`).toBe(401);
      }
    }
    expect(s.runtime.hasPassword(admin.person_id)).toBe(false);
  });
});

describe("sessions (plan 5.5)", () => {
  it("lists live sessions per person with the node's kind and label, marks the caller's, and revokes one", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE, "station", "Mac app");
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    const browser = await newNode();
    const signed = await s.app.request(
      "/api/sign-in",
      json(signInBody("Admin", "first password", browser)),
    );
    const { token } = (await signed.json()) as { token: string };
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);

    type Sess = {
      id: string;
      person_id: string;
      node_id: string;
      kind: string;
      label: string | null;
      current: boolean;
      expires_at: number;
    };
    const all = ((await (await admin.fetch("/api/admin/sessions")).json()) as { sessions: Sess[] })
      .sessions;
    expect(all).toHaveLength(3);
    const mine = all.filter((x) => x.person_id === admin.person_id);
    expect(mine.map((x) => [x.kind, x.label, x.current]).sort()).toEqual([
      ["browser", "test", false],
      ["station", "Mac app", true],
    ]);
    for (const x of all) {
      expect(Object.keys(x).sort()).toEqual([
        "created_at",
        "current",
        "expires_at",
        "id",
        "kind",
        "label",
        "last_seen_at",
        "node_id",
        "person_id",
      ]);
      expect(x.expires_at).toBe(s.clock.now() + 30 * 24 * 3600 * 1000);
    }
    const tomOnly = (
      (await (await admin.fetch(`/api/admin/sessions?person_id=${tech.person_id}`)).json()) as {
        sessions: Sess[];
      }
    ).sessions;
    expect(tomOnly).toHaveLength(1);
    expect((await admin.fetch("/api/admin/sessions?person_id=")).status).toBe(400);

    // revoke the browser session: its token stops working, the station's keeps working
    const browserSession = mine.find((x) => x.kind === "browser");
    const gone = await admin.fetch(`/api/admin/sessions/${browserSession?.id}`, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    const dead = await s.app.request("/api/session", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(dead.status).toBe(401);
    expect((await admin.fetch("/api/session")).status).toBe(200);
    expect(
      (await admin.fetch(`/api/admin/sessions/${browserSession?.id}`, { method: "DELETE" })).status,
    ).toBe(404);
    expect((await admin.fetch("/api/admin/sessions/nope", { method: "DELETE" })).status).toBe(404);
    const after = (
      (await (await admin.fetch("/api/admin/sessions")).json()) as { sessions: Sess[] }
    ).sessions;
    expect(after).toHaveLength(2);
    // expired sessions drop out of the list
    s.clock.advance(31 * 24 * 3600 * 1000);
    expect((await admin.fetch("/api/admin/sessions")).status).toBe(401);
    expect(s.runtime.listSessions()).toEqual([]);
    const whats = (await auditViaRuntime(s)).map((e) => e.what);
    expect(whats).toContain("session_revoked");
  });
});

describe("the audit file", () => {
  it("lives in audit.db, survives a reopen, and imports an older install's rows from lkup.db once", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect(existsSync(join(s.dir, "audit.db"))).toBe(true);
    const before = s.runtime.listAudit().map((e) => e.what);
    expect(before).toContain("pair");
    // an install from before the move: its audit rows sit only in lkup.db's `audit` table
    s.runtime.db.run(
      "INSERT INTO audit (id, at, who, what, node, ip, detail) VALUES ('01OLDAUDITROW0000000000000', 1, NULL, 'sign_in', NULL, '10.0.0.9', '{\"login\":\"old\"}')",
    );
    const reopened = await s.reopen();
    servers.push(reopened);
    // the file exists already: nothing is imported again, the history is intact
    expect(reopened.runtime.listAudit().map((e) => e.what)).toEqual(before);
    reopened.close();
    rmSync(join(s.dir, "audit.db"), { force: true });
    rmSync(join(s.dir, "audit.db-wal"), { force: true });
    rmSync(join(s.dir, "audit.db-shm"), { force: true });
    const upgraded = await s.reopen();
    servers.push(upgraded);
    const events = upgraded.runtime.listAudit();
    expect(events.find((e) => e.id === "01OLDAUDITROW0000000000000")).toMatchObject({
      what: "sign_in",
      ip: "10.0.0.9",
      detail: { login: "old" },
    });
    void admin;
  });
});

function auditViaRuntime(s: TestServer): Promise<AuditEvent[]> {
  return Promise.resolve(s.runtime.listAudit());
}

describe("snapshots, server readout, policy", () => {
  it("lists snapshots newest first with size and time, and reports the server", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const empty = (await (await admin.fetch("/api/admin/snapshots")).json()) as {
      dir: string;
      snapshots: unknown[];
    };
    expect(empty.dir).toBe(s.runtime.snapshotDir);
    expect(empty.snapshots).toEqual([]);
    const first = (await (await admin.fetch("/api/admin/snapshot", { method: "POST" })).json()) as {
      file: string;
    };
    s.clock.advance(1000);
    const second = (await (
      await admin.fetch("/api/admin/snapshot", { method: "POST" })
    ).json()) as { file: string };
    const list = (await (await admin.fetch("/api/admin/snapshots")).json()) as {
      snapshots: Array<{ name: string; file: string; size: number; created_at: number }>;
    };
    expect(list.snapshots.map((x) => x.file)).toEqual([second.file, first.file]);
    expect(list.snapshots[0]?.name).toMatch(/\.db$/);
    expect(list.snapshots[0]?.size).toBeGreaterThan(0);
    expect(list.snapshots[0]?.created_at).toBeGreaterThan(0);
    expect((await audit(admin)).filter((e) => e.what === "snapshot")).toHaveLength(2);
    // a restore by name works from the list and lands in the audit; the audit lives in its own
    // file, so the rows written after that snapshot (both snapshots) survive the swap of lkup.db
    const restored = await admin.fetch("/api/admin/restore", {
      method: "POST",
      body: JSON.stringify({ file: list.snapshots[1]?.name, journal: true }),
    });
    expect(restored.status).toBe(200);
    const whats = (await audit(admin)).map((e) => e.what);
    expect(whats[0]).toBe("restore");
    expect(whats.filter((w) => w === "snapshot")).toHaveLength(2);

    // GET /api/admin/server needs the serverInfo of serve.ts; the testkit app has none
    expect((await admin.fetch("/api/admin/server")).status).toBe(404);
    const app = createApp({
      version: "0.9.9-test",
      schemaVersion: 1,
      instanceId: s.instanceId,
      epoch: () => s.runtime.epoch,
      fingerprint: FINGERPRINT,
      mode: "authority",
      web: null,
      sync: s.runtime,
      serverInfo: {
        dataDir: s.dir,
        san: [
          { type: "dns", value: "plant-mac.local" },
          { type: "ip", value: "127.0.0.1" },
          { type: "ip", value: "192.168.1.20" },
        ],
        port: 8420,
        host: "0.0.0.0",
        retentionDays: 90,
      },
    });
    const info = await app.request("/api/admin/server", { headers: admin.headers() });
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({
      version: "0.9.9-test",
      instance_id: s.instanceId,
      epoch: s.runtime.epoch,
      fingerprint: FINGERPRINT,
      mode: "authority",
      port: 8420,
      addresses: [
        "https://192.168.1.20:8420/",
        "https://plant-mac.local:8420/",
        "https://127.0.0.1:8420/",
      ],
      data_dir: s.dir,
      snapshot_dir: s.runtime.snapshotDir,
      retention_days: 90,
      min_client_version: "0.2.0",
      offline_limit_s: 72 * 3600,
      // contracts §32: the testkit server has no automatic address and the org sets none
      link_url: null,
      link_url_automatic: null,
    });
    const policy = (await (await admin.fetch("/api/admin/policy")).json()) as Record<
      string,
      unknown
    >;
    expect(policy).toEqual({
      min_password_length: 8,
      max_password_length: 200,
      pin_digits: [4, 6],
      session_ttl_s: 30 * 24 * 3600,
      invite_ttl_s: 24 * 3600,
      invite_max_ttl_s: 30 * 24 * 3600,
      sign_in_attempts: 5,
      sign_in_window_s: 300,
      offline_limit_s: 72 * 3600,
      audit_limit: 200,
    });
  });
});

describe("person_secret and audit never leave the server", () => {
  it("readFilter answers none for every role and the bootstrap carries no hash", async () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      const actor = {
        person_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role,
        site_ids: ["01ARZ3NDEKTSV4RRFFQ69G5FAW"],
      };
      expect(readFilter(actor, "person_secret")).toEqual({ kind: "none" });
      expect(readFilter(actor, "audit")).toEqual({ kind: "none" });
      expect(readFilter(actor, "session")).toEqual({ kind: "none" });
    }
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await setOwnPassword(admin, "first password")).status).toBe(204);
    const boot = await admin.fetch("/sync/bootstrap");
    const text = await boot.text();
    expect(boot.status).toBe(200);
    expect(text).not.toContain("scrypt$");
    expect(text).not.toContain("person_secret");
    expect(text).not.toContain('"audit"');
    const pull = await (await admin.fetch("/sync/pull?since=0&cursor=0")).text();
    expect(pull).not.toContain("scrypt$");
  });
});
