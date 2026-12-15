// Contracts §99: the server signer node and the contractor's link to one work order, end to end
// through `app.request()`. The signer exists once and survives a restart; nobody pairs on it or
// revokes it. A manager at the work order's site makes, lists and revokes links (everyone else is
// refused, an operator before any lookup); the token is answered once and never stored. The
// contractor's page sees that work order only, starts it, answers, comments, adds photos and marks
// it done — each write an op of the signer node for the contractor person, judged by the matrix.
// A revoked or expired link answers 404 everywhere and the signer's ops for it are refused; the
// rate limits and the audit rows; a restore replays the contractor's ops without telling anyone.

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRACTOR_LINK_INACTIVE, linkTokenHash } from "./contractor-links.ts";
import { type ContractorView, registerContractorRoutes } from "./contractor-routes.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  PNG_1X1,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 2, 15, 0, 0);
const DAY = 86_400_000;

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

function create(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "create",
    payload: { created_at: at, updated_at: at, ...payload },
  };
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

const CHECKLIST = {
  version: 1,
  items: [
    { id: "i1", label: "Breaker off", kind: "pass_fail", required: true },
    { id: "i2", label: "What did you find", kind: "text" },
    { id: "i3", label: "Current", kind: "number", unit: "A", min: 0, max: 20 },
    { id: "i4", label: "Photo of the panel", kind: "photo" },
    { id: "i5", label: "Why did it fail", kind: "text", show_if: { item: "i1", answer: "fail" } },
    { id: "i6", label: "Signed off", kind: "signature" },
  ],
};

interface World {
  s: TestServer;
  admin: TestClient;
  manager: TestClient;
  tech: TestClient;
  operator: TestClient;
  site: string;
  siteB: string;
  wo: string;
  other: string;
  otherPhoto: string;
  vendor: string;
}

async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteB = create(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteB]);
  const m = await inviteFor(admin, "Mia Manager", "manager", site);
  const t = await inviteFor(admin, "Tom Tech", "technician", site);
  const o = await inviteFor(admin, "Olga Operator", "operator", site);
  const manager = await pairClient(s, m.code, "browser", "mia");
  const tech = await pairClient(s, t.code, "phone", "tom");
  const operator = await pairClient(s, o.code, "phone", "olga");
  const now = s.clock.now();
  const asset = create("asset", { site_id: site, name: "Panel 3" }, now);
  const vendor = create("vendor", { site_id: site, name: "Acme Electric" }, now + 1);
  const wo = create(
    "work_order",
    {
      site_id: site,
      asset_id: asset.entity_id,
      title: "Replace the contactor",
      description: "Line 2 panel trips.",
      type: "corrective",
      status: "open",
      priority: "high",
      assignee_id: t.person_id,
      checklist_snapshot: CHECKLIST,
    },
    now + 2,
  );
  const other = create(
    "work_order",
    { site_id: site, title: "Other job", type: "corrective", status: "open" },
    now + 3,
  );
  await seed(s, [asset, vendor, wo, other]);
  // A photo on the other work order (a technician's), and a comment of the technician on ours.
  const otherPhoto = "e".repeat(64);
  await seed(s, [
    {
      entity: "attachment_link",
      entity_id: ulid(now + 4),
      kind: "append",
      payload: {
        blob_sha: otherPhoto,
        entity: "work_order",
        entity_id: other.entity_id,
        kind: "photo",
        by: t.person_id,
        at: now + 4,
      },
    },
    {
      entity: "comment",
      entity_id: ulid(now + 5),
      kind: "append",
      payload: {
        entity: "work_order",
        entity_id: wo.entity_id,
        body: "Internal: the breaker is cheap junk",
        by: t.person_id,
        at: now + 5,
      },
    },
  ]);
  return {
    s,
    admin,
    manager,
    tech,
    operator,
    site,
    siteB: siteB.entity_id,
    wo: wo.entity_id,
    other: other.entity_id,
    otherPhoto,
    vendor: vendor.entity_id,
  };
}

