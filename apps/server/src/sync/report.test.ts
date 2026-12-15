// Contracts §22: problem reports without sign-in — `GET /api/report/context` and
// `POST /api/report` (JSON or multipart with up to three photos), the rate limit per address, the
// org switch, instance-signed ops, the audit, and who can then read the report and its photos.

import { createHash } from "node:crypto";
import { ulid } from "@lkup/schema";
import type { AcceptedOp } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import { getBlobRow, insertBlobRow } from "./blobs.ts";
import type { ImageType } from "./file-type.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import {
  etagMatches,
  REPORT_BODY_MAX,
  REPORT_PHOTO_MAX_BYTES,
  REPORT_WINDOW_MS,
  type ReportContext,
} from "./report.ts";
import {
  createTestServer,
  FIRST_INVITE,
  imageBytes,
  inviteFor,
  mainSiteId,
  PNG_1X1,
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

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

async function sendJson(s: TestServer, body: unknown): Promise<Response> {
  return await s.app.request("/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Contracts §130: the server reads a photo's type from its bytes, so they start with its signature. */
function photo(bytes: number, type: ImageType = "image/jpeg", fill = 7, name = "photo.jpg"): File {
  return new File([imageBytes(type, bytes, fill)], name, { type });
}

async function sendForm(
  s: TestServer,
  fields: Record<string, string>,
  photos: File[] = [],
): Promise<Response> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const p of photos) form.append("photo", p);
  return await s.app.request("/api/report", { method: "POST", body: form });
}

async function context(s: TestServer, query = ""): Promise<Response> {
  return await s.app.request(`/api/report/context${query}`);
}

/** Every attempt counts against the limit: a test of refusals starts a fresh window each time. */
function nextWindow(s: TestServer): void {
  s.clock.advance(REPORT_WINDOW_MS + 1);
}

/** An asset on a site, through an instance-signed op (the admin's path in the app). */
async function seedAsset(s: TestServer, siteId: string, name = "Press 4"): Promise<string> {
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

async function seedSite(s: TestServer, name: string): Promise<string> {
  const org = [...s.runtime.authority.store.scan("org")][0];
  const now = s.runtime.now();
  const id = ulid(now);
  const res = await s.runtime.instanceOps([
    {
      entity: "site",
      entity_id: id,
      kind: "create",
      payload: {
        org_id: org?.entity_id,
        name,
        timezone: "America/Chicago",
        locale: "es-MX",
        currency: "USD",
        created_at: now,
        updated_at: now,
      },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

async function setReports(s: TestServer, on: boolean): Promise<void> {
  const org = [...s.runtime.authority.store.scan("org")][0];
  if (!org) throw new Error("no org");
  s.clock.advance(1000);
  const res = await s.runtime.instanceOps([
    {
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings: { anonymous_reports: on }, updated_at: s.runtime.now() },
    },
  ]);
  expect(res.rejected).toEqual([]);
}

function requestFields(s: TestServer, id: string): Record<string, unknown> | undefined {
  return s.runtime.authority.store.get("request", id)?.fields;
}

function linksOf(s: TestServer, requestId: string) {
  return [...s.runtime.authority.store.scan("attachment_link")].filter(
    (l) => l.fields.entity === "request" && l.fields.entity_id === requestId,
  );
}

async function audited(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  expect(res.status).toBe(200);
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

describe("GET /api/report/context", () => {
  it("gives the org name and the sites without a session, and the asset of a QR code", async () => {
    const s = await server();
    const res = await context(s);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      org_name: "LineKeeper Up",
      sites: [{ id: mainSiteId(s), name: "Main site" }],
      fields: [],
      categories: [],
    });
    const assetId = await seedAsset(s, mainSiteId(s));
    const withAsset = (await (await context(s, `?a=${assetId}`)).json()) as ReportContext;
    expect(withAsset.asset).toEqual({
      id: assetId,
      code: "A-0001",
      name: "Press 4",
      site_id: mainSiteId(s),
    });
    // an unknown or malformed id is simply not there: the form still works without it
    for (const q of [`?a=${ulid()}`, "?a=nope", "?a="]) {
      const body = (await (await context(s, q)).json()) as ReportContext;
      expect(body.asset).toBeUndefined();
    }
  });
});

describe("the poster's location (contracts §66.4)", () => {
  it("the context names the location of `?l=` by its path; a report carries it, on its site", async () => {
    const s = await server();
    const site = mainSiteId(s);
    const other = await seedSite(s, "Monterrey");
    const now = s.runtime.now();
    const plant = ulid(now);
    const hall = ulid(now + 1);
    const far = ulid(now + 2);
    const res = await s.runtime.instanceOps([
      {
        entity: "location",
        entity_id: plant,
        kind: "create",
        payload: { site_id: site, name: "Plant", created_at: now, updated_at: now },
      },
      {
        entity: "location",
        entity_id: hall,
        kind: "create",
        payload: {
          site_id: site,
          name: "Hall A",
          parent_id: plant,
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "location",
        entity_id: far,
        kind: "create",
        payload: { site_id: other, name: "Dock", created_at: now, updated_at: now },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const body = (await (await context(s, `?l=${hall}`)).json()) as ReportContext;
    expect(body.location).toEqual({ id: hall, name: "Plant / Hall A", site_id: site });
    expect(
      ((await (await context(s, "?l=nope")).json()) as ReportContext).location,
    ).toBeUndefined();

    const sent = await sendJson(s, { title: "Leak by the door", location_id: hall });
    expect(sent.status).toBe(201);
    const { request_id } = (await sent.json()) as { request_id: string };
    expect(requestFields(s, request_id)).toMatchObject({ site_id: site, location_id: hall });
    // the site follows the location; a location of another site, or an unknown one, is refused
    nextWindow(s);
    const there = await sendForm(s, { title: "Dock door stuck", location_id: far });
    expect(there.status).toBe(201);
    const thereId = ((await there.json()) as { request_id: string }).request_id;
    expect(requestFields(s, thereId)).toMatchObject({ site_id: other, location_id: far });
    expect((await sendJson(s, { title: "x", site_id: site, location_id: far })).status).toBe(400);
    expect((await sendJson(s, { title: "x", location_id: ulid() })).status).toBe(400);
  });
});

describe("POST /api/report", () => {
  it("JSON: creates REQ-1 as an instance-signed op with reporter_id null, audited", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const assetId = await seedAsset(s, mainSiteId(s));
    const res = await sendJson(s, {
      title: "  Conveyor stopped  ",
      description: "Line 2 belt is off the pulley.",
      asset_id: assetId,
      priority: "critical",
      name: "Rosa",
      contact: "555-0100",
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { request_id: string; number: string };
    expect(body.request_id).toMatch(ULID);
    expect(body.number).toBe("REQ-1");
    expect(requestFields(s, body.request_id)).toMatchObject({
      site_id: mainSiteId(s),
      asset_id: assetId,
      title: "Conveyor stopped",
      description: "Line 2 belt is off the pulley.",
      priority: "critical",
      status: "new",
      reporter_id: null,
      reporter_name: "Rosa",
      reporter_contact: "555-0100",
      number: "REQ-1",
    });
    // signed by the server node as the system actor; persisted in the projection too
    const entry = s.runtime.authority.log.find((e) => e.op.entity_id === body.request_id);
    const op = entry?.op as AcceptedOp | undefined;
    expect(op?.node_id).toBe(s.instanceId);
    expect(op?.actor_id).toBe(SYSTEM_ACTOR_ID);
    expect(op?.result.status).toBe("accepted");
    const row = s.runtime.db.get<{ number: string; reporter_id: string | null }>(
      "SELECT number, reporter_id FROM request WHERE id = $id",
      { id: body.request_id },
    );
    expect(row).toEqual({ number: "REQ-1", reporter_id: null });
    // the site defaults to the asset's; the second report is REQ-2
    const second = await sendJson(s, { title: "Oil on the floor" });
    expect(((await second.json()) as { number: string }).number).toBe("REQ-2");

    const events = await audited(admin, "request_reported");
    expect(events.map((e) => e.detail?.number)).toEqual(["REQ-2", "REQ-1"]);
    expect(events[1]?.who).toBeNull();
    expect(events[1]?.detail).toEqual({
      request_id: body.request_id,
      number: "REQ-1",
      ip: null,
      photos: 0,
    });
  });

  it("multipart: up to three photos become blobs of the system actor and attachment links", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const a = photo(2048, "image/jpeg", 1);
    const b = photo(4096, "image/png", 2);
    const res = await sendForm(s, { title: "Guard cracked", priority: "high" }, [a, b]);
    expect(res.status).toBe(201);
    const { request_id } = (await res.json()) as { request_id: string };
    const links = linksOf(s, request_id);
    expect(links).toHaveLength(2);
    for (const file of [a, b]) {
      const sha = createHash("sha256")
        .update(new Uint8Array(await file.arrayBuffer()))
        .digest("hex");
      expect(links.some((l) => l.fields.blob_sha === sha && l.fields.kind === "photo")).toBe(true);
      expect(s.runtime.blobs.has(sha)).toBe(true);
      expect(getBlobRow(s.runtime.db, sha)).toMatchObject({
        size: file.size,
        mime: file.type,
        created_by: SYSTEM_ACTOR_ID,
      });
      // the site's admin reads it through the link; an operator of the site does not
      const blob = await admin.fetch(`/blobs/${sha}`);
      expect(blob.status).toBe(200);
      expect(blob.headers.get("content-type")).toBe(file.type);
      // contracts §130: the stored type is true, and the browser is told not to second-guess it
      expect(blob.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const olga = await inviteFor(admin, "Olga", "operator");
    const operator = await pairClient(s, olga.code);
    const sha = String(links[0]?.fields.blob_sha);
    expect((await operator.fetch(`/blobs/${sha}`)).status).toBe(404);
    expect(requestFields(s, request_id)?.priority).toBe("high");
  });

  it('a photo\'s type is read from its bytes: IMG_0001.HEIC declared "" is image/heic (contracts §130)', async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    // what Bun's formData() reports for a camera file with an upper-case extension: no type at all
    const heic = new File([imageBytes("image/heic", 3000, 5)], "IMG_0001.HEIC", { type: "" });
    const res = await sendForm(s, { title: "Belt frayed" }, [heic]);
    expect(res.status).toBe(201);
    const { request_id } = (await res.json()) as { request_id: string };
    const sha = String(linksOf(s, request_id)[0]?.fields.blob_sha);
    expect(getBlobRow(s.runtime.db, sha)).toMatchObject({ mime: "image/heic", size: 3000 });
    const served = await admin.fetch(`/blobs/${sha}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/heic");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    const head = await admin.fetch(`/blobs/${sha}`, { method: "HEAD" });
    expect(head.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("PNG bytes declared image/jpeg are stored and served as image/png (contracts §130)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const png = new File([PNG_1X1], "photo.jpg", { type: "image/jpeg" });
    const res = await sendForm(s, { title: "Label peeling" }, [png]);
    expect(res.status).toBe(201);
    const { request_id } = (await res.json()) as { request_id: string };
    const sha = String(linksOf(s, request_id)[0]?.fields.blob_sha);
    expect(getBlobRow(s.runtime.db, sha)?.mime).toBe("image/png");
    const served = await admin.fetch(`/blobs/${sha}`);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG_1X1);
  });

  it("bytes with no image signature are refused whatever they declare (contracts §130)", async () => {
    const s = await server();
    const plain = new File([new Uint8Array(200).fill(7)], "photo.jpg", { type: "image/jpeg" });
    const res = await sendForm(s, { title: "Not a photo" }, [plain]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid" });
    // an SVG that calls itself a PNG, and an empty file that calls itself a JPEG
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "x.png", {
      type: "image/png",
    });
    expect((await sendForm(s, { title: "Not a photo" }, [svg])).status).toBe(400);
    expect(
      (await sendForm(s, { title: "Not a photo" }, [new File([], "x.jpg", { type: "image/jpeg" })]))
        .status,
    ).toBe(400);
    // one good photo next to a bad one refuses the whole report
    const mixed = await sendForm(s, { title: "Half" }, [photo(100), plain]);
    expect(mixed.status).toBe(400);
    expect([...s.runtime.authority.store.scan("request")]).toEqual([]);
    expect(s.runtime.db.all("SELECT sha256 FROM blobs")).toEqual([]);
  });

  it("an anonymous report reaches technicians and managers of the site, never an operator", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tom = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    const olga = await pairClient(s, (await inviteFor(admin, "Olga", "operator")).code);
    const res = await sendForm(s, { title: "Leak under press 3" }, [photo(1000)]);
    const { request_id } = (await res.json()) as { request_id: string };
    await tom.sync();
    await olga.sync();
    expect(tom.node.replica.get("request", request_id)?.fields.title).toBe("Leak under press 3");
    expect(tom.node.replica.states().filter((st) => st.entity === "attachment_link")).toHaveLength(
      1,
    );
    expect(olga.node.replica.get("request", request_id)).toBeUndefined();
    expect(olga.node.replica.states().some((st) => st.entity === "attachment_link")).toBe(false);
  });

  it("refuses what the contract refuses: 400 invalid, 413 too_large", async () => {
    const s = await server();
    const other = await seedSite(s, "Plant B");
    const assetA = await seedAsset(s, mainSiteId(s));
    const bad: Array<[string, unknown]> = [
      ["no title", {}],
      ["blank title", { title: "   " }],
      ["title too long", { title: "x".repeat(201) }],
      ["description too long", { title: "t", description: "d".repeat(5001) }],
      ["name too long", { title: "t", name: "n".repeat(201) }],
      ["contact not text", { title: "t", contact: 5 }],
      ["unknown priority", { title: "t", priority: "urgent" }],
      ["unknown asset", { title: "t", asset_id: ulid() }],
      ["unknown site", { title: "t", site_id: ulid() }],
      ["asset of another site", { title: "t", asset_id: assetA, site_id: other }],
      ["not an object", ["title"]],
    ];
    for (const [why, body] of bad) {
      nextWindow(s);
      const res = await sendJson(s, body);
      expect(res.status, why).toBe(400);
      expect(await res.json(), why).toEqual({ error: "invalid" });
    }
    nextWindow(s);
    const text = await s.app.request("/api/report", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "title=x",
    });
    expect(text.status).toBe(400);
    const four = await sendForm(s, { title: "t" }, [photo(10), photo(11), photo(12), photo(13)]);
    expect(four.status).toBe(400);
    // not images by their bytes, whatever they declare (contracts §130)
    const svg = await sendForm(s, { title: "t" }, [
      new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "x.svg", { type: "image/svg+xml" }),
    ]);
    expect(svg.status).toBe(400);
    const pdf = await sendForm(s, { title: "t" }, [
      new File(["%PDF-1.4\n%%EOF\n"], "x.pdf", { type: "application/pdf" }),
    ]);
    expect(pdf.status).toBe(400);
    const big = await sendForm(s, { title: "t" }, [photo(REPORT_PHOTO_MAX_BYTES + 1)]);
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large" });
    nextWindow(s);
    const declared = await s.app.request("/api/report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(REPORT_BODY_MAX + 1),
      },
      body: JSON.stringify({ title: "t" }),
    });
    expect(declared.status).toBe(413);
    // nothing was created by any of them
    expect([...s.runtime.authority.store.scan("request")]).toEqual([]);
    // a site given explicitly is used
    const onB = await sendJson(s, { title: "On B", site_id: other });
    expect(onB.status).toBe(201);
    const { request_id } = (await onB.json()) as { request_id: string };
    expect(requestFields(s, request_id)?.site_id).toBe(other);
  });

  it("10 per 10 minutes per address: the eleventh is 429 with Retry-After", async () => {
    const s = await server();
    for (let i = 0; i < 10; i++) {
      expect((await sendJson(s, { title: `Report ${i}` })).status).toBe(201);
    }
    const limited = await sendJson(s, { title: "one too many" });
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: string; retry_after_s: number };
    expect(body.error).toBe("too_many_reports");
    expect(body.retry_after_s).toBe(600);
    expect(limited.headers.get("Retry-After")).toBe("600");
    s.clock.advance(10 * 60 * 1000 + 1);
    expect((await sendJson(s, { title: "later" })).status).toBe(201);
  });

  it("org.settings.anonymous_reports false turns both endpoints off (403 reports_disabled)", async () => {
    const s = await server();
    await setReports(s, false);
    const ctx = await context(s);
    expect(ctx.status).toBe(403);
    expect(await ctx.json()).toEqual({ error: "reports_disabled" });
    const post = await sendJson(s, { title: "t" });
    expect(post.status).toBe(403);
    expect(await post.json()).toEqual({ error: "reports_disabled" });
    await setReports(s, true);
    expect((await context(s)).status).toBe(200);
    expect((await sendJson(s, { title: "t" })).status).toBe(201);
  });

  it("the request table is projected and survives a restart with its counter", async () => {
    let s = await server();
    const res = await sendForm(s, { title: "Motor hot", name: "Luis" }, [photo(500)]);
    const { request_id } = (await res.json()) as { request_id: string };
    s = await s.reopen();
    servers.push(s);
    expect(requestFields(s, request_id)).toMatchObject({
      number: "REQ-1",
      title: "Motor hot",
      reporter_name: "Luis",
      status: "new",
    });
    expect(linksOf(s, request_id)).toHaveLength(1);
    const next = await sendJson(s, { title: "Motor hot again" });
    expect(((await next.json()) as { number: string }).number).toBe("REQ-2");
    const rows = s.runtime.db.all<{ number: string; status: string; _clocks: string }>(
      "SELECT number, status, _clocks FROM request ORDER BY number",
    );
    expect(rows.map((r) => [r.number, r.status])).toEqual([
      ["REQ-1", "new"],
      ["REQ-2", "new"],
    ]);
    expect(Object.keys(JSON.parse(rows[0]?._clocks ?? "{}"))).toContain("title");
  });

  it("answers 503 restoring while a restore swaps the database", async () => {
    const s = await server();
    s.runtime.restoring = true;
    try {
      expect((await context(s)).status).toBe(503);
      expect((await sendJson(s, { title: "t" })).status).toBe(503);
    } finally {
      s.runtime.restoring = false;
    }
  });
});

describe("POST /api/report with the machine stopped (contracts §29)", () => {
  function downtimeOf(s: TestServer, assetId: string) {
    return [...s.runtime.authority.store.scan("downtime_event")].filter(
      (d) => d.fields.asset_id === assetId,
    );
  }

  it("stopped with an asset records a stop with no reason from now, linked to the request, reported by nobody (contracts §144)", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const assetId = await seedAsset(s, mainSiteId(s));
    s.clock.advance(5_000);
    const now = s.runtime.now();
    const res = await sendJson(s, {
      title: "Conveyor stopped",
      asset_id: assetId,
      priority: "critical",
      stopped: true,
    });
    expect(res.status).toBe(201);
    const { request_id } = (await res.json()) as { request_id: string };
    const events = downtimeOf(s, assetId);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.fields).toMatchObject({
      site_id: mainSiteId(s),
      asset_id: assetId,
      started_at: now,
      reason: "unspecified",
      request_id,
      reported_by: null,
    });
    expect(event?.fields.ended_at ?? null).toBeNull();
    // instance-signed like the request, and in the projection
    const entry = s.runtime.authority.log.find((e) => e.op.entity_id === event?.entity_id);
    expect(entry?.op.node_id).toBe(s.instanceId);
    expect(entry?.op.actor_id).toBe(SYSTEM_ACTOR_ID);
    const row = s.runtime.db.get<{ request_id: string; reason: string; ended_at: number | null }>(
      "SELECT request_id, reason, ended_at FROM downtime_event WHERE id = $id",
      { id: event?.entity_id ?? "" },
    );
    expect(row).toEqual({ request_id, reason: "unspecified", ended_at: null });
    // the asset's status is a separate record (plan 3.3 item 9): untouched
    expect(s.runtime.authority.store.get("asset", assetId)?.fields.status).toBeUndefined();
    const [audit] = await audited(admin, "request_reported");
    expect(audit?.detail).toMatchObject({ request_id, downtime_id: event?.entity_id });
  });

  it("multipart sends it as a form value; an operator of the site reads the event", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const olga = await pairClient(s, (await inviteFor(admin, "Olga", "operator")).code);
    const assetId = await seedAsset(s, mainSiteId(s));
    const res = await sendForm(s, { title: "Filler jammed", asset_id: assetId, stopped: "true" }, [
      photo(800),
    ]);
    expect(res.status).toBe(201);
    const [event] = downtimeOf(s, assetId);
    expect(event).toBeDefined();
    await olga.sync();
    expect(olga.node.replica.get("downtime_event", event?.entity_id ?? "")?.fields.asset_id).toBe(
      assetId,
    );
  });

  it("an asset already down gets the request on its ongoing event instead of a second one", async () => {
    const s = await server();
    const assetId = await seedAsset(s, mainSiteId(s));
    const first = await sendJson(s, { title: "Press stopped", asset_id: assetId, stopped: true });
    const { request_id: firstRequest } = (await first.json()) as { request_id: string };
    // a second report of the same stop: the event keeps its first request
    const again = await sendJson(s, { title: "Still stopped", asset_id: assetId, stopped: "1" });
    expect(again.status).toBe(201);
    let events = downtimeOf(s, assetId);
    expect(events).toHaveLength(1);
    expect(events[0]?.fields.request_id).toBe(firstRequest);
    // an ongoing event without a request (started from the asset page) gets this one
    const other = await seedAsset(s, mainSiteId(s), "Oven 2");
    const started = ulid(s.runtime.now());
    const seeded = await s.runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: started,
        kind: "create",
        payload: {
          site_id: mainSiteId(s),
          asset_id: other,
          started_at: s.runtime.now() - 60_000,
          reason: "breakdown",
          created_at: s.runtime.now(),
          updated_at: s.runtime.now(),
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    s.clock.advance(1_000);
    const linked = await sendJson(s, { title: "Oven cold", asset_id: other, stopped: true });
    const { request_id } = (await linked.json()) as { request_id: string };
    events = downtimeOf(s, other);
    expect(events).toHaveLength(1);
    expect(events[0]?.entity_id).toBe(started);
    expect(events[0]?.fields.request_id).toBe(request_id);
  });

  it("no asset, or not stopped: no downtime; a stopped that is not yes or no is 400", async () => {
    const s = await server();
    const assetId = await seedAsset(s, mainSiteId(s));
    expect((await sendJson(s, { title: "No asset", stopped: true })).status).toBe(201);
    expect(
      (await sendJson(s, { title: "Running", asset_id: assetId, stopped: false })).status,
    ).toBe(201);
    expect((await sendForm(s, { title: "Form no", asset_id: assetId, stopped: "" })).status).toBe(
      201,
    );
    expect([...s.runtime.authority.store.scan("downtime_event")]).toEqual([]);
    nextWindow(s);
    const bad = await sendJson(s, { title: "t", asset_id: assetId, stopped: "maybe" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid" });
  });
});

// ----- contracts §65.2–65.3: request fields and the category on /report -----

async function seedOps(s: TestServer, entity: string, payload: Record<string, unknown>) {
  s.clock.advance(10);
  const now = s.runtime.now();
  const id = ulid(now);
  const res = await s.runtime.instanceOps([
    {
      entity,
      entity_id: id,
      kind: "create",
      payload: { ...payload, created_at: now, updated_at: now },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}

async function seedFields(s: TestServer) {
  const def = (extra: Record<string, unknown>) =>
    seedOps(s, "custom_field_def", { kind: "text", position: 0, ...extra });
  const line = await def({
    entity: "request",
    key: "line_speed",
    label: "Line speed",
    kind: "number",
    on_report: true,
    required: true,
    position: 1,
  });
  const shift = await def({
    entity: "request",
    key: "shift",
    label: "Shift",
    kind: "select",
    options: ["Day", "Night"],
    on_report: true,
  });
  await def({ entity: "request", key: "internal", label: "Internal note" });
  await def({ entity: "asset", key: "voltage", label: "Voltage" });
  const mech = await seedOps(s, "category", { name: "Mechanical", applies_to: "work_order" });
  const pumps = await seedOps(s, "category", { name: "Pumps", applies_to: "asset" });
  return { line, shift, mech, pumps };
}

function valuesOfRequest(s: TestServer, requestId: string) {
  return [...s.runtime.authority.store.scan("custom_field_value")]
    .filter((v) => v.fields.entity === "request" && v.fields.entity_id === requestId)
    .map((v) => ({ def_id: v.fields.def_id, value: v.fields.value, site_id: v.fields.site_id }));
}

describe("/report with request fields and a category (contracts §65)", () => {
  it("lists only the request fields shown on the page and the work-order categories", async () => {
    const s = await server();
    const { mech } = await seedFields(s);
    const body = (await (await context(s)).json()) as ReportContext;
    expect(body.fields).toEqual([
      { key: "shift", label: "Shift", kind: "select", options: ["Day", "Night"], required: false },
      { key: "line_speed", label: "Line speed", kind: "number", options: [], required: true },
    ]);
    expect(body.categories).toEqual([{ id: mech, name: "Mechanical" }]);
  });

  it("refuses a missing required value by its key, then writes the values and the category in the report's batch", async () => {
    const s = await server();
    const { line, shift, mech, pumps } = await seedFields(s);
    const missing = await sendJson(s, { title: "Belt slips", custom: { shift: "Night" } });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "field_required", field: "line_speed" });
    nextWindow(s);
    for (const bad of [
      { custom: { line_speed: "fast" } },
      { custom: { line_speed: 3, shift: "Evening" } },
      { custom: { line_speed: 3, internal: "x" } },
      { custom: { line_speed: 3, voltage: "480" } },
      { custom: ["x"] },
      { custom: { line_speed: 3 }, category_id: pumps },
      { custom: { line_speed: 3 }, category_id: ulid() },
    ]) {
      const res = await sendJson(s, { title: "Belt slips", ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
      nextWindow(s);
    }
    const ok = await sendJson(s, {
      title: "Belt slips",
      category_id: mech,
      custom: { line_speed: 12.5, shift: "Night" },
    });
    expect(ok.status).toBe(201);
    const { request_id } = (await ok.json()) as { request_id: string };
    expect(requestFields(s, request_id)?.category_id).toBe(mech);
    expect(
      valuesOfRequest(s, request_id).sort((a, b) =>
        String(a.def_id).localeCompare(String(b.def_id)),
      ),
    ).toEqual(
      [
        { def_id: line, value: 12.5, site_id: mainSiteId(s) },
        { def_id: shift, value: "Night", site_id: mainSiteId(s) },
      ].sort((a, b) => a.def_id.localeCompare(b.def_id)),
    );
  });

  it("reads typed values from a multipart form, as text or as a JSON object", async () => {
    const s = await server();
    const { line } = await seedFields(s);
    const res = await sendForm(s, {
      title: "Belt slips",
      custom: JSON.stringify({ line_speed: "7,5" }),
    });
    expect(res.status).toBe(201);
    const { request_id } = (await res.json()) as { request_id: string };
    expect(valuesOfRequest(s, request_id)).toEqual([
      { def_id: line, value: 7.5, site_id: mainSiteId(s) },
    ]);
  });

  it("tells the category's responsible person of the new request, once, beside the site's leads", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const { mech } = await seedFields(s);
    const tech = await inviteFor(admin, "Rita Tech", "technician");
    const op = await inviteFor(admin, "Olga Operator", "operator");
    s.clock.advance(10);
    const patch = async (responsible: string) =>
      expect(
        (
          await s.runtime.instanceOps([
            {
              entity: "category",
              entity_id: mech,
              kind: "update",
              payload: { responsible_id: responsible, updated_at: s.runtime.now() },
            },
          ])
        ).rejected,
      ).toEqual([]);
    const told = async (personId: string, requestId: string) => {
      await s.runtime.notifier.idle();
      return [...s.runtime.authority.store.scan("notification")].filter(
        (n) =>
          n.fields.person_id === personId &&
          n.fields.kind === "request_new" &&
          n.fields.entity_id === requestId,
      ).length;
    };
    await patch(tech.person_id);
    const first = await sendJson(s, {
      title: "Belt slips",
      category_id: mech,
      custom: { line_speed: 1 },
    });
    const { request_id: r1 } = (await first.json()) as { request_id: string };
    expect(await told(tech.person_id, r1)).toBe(1);
    expect(await told(admin.person_id, r1)).toBe(1);
    // the admin as the responsible person: one notification, not two
    await patch(admin.person_id);
    nextWindow(s);
    const second = await sendJson(s, {
      title: "Again",
      category_id: mech,
      custom: { line_speed: 2 },
    });
    const { request_id: r2 } = (await second.json()) as { request_id: string };
    expect(await told(admin.person_id, r2)).toBe(1);
    expect(await told(tech.person_id, r2)).toBe(0);
    // an operator cannot read another person's request: never told
    await patch(op.person_id);
    nextWindow(s);
    const third = await sendJson(s, {
      title: "Third",
      category_id: mech,
      custom: { line_speed: 3 },
    });
    const { request_id: r3 } = (await third.json()) as { request_id: string };
    expect(await told(op.person_id, r3)).toBe(0);
  });
});

describe("the logo on /report (contracts §66.6)", () => {
  const PNG = PNG_1X1;

  async function storeBlob(s: TestServer, bytes: Uint8Array, mime: string): Promise<string> {
    const sha = createHash("sha256").update(bytes).digest("hex");
    s.runtime.blobs.writeChunk(sha, 0, bytes);
    expect((await s.runtime.blobs.complete(sha, bytes.byteLength)).ok).toBe(true);
    insertBlobRow(s.runtime.db, {
      sha256: sha,
      size: bytes.byteLength,
      mime,
      created_at: s.clock.now(),
      created_by: SYSTEM_ACTOR_ID,
    });
    return sha;
  }

  /** The org's settings replaced whole: reports on/off and the logo (absent = removed). */
  async function setOrg(s: TestServer, settings: Record<string, unknown>): Promise<void> {
    const org = [...s.runtime.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    s.clock.advance(1000);
    const res = await s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings, updated_at: s.runtime.now() },
      },
    ]);
    expect(res.rejected).toEqual([]);
  }

  const logoReq = (s: TestServer, query = "", headers: Record<string, string> = {}) =>
    s.app.request(`/api/report/logo${query}`, { headers });

  it("serves exactly the org's logo with its headers, 304 on the ETag, and names it in the context", async () => {
    const s = await server();
    // no logo yet: 404, and the context has no key
    expect((await logoReq(s)).status).toBe(404);
    expect("logo" in ((await (await context(s)).json()) as ReportContext)).toBe(false);

    const logo = await storeBlob(s, PNG, "image/png");
    await setOrg(s, { logo_sha: logo });
    const ctx = (await (await context(s)).json()) as ReportContext;
    expect(ctx.logo).toBe(`/api/report/logo?v=${logo.slice(0, 12)}`);

    const res = await logoReq(s, `?v=${logo.slice(0, 12)}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Length")).toBe(String(PNG.byteLength));
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("ETag")).toBe(`"${logo}"`);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBe("inline");

    const same = await logoReq(s, "", { "If-None-Match": `"${logo}"` });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(same.headers.get("ETag")).toBe(`"${logo}"`);
    expect((await logoReq(s, "", { "If-None-Match": '"other"' })).status).toBe(200);
    expect(etagMatches(`W/"${logo}", "x"`, logo)).toBe(true);
    expect(etagMatches("*", logo)).toBe(true);
    expect(etagMatches(undefined, logo)).toBe(false);

    // the request chooses nothing: another blob's sha in any parameter still gets the logo
    const photoSha = await storeBlob(s, new Uint8Array(64).fill(9), "image/jpeg");
    for (const query of [`?sha=${photoSha}`, `?v=${photoSha}`, `?logo_sha=${photoSha}&a=1`]) {
      const other = await logoReq(s, query);
      expect(other.status).toBe(200);
      expect(new Uint8Array(await other.arrayBuffer())).toEqual(PNG);
    }
    expect((await s.app.request(`/api/report/logo/${photoSha}`)).status).toBe(404);

    // Remove (the key dropped) → 404, no key in the context
    await setOrg(s, {});
    expect((await logoReq(s)).status).toBe(404);
    expect("logo" in ((await (await context(s)).json()) as ReportContext)).toBe(false);
  });

  it("is off with the reports (403), 503 while restoring, 404 for a missing blob or a non-image", async () => {
    const s = await server();
    const logo = await storeBlob(s, PNG, "image/png");
    await setOrg(s, { logo_sha: logo, anonymous_reports: false });
    const off = await logoReq(s);
    expect(off.status).toBe(403);
    expect(await off.json()).toEqual({ error: "reports_disabled" });
    await setOrg(s, { logo_sha: logo });
    s.runtime.restoring = true;
    try {
      expect((await logoReq(s)).status).toBe(503);
    } finally {
      s.runtime.restoring = false;
    }
    expect((await logoReq(s)).status).toBe(200);

    // a sha the server does not hold (the phone has not uploaded it yet)
    const missing = "a".repeat(64);
    await setOrg(s, { logo_sha: missing });
    expect((await logoReq(s)).status).toBe(404);
    expect("logo" in ((await (await context(s)).json()) as ReportContext)).toBe(false);

    // a blob row whose type is not PNG/JPEG (here an SVG) is never served
    const svg = await storeBlob(s, new TextEncoder().encode("<svg/>"), "image/svg+xml");
    await setOrg(s, { logo_sha: svg });
    expect((await logoReq(s)).status).toBe(404);
    expect("logo" in ((await (await context(s)).json()) as ReportContext)).toBe(false);
  });

  it("anonymous /blobs stays refused for the logo and a report's photo", async () => {
    const s = await server();
    const logo = await storeBlob(s, PNG, "image/png");
    await setOrg(s, { logo_sha: logo });
    const sent = await sendForm(s, { title: "Leak" }, [photo(300, "image/jpeg", 3)]);
    expect(sent.status).toBe(201);
    const photoSha = createHash("sha256")
      .update(imageBytes("image/jpeg", 300, 3))
      .digest("hex");
    expect(getBlobRow(s.runtime.db, photoSha)).toBeDefined();
    for (const sha of [logo, photoSha]) {
      expect((await s.app.request(`/blobs/${sha}`)).status).toBe(401);
      expect((await s.app.request(`/blobs/${sha}?token=nonsense`)).status).toBe(401);
    }
    // the logo route itself needs no session
    expect((await logoReq(s)).status).toBe(200);
  });
});
