// Contracts §68: the viewer role and per-site roles on the server — the session carries the role
// of each site, and the site-specific routes decide by the role at the record's site: the work
// order sheet and the zip (a read: technicians and viewers), the poster (the site's manager),
// restricted documents (a technician or a manager of the document's site with a grant), the
// reliability figures (where the role reads), "Seen it too" (not a viewer) and the site's leads.

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { siteLeads } from "./notify-rules.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 1, 15, 0, 0);
const H = 3600_000;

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

interface World {
  s: TestServer;
  admin: TestClient;
  /** Manager on A, operator on B. */
  mo: TestClient;
  /** Viewer on A, technician on B. */
  vt: TestClient;
  /** Viewer on A only. */
  viewer: TestClient;
  viewerId: string;
  a: string;
  b: string;
  woA: string;
  woB: string;
  woBMine: string;
  assetA: string;
}

async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const a = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteB = create(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteB]);
  const b = siteB.entity_id;
  const moInvite = await inviteFor(admin, "Mo Mixed", "manager", a);
  const vtInvite = await inviteFor(admin, "Vera Viewer", "viewer", a);
  const viewerInvite = await inviteFor(admin, "Val Viewer", "viewer", a);
  await seed(s, [
    create("membership", { person_id: moInvite.person_id, site_id: b, role: "operator" }, T0 + 1),
    create("membership", { person_id: vtInvite.person_id, site_id: b, role: "technician" }, T0 + 2),
  ]);
  const mo = await pairClient(s, moInvite.code, "phone", "mo phone");
  const vt = await pairClient(s, vtInvite.code, "phone", "vera phone");
  const viewer = await pairClient(s, viewerInvite.code, "browser", "val browser");
  const t = s.clock.now();
  const assetA = create("asset", { site_id: a, name: "Filler", code: "A-1" }, t);
  const woA = create("work_order", { site_id: a, title: "A job", priority: "low" }, t + 1);
  const woB = create("work_order", { site_id: b, title: "B job", priority: "low" }, t + 2);
  const woBMine = create(
    "work_order",
    { site_id: b, title: "B job of Mo", priority: "low", assignee_id: moInvite.person_id },
    t + 3,
  );
  await seed(s, [assetA, woA, woB, woBMine]);
  return {
    s,
    admin,
    mo,
    vt,
    viewer,
    viewerId: viewerInvite.person_id,
    a,
    b,
    woA: woA.entity_id,
    woB: woB.entity_id,
    woBMine: woBMine.entity_id,
    assetA: assetA.entity_id,
  };
}

describe("the session carries the role of each site (contracts §68.2)", () => {
  it("GET /api/session: the highest role and site_roles", async () => {
    const w = await world();
    const res = await w.mo.fetch("/api/session");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.role).toBe("manager");
    expect(body.site_roles).toEqual({ [w.a]: "manager", [w.b]: "operator" });
    const v = (await (await w.viewer.fetch("/api/session")).json()) as Record<string, unknown>;
    expect(v.role).toBe("viewer");
    expect(v.site_roles).toEqual({ [w.a]: "viewer" });
  });
});

describe("the work order sheet and the zip by the role at the work order's site", () => {
  it("a viewer prints like a technician; an operator's site is refused even on their own work order", async () => {
    const w = await world();
    expect((await w.viewer.fetch(`/api/work-orders/${w.woA}/pdf`)).status).toBe(200);
    expect((await w.viewer.fetch(`/api/work-orders/${w.woB}/pdf`)).status).toBe(404);
    expect((await w.vt.fetch(`/api/work-orders/${w.woA}/pdf`)).status).toBe(200);
    expect((await w.vt.fetch(`/api/work-orders/${w.woB}/pdf`)).status).toBe(200);
    expect((await w.mo.fetch(`/api/work-orders/${w.woA}/pdf`)).status).toBe(200);
    expect((await w.mo.fetch(`/api/work-orders/${w.woBMine}/pdf`)).status).toBe(403);
    // the operator of B does not read B's other work orders at all
    expect((await w.mo.fetch(`/api/work-orders/${w.woB}/pdf`)).status).toBe(404);
  });

  it("the zip skips the work orders of a site where the person is an operator", async () => {
    const w = await world();
    const res = await w.mo.fetch("/api/work-orders/pdf.zip?lang=en", {
      method: "POST",
      body: JSON.stringify({ ids: [w.woA, w.woBMine, w.woB] }),
    });
    expect(res.status).toBe(200);
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files).filter((n) => n.endsWith(".pdf"))).toHaveLength(1);
    const skipped = strFromU8(files["skipped.txt"] ?? new Uint8Array());
    expect(skipped).toContain(w.woBMine);
    expect(skipped).toContain(w.woB);
    expect(skipped).not.toContain(w.woA);
    const v = await w.viewer.fetch("/api/work-orders/pdf.zip", {
      method: "POST",
      body: JSON.stringify({ ids: [w.woA] }),
    });
    expect(v.status).toBe(200);
  });
});