interface Made {
  id: string;
  token: string;
  path: string;
  url: string | null;
  expires_at: number;
  person_id: string;
}

async function makeLink(
  client: TestClient,
  wo: string,
  body: Record<string, unknown>,
): Promise<{ status: number; made: Made | null; error: string | null }> {
  const res = await client.fetch(`/api/work-orders/${wo}/contractor-links`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Made & { error?: string };
  return { status: res.status, made: res.status === 201 ? json : null, error: json.error ?? null };
}

function pub(s: TestServer, token: string, path = "", init: RequestInit = {}) {
  return s.app.request(`/api/contractor/${token}${path}`, init);
}

function post(s: TestServer, token: string, path: string, body: Record<string, unknown> = {}) {
  return pub(s, token, path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function view(s: TestServer, token: string): Promise<ContractorView> {
  const res = await pub(s, token);
  expect(res.status).toBe(200);
  return (await res.json()) as ContractorView;
}

function photoForm(names: string[], extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  for (const n of names) {
    // a real PNG (contracts §130: the type is read from the bytes); the name after it keeps the shas apart
    const bytes = new Uint8Array([...PNG_1X1, ...new TextEncoder().encode(n)]);
    form.append("photo", new File([bytes], `${n}.png`, { type: "image/png" }));
  }
  return form;
}

function auditOf(s: TestServer, what: string) {
  return s.runtime.listAudit(1000).filter((e) => e.what === what);
}

describe("the signer node (contracts §99.1)", () => {
  it("exists once, keeps its id over a restart, and nobody pairs on it, revokes or forgets it", async () => {
    const w = await world();
    const { s } = w;
    const signer = s.runtime.signerNodeId;
    expect(signer).not.toBeNull();
    const rows = s.runtime.db.all<{ id: string; kind: string; person_id: string | null }>(
      "SELECT id, kind, person_id FROM node WHERE kind = 'signer'",
    );
    expect(rows).toEqual([{ id: signer, kind: "signer", person_id: null }]);
    const key = s.runtime.db.all<{ node_id: string }>("SELECT node_id FROM signer_key");
    expect(key).toEqual([{ node_id: signer }]);
    // the admin's node list names it, without any key material
    const nodes = await w.admin.fetch("/api/admin/nodes");
    const listed = JSON.stringify(await nodes.json());
    expect(listed).toContain(signer ?? "x");
    expect(listed).not.toContain("private");
    for (const path of ["revoke", "forget"]) {
      const res = await w.admin.fetch(`/api/admin/nodes/${signer}/${path}`, { method: "POST" });
      expect(res.status, path).toBe(404);
    }
    const station = await w.admin.fetch(`/api/admin/nodes/${signer}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: w.site }),
    });
    expect(station.status).toBe(404);
    // its public key is no secret: pairing with it is still refused
    const pk = s.runtime.db.get<{ public_key: string }>(
      "SELECT public_key FROM node WHERE id = $id",
      {
        id: signer ?? "",
      },
    )?.public_key;
    const invite = await inviteFor(w.admin, "Eve", "technician", w.site);
    const pair = await s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: invite.code,
        node: { node_id: signer, public_key: pk, kind: "phone", label: "x" },
      }),
    });
    expect(pair.status).toBe(403);
    expect(((await pair.json()) as { error: string }).error).toBe("node_reserved");
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.signerNodeId).toBe(signer);
  });

  it("acts for nobody without a live link — the system actor neither", async () => {
    const w = await world();
    const res = await w.s.runtime.signerOps("00000000000000000000000000", [
      {
        entity: "comment",
        entity_id: ulid(w.s.clock.now()),
        kind: "append",
        payload: { entity: "work_order", entity_id: w.wo, body: "forged" },
      },
    ]);
    expect(res.rejected.map((r) => r.reason)).toEqual([CONTRACTOR_LINK_INACTIVE]);
    const asTech = await w.s.runtime.signerOps(w.tech.person_id, [
      {
        entity: "comment",
        entity_id: ulid(w.s.clock.now()),
        kind: "append",
        payload: { entity: "work_order", entity_id: w.wo, body: "forged" },
      },
    ]);
    expect(asTech.rejected.map((r) => r.reason)).toEqual([CONTRACTOR_LINK_INACTIVE]);
  });
});

describe("making, listing and revoking links (contracts §99.4)", () => {
  it("a manager makes a link for a vendor or a name; the token is answered once; nobody below manager", async () => {
    const w = await world();
    const { s } = w;
    const byVendor = await makeLink(w.manager, w.wo, { vendor_id: w.vendor, expires_days: 3 });
    expect(byVendor.status).toBe(201);
    const made = byVendor.made as Made;
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.path).toBe(`/c/${made.token}`);
    expect(made.expires_at).toBe(s.clock.now() + 3 * DAY);
    // the contractor person: the vendor's name, of the work order's site, no membership
    const person = s.runtime.authority.store.get("person", made.person_id);
    expect(person?.fields).toMatchObject({
      name: "Acme Electric",
      kind: "contractor",
      contractor_site_id: w.site,
    });
    expect(
      [...s.runtime.authority.store.scan("membership")].some(
        (m) => m.fields.person_id === made.person_id,
      ),
    ).toBe(false);
    // never stored: only the hash is in the table
    const row = s.runtime.db.get<{ token_hash: string }>(
      "SELECT token_hash FROM contractor_link WHERE id = $id",
      { id: made.id },
    );
    expect(row?.token_hash).toBe(linkTokenHash(made.token));
    expect(JSON.stringify(s.runtime.db.all("SELECT * FROM contractor_link"))).not.toContain(
      made.token,
    );
    // a free name, the default seven days
    const byName = await makeLink(w.manager, w.wo, { name: "  Bob's Wiring  " });
    expect(byName.status).toBe(201);
    expect(byName.made?.expires_at).toBe(s.clock.now() + 7 * DAY);
    // the list: newest first, no token anywhere
    const listed = await w.manager.fetch(`/api/work-orders/${w.wo}/contractor-links`);
    const body = (await listed.json()) as { links: Array<{ name: string; live: boolean }> };
    expect(body.links.map((l) => l.name)).toEqual(["Bob's Wiring", "Acme Electric"]);
    expect(body.links.every((l) => l.live)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(made.token);
    // refusals
    expect((await makeLink(w.manager, w.wo, { name: "" })).status).toBe(400);
    expect((await makeLink(w.manager, w.wo, { name: "x".repeat(121) })).status).toBe(400);
    expect((await makeLink(w.manager, w.wo, { name: "X", expires_days: 2 })).status).toBe(400);
    expect((await makeLink(w.manager, w.wo, { vendor_id: ulid() })).error).toBe("vendor_not_found");
    expect((await makeLink(w.manager, ulid(), { name: "X" })).status).toBe(404);
    // the technician and the operator: 403 (the operator before any lookup, a made-up id too)
    expect((await makeLink(w.tech, w.wo, { name: "X" })).status).toBe(403);
    expect((await makeLink(w.operator, ulid(), { name: "X" })).status).toBe(403);
    expect((await w.operator.fetch(`/api/work-orders/${w.wo}/contractor-links`)).status).toBe(403);
    expect(
      (await w.operator.fetch(`/api/contractor-links/${made.id}`, { method: "DELETE" })).status,
    ).toBe(403);
    // the audit
    const created = auditOf(s, "contractor_link_created");
    expect(created).toHaveLength(2);
    expect(created.map((e) => e.who)).toEqual([w.manager.person_id, w.manager.person_id]);
    expect(JSON.stringify(created)).not.toContain(made.token);
  });

  it("at most five live links per work order; none on a finished one; a manager of another site gets 404", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) {
      expect((await makeLink(w.manager, w.wo, { name: `C${i}` })).status).toBe(201);
    }
    expect((await makeLink(w.manager, w.wo, { name: "C6" })).error).toBe("too_many_links");
    await w.s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: w.other,
        kind: "update",
        payload: { status: "in_progress", updated_at: w.s.clock.now() },
      },
    ]);
    await w.s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: w.other,
        kind: "update",
        payload: { status: "done", updated_at: w.s.clock.now() + 1 },
      },
    ]);
    expect((await makeLink(w.manager, w.other, { name: "Late" })).error).toBe("work_order_closed");
    const b = await inviteFor(w.admin, "Ben B", "manager", w.siteB);
    const managerB = await pairClient(w.s, b.code, "browser", "ben");
    expect((await makeLink(managerB, w.wo, { name: "X" })).status).toBe(404);
  });
});

describe("the contractor's page (contracts §99.5)", () => {
  it("sees that work order only: no names, no other comment, no other work order's file", async () => {
    const w = await world();
    const { made } = await makeLink(w.manager, w.wo, { vendor_id: w.vendor });
    const token = (made as Made).token;
    const v = await view(w.s, token);
    expect(v.work_order).toMatchObject({
      title: "Replace the contactor",
      status: "open",
      priority: "high",
      description: "Line 2 panel trips.",
      round: false,
    });
    expect(v.work_order.asset?.name).toBe("Panel 3");
    expect(v.link.name).toBe("Acme Electric");
    expect(v.comments).toEqual([]);
    expect(v.can).toEqual({ start: true, done: false, comment: true, photo: true, answer: true });
    const text = JSON.stringify(v);
    expect(text).not.toContain("cheap junk");
    expect(text).not.toContain("Tom Tech");
    expect(text).not.toContain(w.tech.person_id);
    expect(text).not.toContain("Other job");
    // the conditional item is hidden until its pass/fail answer is a Fail
    expect(v.checklist?.items.find((i) => i.id === "i5")?.visible).toBe(false);
    // another work order's photo: 404
    expect((await pub(w.s, token, `/files/${w.otherPhoto}`)).status).toBe(404);
    expect((await pub(w.s, token, `/files/${"0".repeat(64)}`)).status).toBe(404);
    // the first view is audited once
    await view(w.s, token);
    expect(auditOf(w.s, "contractor_link_opened")).toHaveLength(1);
  });

  it("starts, answers, comments, adds photos and marks done — ops of the signer for the contractor", async () => {
    const w = await world();
    const { s } = w;
    const { made } = await makeLink(w.manager, w.wo, { name: "Acme Electric" });
    const { token, person_id } = made as Made;
    // an answer on an open work order starts it (contracts §60.1)
    expect((await post(s, token, "/answers", { item_id: "i1", pass: false })).status).toBe(200);
    let v = await view(s, token);
    expect(v.work_order.status).toBe("in_progress");
    expect(v.checklist?.items.find((i) => i.id === "i5")?.visible).toBe(true);
    expect((await post(s, token, "/start")).status).toBe(409);
    expect((await post(s, token, "/answers", { item_id: "i3", value: "12,5" })).status).toBe(200);
    expect(
      (await post(s, token, "/answers", { item_id: "i2", text: "Worn contacts" })).status,
    ).toBe(200);
    // a signature, an unknown item, a hidden one, a wrong value: 400
    expect((await post(s, token, "/answers", { item_id: "i6", text: "x" })).status).toBe(400);
    expect((await post(s, token, "/answers", { item_id: "nope", pass: true })).status).toBe(400);
    expect((await post(s, token, "/answers", { item_id: "i3", value: "abc" })).status).toBe(400);
    // a photo answer: the blob, the work order's attachment and the answer
    const answerPhoto = await pub(s, token, "/answers", {
      method: "POST",
      body: photoForm(["panel"], { item_id: "i4" }),
    });
    expect(answerPhoto.status).toBe(200);
    const comment = await post(s, token, "/comments", { body: "On site, replacing it now." });
    expect(comment.status).toBe(200);
    const photos = await pub(s, token, "/photos", {
      method: "POST",
      body: photoForm(["before", "after"]),
    });
    expect(photos.status).toBe(200);
    const svg = new FormData();
    svg.append("photo", new File(["<svg/>"], "x.svg", { type: "image/svg+xml" }));
    expect((await pub(s, token, "/photos", { method: "POST", body: svg })).status).toBe(400);
    expect((await post(s, token, "/done", { cause: "Contacts worn out" })).status).toBe(200);
    v = await view(s, token);
    expect(v.work_order.status).toBe("done");
    expect(v.comments.map((c) => c.body)).toEqual(["On site, replacing it now."]);
    expect(v.photos).toHaveLength(3);
    expect(v.can).toEqual({
      start: false,
      done: false,
      comment: false,
      photo: false,
      answer: false,
    });
    // the photo is served, with no-store
    const file = await pub(s, token, `/files/${v.photos[0]?.sha}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("Cache-Control")).toBe("no-store");
    expect(file.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // after Done the page is read-only
    expect((await post(s, token, "/comments", { body: "one more" })).status).toBe(409);
    // every op the page made: the signer node, the contractor person, accepted
    const ops = s.runtime.db.all<{ node_id: string; actor_id: string; result: string }>(
      "SELECT node_id, actor_id, result FROM ops WHERE actor_id = $p",
      { p: person_id },
    );
    expect(ops.length).toBeGreaterThanOrEqual(10);
    for (const op of ops) {
      expect(op.node_id).toBe(s.runtime.signerNodeId);
      expect(JSON.parse(op.result).status).toBe("accepted");
    }
    const wo = s.runtime.authority.store.get("work_order", w.wo);
    expect(wo?.fields).toMatchObject({
      status: "done",
      closed_by: person_id,
      cause: "Contacts worn out",
    });
    // the audit: one row per write, refused ones too
    const used = auditOf(s, "contractor_link_used").map((e) => e.detail?.action);
    expect(used.filter((a) => a === "answer")).toHaveLength(4);
    expect(used).toContain("done");
    expect(used).toContain("comment");
    expect(used).toContain("photo");
    // the assignee was told of the contractor's comment, by the contractor's name
    const told = [...s.runtime.authority.store.scan("notification")].filter(
      (n) => n.fields.person_id === w.tech.person_id && n.fields.kind === "wo_comment",
    );
    expect(told).toHaveLength(1);
  });

  it("refused writes come back with the authority's reason", async () => {
    const w = await world();
    const { s } = w;
    const { made } = await makeLink(w.manager, w.wo, { name: "Acme" });
    const token = (made as Made).token;
    expect((await post(s, token, "/start")).status).toBe(200);
    // the required pass/fail item is unanswered: Done is refused by the authority
    const done = await post(s, token, "/done");
    expect(done.status).toBe(409);
    expect(((await done.json()) as { error: string; reason: string }).error).toBe("refused");
    const refused = auditOf(s, "contractor_link_used").find((e) => e.detail?.reason);
    expect(refused?.detail?.action).toBe("done");
  });
});

describe("revoke, expiry and rate limits (contracts §99.4, §99.6)", () => {
  it("a revoked or expired link answers 404 everywhere, and the signer's ops for it are refused", async () => {
    const w = await world();
    const { s } = w;
    const one = (await makeLink(w.manager, w.wo, { name: "One", expires_days: 1 })).made as Made;
    const two = (await makeLink(w.manager, w.wo, { name: "Two", expires_days: 3 })).made as Made;
    expect((await pub(s, one.token)).status).toBe(200);
    const revoked = await w.manager.fetch(`/api/contractor-links/${one.id}`, { method: "DELETE" });
    expect(revoked.status).toBe(204);
    expect(
      (await w.manager.fetch(`/api/contractor-links/${one.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(auditOf(s, "contractor_link_revoked")).toHaveLength(1);
    for (const [path, init] of [
      ["", {}],
      ["/start", { method: "POST" }],
      ["/comments", { method: "POST", body: "{}" }],
    ] as const) {
      const res = await pub(s, one.token, path, init);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "link_inactive" });
    }
    const late = await s.runtime.signerOps(one.person_id, [
      {
        entity: "comment",
        entity_id: ulid(s.clock.now()),
        kind: "append",
        payload: { entity: "work_order", entity_id: w.wo, body: "after the revoke" },
      },
    ]);
    expect(late.rejected.map((r) => r.reason)).toEqual([CONTRACTOR_LINK_INACTIVE]);
    // the other link still works, until its end
    expect((await pub(s, two.token)).status).toBe(200);
    s.clock.advance(3 * DAY);
    expect((await pub(s, two.token)).status).toBe(404);
    const reasons = auditOf(s, "contractor_link_refused").map((e) => e.detail?.reason);
    expect(reasons).toContain("revoked");
    expect(reasons).toContain("expired");
    // an unknown token looks the same
    expect((await pub(s, "A".repeat(43))).status).toBe(404);
    expect((await pub(s, "short")).status).toBe(404);
    // the list says ended
    const listed = (await (
      await w.manager.fetch(`/api/work-orders/${w.wo}/contractor-links`)
    ).json()) as { links: Array<{ live: boolean }> };
    expect(listed.links.map((l) => l.live)).toEqual([false, false]);
  });

  it("20 inactive tokens from an address block it; 60 writes a link in 10 minutes", async () => {
    const w = await world();
    const { s } = w;
    const { made } = await makeLink(w.manager, w.wo, { name: "Acme" });
    const token = (made as Made).token;
    for (let i = 0; i < 20; i++) expect((await pub(s, "B".repeat(43))).status).toBe(404);
    const blocked = await pub(s, token);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    s.clock.advance(10 * 60 * 1000 + 1);
    expect((await pub(s, token)).status).toBe(200);
    // the per-link write limit, with a small limiter on a second app over the same runtime
    const { Hono } = await import("hono");
    const app = new Hono();
    registerContractorRoutes(app, s.runtime, {
      writes: new RateLimiter({ attempts: 2, windowMs: 60_000 }),
    });
    const hit = (body: string) =>
      app.request(`/api/contractor/${token}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    expect((await hit("a")).status).toBe(200);
    expect((await hit("b")).status).toBe(200);
    expect((await hit("c")).status).toBe(429);
    expect(auditOf(s, "contractor_link_rate_limited").length).toBeGreaterThanOrEqual(2);
  });
});

describe("recovery (contracts §99, plan 5.2)", () => {
  it("a restore replays the contractor's ops and tells nobody again", async () => {
    const w = await world();
    const { s } = w;
    const { made } = await makeLink(w.manager, w.wo, { name: "Acme" });
    const token = (made as Made).token;
    const snapshot = s.runtime.snapshot();
    s.clock.advance(1000);
    expect((await post(s, token, "/comments", { body: "Parts ordered" })).status).toBe(200);
    await s.runtime.notifier.idle();
    const told = () =>
      [...s.runtime.authority.store.scan("notification")].filter(
        (n) => n.fields.person_id === w.tech.person_id && n.fields.kind === "wo_comment",
      ).length;
    expect(told()).toBe(1);
    const used = auditOf(s, "contractor_link_used").length;
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(told()).toBe(1);
    expect(auditOf(s, "contractor_link_used")).toHaveLength(used);
    // the comment is back, and the link (made before the snapshot) still works
    const v = await view(s, token);
    expect(v.comments.map((c) => c.body)).toEqual(["Parts ordered"]);
    expect(s.runtime.signerNodeId).toBe(
      s.runtime.db.get<{ node_id: string }>("SELECT node_id FROM signer_key")?.node_id,
    );
  });
});
