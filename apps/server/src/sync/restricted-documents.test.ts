// Restricted documents (contracts §50): the admin creates one with its first file in one multipart
// request, uploads revisions, keeps the grants and moves documents between general and
// restricted; a technician or manager of the site with a live grant lists and opens it online
// (`no-store`, audited), an operator never (403 on every route), another site's person gets 404;
// `/blobs` never serves its files, not even to the uploader; general ↔ restricted is a `forget`
// and a resend at the next pull.

import { ulid } from "@lkup/schema";
import { sha256Hex } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import { getBlobRow } from "./blobs.ts";
import { contentDisposition } from "./restricted-documents.ts";
import {
  createTestServer,
  FIRST_INVITE,
  imageBytes,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const PDF = new TextEncoder().encode(`%PDF-1.4 wiring of the press ${"x".repeat(400)}\n%%EOF\n`);
const PDF_B = new TextEncoder().encode(`%PDF-1.4 wiring rev B ${"y".repeat(300)}\n%%EOF\n`);

interface World {
  s: TestServer;
  admin: TestClient;
  site: string;
  siteB: string;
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
  const tech = await pairClient(s, (await inviteFor(admin, "Tess", "technician", site)).code);
  const manager = await pairClient(s, (await inviteFor(admin, "Mona", "manager", site)).code);
  const operator = await pairClient(s, (await inviteFor(admin, "Olga", "operator", site)).code);
  const techB = await pairClient(s, (await inviteFor(admin, "Theo", "technician", siteB)).code);
  return { s, admin, site, siteB, tech, manager, operator, techB };
}

/** A multipart request with the client's bearer token (`TestClient.fetch` forces JSON). */
async function multipart(
  client: TestClient,
  path: string,
  fields: Record<string, string>,
  file?: { bytes: Uint8Array; name: string; type: string },
): Promise<Response> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  if (file) form.set("file", new File([file.bytes as BlobPart], file.name, { type: file.type }));
  return await client.server.app.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${client.token}` },
    body: form,
  });
}

async function createRestricted(
  w: World,
  fields: Record<string, string> = {},
  bytes: Uint8Array = PDF,
): Promise<{ id: string; revision_id: string; sha: string }> {
  const res = await multipart(
    w.admin,
    "/api/admin/documents",
    {
      site_id: w.site,
      title: "Press 7 wiring",
      kind: "drawing",
      description: "Electrical cabinet, safety circuits",
      access_class: "restricted",
      label: "Rev A",
      ...fields,
    },
    { bytes, name: "press-7-wiring.pdf", type: "application/pdf" },
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; revision_id: string; sha: string };
}

/** The audit rows of one kind, oldest first. */
function events(w: World, what: string): AuditEvent[] {
  return w.s.runtime
    .listAudit(1000)
    .filter((e) => e.what === what)
    .reverse();
}

const fileUrl = (doc: string, rev: string) =>
  `/api/documents/restricted/${doc}/revisions/${rev}/file`;

async function grant(w: World, doc: string, personId: string): Promise<Response> {
  return w.admin.fetch(`/api/admin/documents/${doc}/grants`, {
    method: "POST",
    body: JSON.stringify({ person_id: personId }),
  });
}

describe("restricted documents (contracts §50)", () => {
  it("the admin creates one with its first file; it lives on the server only", async () => {
    const w = await world();
    const created = await createRestricted(w);
    expect(created.sha).toBe(await sha256Hex(PDF));
    const state = w.s.runtime.authority.store.get("document", created.id);
    expect(state?.fields).toMatchObject({
      site_id: w.site,
      title: "Press 7 wiring",
      kind: "drawing",
      access_class: "restricted",
      current_revision_id: created.revision_id,
    });
    expect(
      w.s.runtime.authority.store.get("document_revision", created.revision_id)?.fields,
    ).toMatchObject({
      document_id: created.id,
      blob_sha: created.sha,
      file_name: "press-7-wiring.pdf",
      mime: "application/pdf",
      size: PDF.byteLength,
      label: "Rev A",
      by: w.admin.person_id,
    });
    expect(w.s.runtime.blobs.has(created.sha)).toBe(true);
    expect(events(w, "document_created")).toHaveLength(1);
    expect(events(w, "document_created")[0]).toMatchObject({
      who: w.admin.person_id,
      node: w.admin.node.node_id,
      detail: { document_id: created.id, site_id: w.site, access_class: "restricted" },
    });
    expect(events(w, "document_revision_added")[0]?.detail).toEqual({
      document_id: created.id,
      revision_id: created.revision_id,
      file_name: "press-7-wiring.pdf",
    });

    // nobody's replica gets it: bootstrap and pull, admin included
    for (const c of [w.admin, w.tech, w.manager, w.operator, w.techB]) {
      await c.sync();
      expect(c.node.replica.get("document", created.id), c.role).toBeUndefined();
      expect(c.node.replica.get("document_revision", created.revision_id), c.role).toBeUndefined();
    }
    // `/blobs` never serves it — not to the admin who uploaded it, not to a granted technician
    expect((await grant(w, created.id, w.tech.person_id)).status).toBe(201);
    for (const c of [w.admin, w.tech]) {
      expect((await c.fetch(`/blobs/${created.sha}`)).status).toBe(404);
      expect((await c.fetch(`/blobs/${created.sha}`, { method: "HEAD" })).status).toBe(404);
      expect((await w.s.app.request(`/blobs/${created.sha}?token=${c.token}`)).status).toBe(404);
    }
  });

  it("JSON create without a file; validation, unknown site, other access classes", async () => {
    const w = await world();
    const ok = await w.admin.fetch("/api/admin/documents", {
      method: "POST",
      body: JSON.stringify({ site_id: w.site, title: " Safety plan ", access_class: "restricted" }),
    });
    expect(ok.status).toBe(201);
    const { id } = (await ok.json()) as { id: string };
    expect(w.s.runtime.authority.store.get("document", id)?.fields).toMatchObject({
      title: "Safety plan",
      kind: "manual",
      access_class: "restricted",
    });
    const post = (body: unknown) =>
      w.admin.fetch("/api/admin/documents", { method: "POST", body: JSON.stringify(body) });
    const base = { site_id: w.site, title: "T", access_class: "restricted" };
    for (const bad of [
      { ...base, access_class: "general" },
      { ...base, access_class: undefined },
      { ...base, title: "  " },
      { ...base, title: "x".repeat(201) },
      { ...base, kind: "poster" },
      { ...base, description: "d".repeat(5001) },
      { ...base, site_id: 7 },
    ]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const unknown = await post({ ...base, site_id: ulid() });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "site_not_found" });
  });

  it("lists and opens: admins all, granted technicians and managers of the site, operators never", async () => {
    const w = await world();
    const doc = await createRestricted(w);
    const other = await createRestricted(w, { site_id: w.siteB, title: "Warehouse racks" }, PDF_B);

    const list = async (c: TestClient) => {
      const res = await c.fetch("/api/documents/restricted");
      return {
        status: res.status,
        body: (await res.json()) as { documents: Array<Record<string, unknown>> },
      };
    };
    // admin: both, with the grants
    const adminList = await list(w.admin);
    expect(adminList.status).toBe(200);
    expect(adminList.body.documents.map((d) => d.id).sort()).toEqual([doc.id, other.id].sort());
    expect(adminList.body.documents.find((d) => d.id === doc.id)).toMatchObject({
      site_id: w.site,
      title: "Press 7 wiring",
      kind: "drawing",
      description: "Electrical cabinet, safety circuits",
      access_class: "restricted",
      current_revision: {
        id: doc.revision_id,
        file_name: "press-7-wiring.pdf",
        mime: "application/pdf",
        size: PDF.byteLength,
        label: "Rev A",
      },
      revisions: 1,
      grants: [],
    });
    // a technician without a grant: nothing; the file is refused and audited
    expect((await list(w.tech)).body.documents).toEqual([]);
    const refused = await w.tech.fetch(fileUrl(doc.id, doc.revision_id));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "forbidden" });
    expect((await w.tech.fetch(`/api/documents/restricted/${doc.id}`)).status).toBe(403);
    expect(events(w, "document_refused").at(-1)).toMatchObject({
      who: w.tech.person_id,
      detail: { document_id: doc.id, reason: "no_grant" },
    });

    // grant: the technician lists it (no grants in their copy) and opens the file
    expect((await grant(w, doc.id, w.tech.person_id)).status).toBe(201);
    const techList = await list(w.tech);
    expect(techList.body.documents.map((d) => d.id)).toEqual([doc.id]);
    expect(techList.body.documents[0]?.grants).toBeUndefined();
    const detail = await w.tech.fetch(`/api/documents/restricted/${doc.id}`);
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    const body = (await detail.json()) as {
      document: Record<string, unknown>;
      revisions: Array<Record<string, unknown>>;
    };
    expect(body.document.id).toBe(doc.id);
    expect(body.revisions).toEqual([
      expect.objectContaining({
        id: doc.revision_id,
        file_name: "press-7-wiring.pdf",
        label: "Rev A",
        note: null,
        by: w.admin.person_id,
      }),
    ]);
    const opened = await w.tech.fetch(fileUrl(doc.id, doc.revision_id));
    expect(opened.status).toBe(200);
    expect(opened.headers.get("content-type")).toBe("application/pdf");
    expect(opened.headers.get("cache-control")).toBe("no-store");
    expect(opened.headers.get("content-disposition")).toBe(
      contentDisposition("press-7-wiring.pdf"),
    );
    expect(new Uint8Array(await opened.arrayBuffer())).toEqual(PDF);
    const openedEvents = events(w, "document_opened");
    expect(openedEvents).toHaveLength(1);
    expect(openedEvents[0]).toMatchObject({
      who: w.tech.person_id,
      node: w.tech.node.node_id,
      detail: {
        document_id: doc.id,
        revision_id: doc.revision_id,
        file_name: "press-7-wiring.pdf",
      },
    });
    // `?token=` for the PDF frame; HEAD answers the headers without an audit row
    const viaQuery = await w.s.app.request(
      `${fileUrl(doc.id, doc.revision_id)}?token=${w.tech.token}`,
    );
    expect(viaQuery.status).toBe(200);
    const head = await w.tech.fetch(fileUrl(doc.id, doc.revision_id), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(PDF.byteLength));
    expect(await head.text()).toBe("");
    expect(events(w, "document_opened")).toHaveLength(2);

    // the other site's document: 404 for the technician even with a (site-less) grant attempt
    const crossGrant = await grant(w, other.id, w.tech.person_id);
    expect(crossGrant.status).toBe(409);
    expect(await crossGrant.json()).toEqual({ error: "role_too_low" });
    const cross = await w.tech.fetch(fileUrl(other.id, other.revision_id));
    expect(cross.status).toBe(404);
    expect(events(w, "document_refused").some((e) => e.detail?.reason === "other_site")).toBe(true);
    expect((await w.tech.fetch(`/api/documents/restricted/${other.id}`)).status).toBe(404);

    // a manager of the site: the same rule; the admin opens without a grant
    expect((await w.manager.fetch(fileUrl(doc.id, doc.revision_id))).status).toBe(403);
    expect((await grant(w, doc.id, w.manager.person_id)).status).toBe(201);
    expect((await w.manager.fetch(fileUrl(doc.id, doc.revision_id))).status).toBe(200);
    expect((await w.admin.fetch(fileUrl(other.id, other.revision_id))).status).toBe(200);

    // an unknown revision, a revision of another document, a general document: 404
    expect((await w.tech.fetch(fileUrl(doc.id, ulid()))).status).toBe(404);
    expect((await w.admin.fetch(fileUrl(doc.id, other.revision_id))).status).toBe(404);
    expect((await w.admin.fetch(`/api/documents/restricted/${ulid()}`)).status).toBe(404);

    // revoke: 403 again, out of the list
    const revoke = await w.admin.fetch(
      `/api/admin/documents/${doc.id}/grants/${w.tech.person_id}`,
      {
        method: "DELETE",
      },
    );
    expect(revoke.status).toBe(204);
    expect((await w.tech.fetch(fileUrl(doc.id, doc.revision_id))).status).toBe(403);
    expect((await list(w.tech)).body.documents).toEqual([]);
    expect(
      (
        await w.admin.fetch(`/api/admin/documents/${doc.id}/grants/${w.tech.person_id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
    expect(events(w, "document_grant_added").map((e) => e.detail)).toEqual([
      { document_id: doc.id, person_id: w.tech.person_id },
      { document_id: doc.id, person_id: w.manager.person_id },
    ]);
    expect(events(w, "document_grant_revoked").map((e) => e.detail)).toEqual([
      { document_id: doc.id, person_id: w.tech.person_id },
    ]);
  });

  it("an operator gets 403 on every restricted route, `?token=` too, and every refusal of a file is audited", async () => {
    const w = await world();
    const doc = await createRestricted(w);
    // even a grant cannot be made for an operator
    const g = await grant(w, doc.id, w.operator.person_id);
    expect(g.status).toBe(409);
    expect(await g.json()).toEqual({ error: "role_too_low" });
    for (const path of [
      "/api/documents/restricted",
      `/api/documents/restricted/${doc.id}`,
      fileUrl(doc.id, doc.revision_id),
      // made-up ids: the same answer, nothing to learn
      `/api/documents/restricted/${ulid()}`,
      fileUrl(ulid(), ulid()),
    ]) {
      const res = await w.operator.fetch(path);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual({ error: "forbidden" });
    }
    const viaQuery = await w.s.app.request(
      `${fileUrl(doc.id, doc.revision_id)}?token=${w.operator.token}`,
    );
    expect(viaQuery.status).toBe(403);
    expect(
      events(w, "document_refused").filter((e) => e.detail?.reason === "operator"),
    ).toHaveLength(3);
    // no session at all: 401
    expect((await w.s.app.request("/api/documents/restricted")).status).toBe(401);
    expect((await w.s.app.request(fileUrl(doc.id, doc.revision_id))).status).toBe(401);
  });

  it("every admin route refuses non-admins; unknown documents and people are 404", async () => {
    const w = await world();
    const doc = await createRestricted(w);
    const routes: Array<[string, string]> = [
      ["POST", "/api/admin/documents"],
      ["PATCH", `/api/admin/documents/${doc.id}`],
      ["POST", `/api/admin/documents/${doc.id}/revisions`],
      ["GET", `/api/admin/documents/${doc.id}/grants`],
      ["POST", `/api/admin/documents/${doc.id}/grants`],
      ["DELETE", `/api/admin/documents/${doc.id}/grants/${w.tech.person_id}`],
    ];
    for (const c of [w.operator, w.tech, w.manager]) {
      for (const [method, path] of routes) {
        const res = await c.fetch(path, { method, body: method === "GET" ? undefined : "{}" });
        expect(res.status, `${c.role} ${method} ${path}`).toBe(403);
      }
    }
    const missing = ulid();
    expect((await w.admin.fetch(`/api/admin/documents/${missing}/grants`)).status).toBe(404);
    expect((await grant(w, missing, w.tech.person_id)).status).toBe(404);
    const nobody = await grant(w, doc.id, ulid());
    expect(nobody.status).toBe(404);
    expect(await nobody.json()).toEqual({ error: "person_not_found" });
    expect(
      (
        await w.admin.fetch(`/api/admin/documents/${missing}`, {
          method: "PATCH",
          body: JSON.stringify({ title: "x" }),
        })
      ).status,
    ).toBe(404);
    // the grant is idempotent: a second POST answers 200 with the first grant's time
    const first = await grant(w, doc.id, w.tech.person_id);
    expect(first.status).toBe(201);
    const again = await grant(w, doc.id, w.tech.person_id);
    expect(again.status).toBe(200);
    expect((await again.json()) as unknown).toEqual(await first.json());
    const list = (await (await w.admin.fetch(`/api/admin/documents/${doc.id}/grants`)).json()) as {
      grants: Array<Record<string, unknown>>;
    };
    expect(list.grants).toEqual([
      expect.objectContaining({
        person_id: w.tech.person_id,
        name: "Tess",
        granted_by: w.admin.person_id,
      }),
    ]);
  });

  it("uploads a new revision (multipart, ≤ the org's 25 MB); the newest is current", async () => {
    const w = await world();
    const doc = await createRestricted(w);
    w.s.clock.advance(1000);
    const res = await multipart(
      w.admin,
      `/api/admin/documents/${doc.id}/revisions`,
      { label: "Rev B", note: "New safety relay" },
      { bytes: PDF_B, name: "press-7-wiring-b.pdf", type: "application/pdf" },
    );
    expect(res.status).toBe(201);
    const rev = (await res.json()) as { revision_id: string; sha: string };
    expect(rev.sha).toBe(await sha256Hex(PDF_B));
    expect(w.s.runtime.authority.store.get("document", doc.id)?.fields.current_revision_id).toBe(
      rev.revision_id,
    );
    expect((await w.admin.fetch(`/blobs/${rev.sha}`)).status).toBe(404);
    const detail = (await (await w.admin.fetch(`/api/documents/restricted/${doc.id}`)).json()) as {
      document: { current_revision: { id: string }; revisions: number };
      revisions: Array<{ id: string; note: string | null }>;
    };
    expect(detail.document.current_revision.id).toBe(rev.revision_id);
    expect(detail.document.revisions).toBe(2);
    expect(detail.revisions.map((r) => r.id)).toEqual([rev.revision_id, doc.revision_id]);
    expect(detail.revisions[0]?.note).toBe("New safety relay");
    expect(events(w, "document_revision_added")).toHaveLength(2);

    // no file, a JSON body, an oversized file: refused
    expect((await multipart(w.admin, `/api/admin/documents/${doc.id}/revisions`, {})).status).toBe(
      400,
    );
    expect(
      (
        await w.admin.fetch(`/api/admin/documents/${doc.id}/revisions`, {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(400);
    const big = new Uint8Array(25 * 1024 * 1024 + 1);
    const tooBig = await multipart(
      w.admin,
      `/api/admin/documents/${doc.id}/revisions`,
      {},
      { bytes: big, name: "big.pdf", type: "application/pdf" },
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ error: "too_large", max_mb: 25 });
    expect(
      (
        await multipart(
          w.admin,
          `/api/admin/documents/${ulid()}/revisions`,
          {},
          { bytes: PDF, name: "a.pdf", type: "application/pdf" },
        )
      ).status,
    ).toBe(404);
  });

  it("the file's type is not the client's word alone: a missing one falls back to the bytes, then the name (contracts §130)", async () => {
    const w = await world();
    const create = async (name: string, type: string, bytes: Uint8Array) => {
      const res = await multipart(
        w.admin,
        "/api/admin/documents",
        { site_id: w.site, title: name, kind: "drawing", access_class: "restricted" },
        { bytes, name, type },
      );
      expect(res.status, name).toBe(201);
      const created = (await res.json()) as { revision_id: string; sha: string };
      const fields = w.s.runtime.authority.store.get(
        "document_revision",
        created.revision_id,
      )?.fields;
      return { mime: fields?.mime, blob: getBlobRow(w.s.runtime.db, created.sha)?.mime };
    };
    // Bun's formData() gives a part named MANUAL.PDF no type at all
    expect(await create("MANUAL.PDF", "", PDF)).toEqual({
      mime: "application/pdf",
      blob: "application/pdf",
    });
    // a generic label is no better than none
    expect(await create("Wiring.Pdf", "application/octet-stream", PDF_B)).toEqual({
      mime: "application/pdf",
      blob: "application/pdf",
    });
    // an unknown name and no type: the generic type, as before (an extension Bun's own table lacks too)
    const other = new TextEncoder().encode("shop floor notes");
    expect(await create("notes.lkx9", "", other)).toEqual({
      mime: "application/octet-stream",
      blob: "application/octet-stream",
    });
    // image bytes decide over a label that disagrees
    expect(await create("scan.pdf", "application/pdf", imageBytes("image/png", 200))).toEqual({
      mime: "image/png",
      blob: "image/png",
    });
  });

  it("general → restricted forgets it on every device and stops `/blobs`; restricted → general resends it", async () => {
    const w = await world();
    // a general document with a revision, uploaded by the technician through sync
    const sha = await sha256Hex(PDF);
    for (let i = 0; i * 4 * 1024 * 1024 < Math.max(PDF.byteLength, 1); i++) {
      const put = await w.tech.fetch(`/blobs/${sha}/chunks/${i}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: PDF,
      });
      expect(put.status).toBe(200);
    }
    const done = await w.tech.fetch(`/blobs/${sha}/complete`, {
      method: "POST",
      body: JSON.stringify({ size: PDF.byteLength, mime: "application/pdf" }),
    });
    expect(done.status).toBe(200);
    await w.tech.sync();
    const at = w.s.clock.now();
    const doc = await w.tech.node.localWrite({
      entity: "document",
      kind: "create",
      payload: { site_id: w.site, title: "Press manual", created_at: at, updated_at: at },
    });
    const rev = await w.tech.node.localWrite({
      entity: "document_revision",
      kind: "append",
      payload: {
        document_id: doc.entity_id,
        blob_sha: sha,
        file_name: "press.pdf",
        mime: "application/pdf",
        size: PDF.byteLength,
        by: w.tech.person_id,
        at,
      },
    });
    expect((await w.tech.sync()).push?.rejected).toEqual([]);
    for (const c of [w.operator, w.manager]) await c.sync();
    expect(w.operator.node.replica.get("document", doc.entity_id)).toBeDefined();
    const photo = await w.operator.fetch(`/blobs/${sha}`);
    expect(photo.status).toBe(200);
    // a document's file is never kept by an HTTP cache: it may become restricted
    expect(photo.headers.get("cache-control")).toBe("private, no-store");

    w.s.clock.advance(1000);
    const moved = await w.admin.fetch(`/api/admin/documents/${doc.entity_id}`, {
      method: "PATCH",
      body: JSON.stringify({ access_class: "restricted" }),
    });
    expect(moved.status).toBe(204);
    expect(events(w, "document_access_set").map((e) => e.detail)).toEqual([
      { document_id: doc.entity_id, access_class: "restricted" },
    ]);
    for (const c of [w.tech, w.manager, w.operator]) {
      const out = await c.sync();
      expect(
        out.pull?.forget.map((f) => `${f.entity}/${f.entity_id}`).sort(),
        `${c.role} forget`,
      ).toEqual([`document/${doc.entity_id}`, `document_revision/${rev.entity_id}`].sort());
      expect(c.node.replica.get("document", doc.entity_id)).toBeUndefined();
      expect(c.node.replica.get("document_revision", rev.entity_id)).toBeUndefined();
      // the uploader too: `/blobs` stops at that commit
      expect((await c.fetch(`/blobs/${sha}`)).status, c.role).toBe(404);
    }
    // it is a restricted document now: the admin lists it, the uploader has no grant
    const listed = (await (await w.admin.fetch("/api/documents/restricted")).json()) as {
      documents: Array<{ id: string }>;
    };
    expect(listed.documents.map((d) => d.id)).toEqual([doc.entity_id]);
    expect((await w.tech.fetch(fileUrl(doc.entity_id, rev.entity_id))).status).toBe(403);
    // a phone cannot move it back, change it or link it
    await w.tech.node.localWrite({
      entity: "document",
      entity_id: doc.entity_id,
      kind: "update",
      payload: { access_class: "general", updated_at: w.s.clock.now() },
    });
    const pushed = await w.tech.sync();
    expect(pushed.push?.rejected.map((r) => r.reason)).toEqual([
      expect.stringMatching(/restricted_server_only|not found/),
    ]);

    w.s.clock.advance(1000);
    const back = await w.admin.fetch(`/api/admin/documents/${doc.entity_id}`, {
      method: "PATCH",
      body: JSON.stringify({ access_class: "general", title: "Press manual (public)" }),
    });
    expect(back.status).toBe(204);
    for (const c of [w.manager, w.operator]) {
      const out = await c.sync();
      expect(
        out.pull?.resend.map((r) => `${r.entity}/${r.entity_id}`).sort(),
        `${c.role} resend`,
      ).toEqual([`document/${doc.entity_id}`, `document_revision/${rev.entity_id}`].sort());
      expect(c.node.replica.get("document", doc.entity_id)?.fields.title).toBe(
        "Press manual (public)",
      );
    }
    expect((await w.operator.fetch(`/blobs/${sha}`)).status).toBe(200);
    expect(events(w, "document_updated").map((e) => e.detail)).toEqual([
      { document_id: doc.entity_id, fields: ["title"] },
    ]);
    // no change: 204 and no audit row
    const same = await w.admin.fetch(`/api/admin/documents/${doc.entity_id}`, {
      method: "PATCH",
      body: JSON.stringify({ access_class: "general" }),
    });
    expect(same.status).toBe(204);
    expect(events(w, "document_access_set")).toHaveLength(2);
  });

  it("the audit log lists the new kinds for Settings → Security", async () => {
    const w = await world();
    const doc = await createRestricted(w);
    await grant(w, doc.id, w.tech.person_id);
    await w.tech.fetch(fileUrl(doc.id, doc.revision_id));
    await w.operator.fetch(fileUrl(doc.id, doc.revision_id));
    const res = await w.admin.fetch("/api/admin/audit");
    const kinds = ((await res.json()) as { events: AuditEvent[] }).events.map((e) => e.what);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "document_created",
        "document_revision_added",
        "document_grant_added",
        "document_opened",
        "document_refused",
      ]),
    );
  });

  it("Content-Disposition keeps the exact name beside an ASCII fallback", () => {
    expect(contentDisposition("plan.pdf")).toBe(
      `inline; filename="plan.pdf"; filename*=UTF-8''plan.pdf`,
    );
    expect(contentDisposition('Schéma "A".pdf')).toBe(
      `inline; filename="Sch_ma _A_.pdf"; filename*=UTF-8''Sch%C3%A9ma%20%22A%22.pdf`,
    );
  });
});