describe("the poster, the export and admin routes", () => {
  it("the poster is the site's manager's: Mo prints A, not B; viewers never", async () => {
    const w = await world();
    expect((await w.mo.fetch(`/api/report/poster.pdf?site=${w.a}`)).status).toBe(200);
    expect((await w.mo.fetch(`/api/report/poster.pdf?site=${w.b}`)).status).toBe(403);
    expect((await w.viewer.fetch(`/api/report/poster.pdf?site=${w.a}`)).status).toBe(403);
    expect((await w.vt.fetch(`/api/report/poster.pdf?site=${w.b}`)).status).toBe(403);
  });

  it("the export stays a manager's somewhere and carries what the person reads", async () => {
    const w = await world();
    expect((await w.viewer.fetch("/api/export/work-orders.csv")).status).toBe(403);
    expect((await w.vt.fetch("/api/export/work-orders.csv")).status).toBe(403);
    const res = await w.mo.fetch("/api/export/work-orders.json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<{ id: string }> };
    const ids = body.rows.map((r) => r.id).sort();
    expect(ids).toEqual([w.woA, w.woBMine].sort());
  });

  it("admin routes stay admin's", async () => {
    const w = await world();
    for (const c of [w.viewer, w.mo, w.vt]) {
      expect((await c.fetch("/api/admin/people")).status).toBe(403);
      expect((await c.fetch("/api/export/everything.json")).status).toBe(403);
    }
  });

  it("a viewer may have a password (the office reader); the admin sets it", async () => {
    const w = await world();
    const res = await w.admin.fetch(`/api/admin/people/${w.viewerId}/password`, {
      method: "POST",
      body: JSON.stringify({ new_password: "correct horse battery" }),
    });
    expect(res.status).toBe(204);
    expect(w.s.runtime.hasPassword(w.viewerId)).toBe(true);
  });
});

describe("restricted documents by the role at the document's site (contracts §50, §68)", () => {
  async function restricted(w: World, site: string): Promise<string> {
    const res = await w.admin.fetch("/api/admin/documents", {
      method: "POST",
      body: JSON.stringify({
        site_id: site,
        title: "Wiring",
        kind: "drawing",
        access_class: "restricted",
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  const grant = (w: World, doc: string, person: string) =>
    w.admin.fetch(`/api/admin/documents/${doc}/grants`, {
      method: "POST",
      body: JSON.stringify({ person_id: person }),
    });

  it("a grant needs a technician or a manager at the document's site; a viewer is refused", async () => {
    const w = await world();
    const docA = await restricted(w, w.a);
    const docB = await restricted(w, w.b);
    expect((await grant(w, docA, w.vt.person_id)).status).toBe(409);
    expect((await grant(w, docA, w.viewerId)).status).toBe(409);
    expect((await grant(w, docB, w.mo.person_id)).status).toBe(409);
    expect((await grant(w, docB, w.vt.person_id)).status).toBeLessThan(300);
    expect((await grant(w, docA, w.mo.person_id)).status).toBeLessThan(300);
    expect((await w.vt.fetch(`/api/documents/restricted/${docB}`)).status).toBe(200);
    expect((await w.vt.fetch(`/api/documents/restricted/${docA}`)).status).toBe(403);
    expect((await w.mo.fetch(`/api/documents/restricted/${docA}`)).status).toBe(200);
    expect((await w.viewer.fetch("/api/documents/restricted")).status).toBe(403);
    expect((await w.viewer.fetch(`/api/documents/restricted/${docA}`)).status).toBe(403);
    const listed = (await (await w.vt.fetch("/api/documents/restricted")).json()) as {
      documents: Array<{ id: string }>;
    };
    expect(listed.documents.map((d) => d.id)).toEqual([docB]);
  });
});

describe("reliability, «Seen it too» and the site's leads", () => {
  it("reliability: the sites where the role reads; an operator's site is 403", async () => {
    const w = await world();
    const now = w.s.clock.now();
    const q = (site?: string) =>
      `/api/reliability?from=${now - 10 * H}&to=${now}${site ? `&site_id=${site}` : ""}`;
    expect((await w.viewer.fetch(q(w.a))).status).toBe(200);
    expect((await w.vt.fetch(q(w.b))).status).toBe(200);
    expect((await w.mo.fetch(q(w.a))).status).toBe(200);
    expect((await w.mo.fetch(q(w.b))).status).toBe(403);
    expect((await w.mo.fetch(q())).status).toBe(200);
  });

  it("a viewer does not add «Seen it too» (a comment); a technician of the site does", async () => {
    const w = await world();
    await seed(w.s, [
      create(
        "request",
        { site_id: w.a, asset_id: w.assetA, title: "Leak", priority: "medium" },
        w.s.clock.now(),
      ),
    ]);
    const path = `/api/assets/${w.assetA}/open-reports/ack`;
    expect((await w.viewer.fetch(path, { method: "POST", body: "{}" })).status).toBe(403);
    expect((await w.mo.fetch(path, { method: "POST", body: "{}" })).status).toBe(200);
  });

  it("the leads of a site are its managers and the admins, by the role at that site", async () => {
    const w = await world();
    const ctx = {
      get: (entity: string, id: string) => w.s.runtime.authority.store.get(entity, id),
      scan: (entity: string) => w.s.runtime.authority.store.scan(entity),
    };
    expect(siteLeads(ctx, w.a)).toContain(w.mo.person_id);
    expect(siteLeads(ctx, w.b)).not.toContain(w.mo.person_id);
    expect(siteLeads(ctx, w.a)).not.toContain(w.viewerId);
    expect(siteLeads(ctx, w.a)).toContain(w.admin.person_id);
  });
});
