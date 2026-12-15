import { afterEach, describe, expect, it } from "vitest";
import type { InviteSummary } from "./admin-invites.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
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

async function listInvites(admin: TestClient, personId?: string): Promise<InviteSummary[]> {
  const query = personId ? `?person_id=${encodeURIComponent(personId)}` : "";
  const res = await admin.fetch(`/api/admin/invites${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { invites: InviteSummary[] }).invites;
}

describe("GET /api/admin/invites", () => {
  it("lists invites newest first with used and expired ones, filtered by person", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    s.clock.advance(1000);
    const tom = await inviteFor(admin, "Tom", "technician");
    s.clock.advance(1000);
    const short = await admin.fetch("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify({ person_id: tom.person_id, expires_in_s: 60 }),
    });
    expect(short.status).toBe(201);
    s.clock.advance(61_000);

    const all = await listInvites(admin);
    expect(all).toHaveLength(3);
    expect(all.map((i) => i.person_id)).toEqual([tom.person_id, tom.person_id, admin.person_id]);
    // newest first
    expect(all[0]?.created_at).toBeGreaterThan(all[1]?.created_at ?? 0);
    for (const invite of all) {
      expect(invite.id).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(invite).sort()).toEqual([
        "created_at",
        "expires_at",
        "id",
        "person_id",
        "used_at",
        "used_by_node",
      ]);
    }
    // the first-run invite was used by the admin's node
    const first = all.find((i) => i.person_id === admin.person_id);
    expect(first?.used_at).not.toBeNull();
    expect(first?.used_by_node).toBe(admin.node.node_id);
    // the 60 s invite is listed although it expired
    const expired = all.find((i) => i.expires_at <= s.clock.now());
    expect(expired?.person_id).toBe(tom.person_id);
    expect(expired?.used_at).toBeNull();

    const tomOnly = await listInvites(admin, tom.person_id);
    expect(tomOnly).toHaveLength(2);
    expect(tomOnly.every((i) => i.person_id === tom.person_id)).toBe(true);
    expect(await listInvites(admin, "01ARZ3NDEKTSV4RRFFQ69G5FAV")).toEqual([]);

    const empty = await admin.fetch("/api/admin/invites?person_id=");
    expect(empty.status).toBe(400);
  });
});

describe("DELETE /api/admin/invites/:id", () => {
  it("revokes an open invite, a used one too, and answers 404 for unknown ids", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await inviteFor(admin, "Tom", "technician");
    const [open] = await listInvites(admin, tom.person_id);
    expect(open).toBeDefined();

    const gone = await admin.fetch(`/api/admin/invites/${open?.id}`, { method: "DELETE" });
    expect(gone.status).toBe(204);
    expect(await listInvites(admin, tom.person_id)).toEqual([]);
    // the code no longer pairs
    const pair = await s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: tom.code,
        node: {
          node_id: admin.node.node_id,
          public_key: admin.node.keys.publicKeyB64,
          kind: "phone",
        },
      }),
    });
    expect(pair.status).toBe(403);
    expect(await pair.json()).toEqual({ error: "invite_invalid" });

    const again = await admin.fetch(`/api/admin/invites/${open?.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "invite_not_found" });
    const bogus = await admin.fetch("/api/admin/invites/not-a-hash", { method: "DELETE" });
    expect(bogus.status).toBe(404);

    // a used invite (the admin's own first invite) can be deleted: pairing already happened
    const [used] = await listInvites(admin, admin.person_id);
    expect(used?.used_at).not.toBeNull();
    const usedGone = await admin.fetch(`/api/admin/invites/${used?.id}`, { method: "DELETE" });
    expect(usedGone.status).toBe(204);
    expect((await admin.fetch("/api/session")).status).toBe(200);
  });

  it("refuses an old client before the session check (426, contracts §7)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const res = await admin.fetch("/api/admin/invites", { headers: { "X-Lkup-Client": "0.1.9" } });
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ error: "client_too_old" });
  });

  it("needs an admin session on both endpoints", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const [invite] = await listInvites(admin, tech.person_id);
    for (const [path, method] of [
      ["/api/admin/invites", "GET"],
      [`/api/admin/invites/${invite?.id}`, "DELETE"],
    ] as const) {
      const forbidden = await tech.fetch(path, { method });
      expect(forbidden.status, `${method} ${path} as technician`).toBe(403);
      const anonymous = await s.app.request(path, { method });
      expect(anonymous.status, `${method} ${path} without a session`).toBe(401);
    }
  });
});
