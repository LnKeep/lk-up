// Contracts §74.1: the largest file comes from `org.settings.max_file_mb` (1–200, default 25).
// The blob upload's `complete` and both restricted uploads refuse above it with
// `413 { error: "too_large", max_mb }` and accept below it; the cap is 200 MB whatever the
// setting says; a lowered limit leaves stored files alone. Bun's body limit is server-wide, so the
// app refuses a declared body above the old 128 MiB on every route but the restricted uploads.

import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILE_BYTES_CAP } from "@lkup/schema";
import { sha256Hex } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BODY_MAX, isFileUploadPath, MAX_CHUNK_BYTES, REQUEST_BODY_MAX } from "./blobs.ts";
import {
  createTestServer,
  FIRST_INVITE,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const MB = 1024 * 1024;
const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function server(): Promise<{ s: TestServer; admin: TestClient }> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  return { s, admin };
}

/** Replaces the org's settings (instance-signed, like Settings → Organization through sync). */
async function setOrgSettings(s: TestServer, settings: Record<string, unknown>) {
  const org = [...s.runtime.authority.store.scan("org")][0];
  if (!org) throw new Error("no org");
  s.clock.advance(1000);
  return s.runtime.instanceOps([
    {
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings, updated_at: s.runtime.now() },
    },
  ]);
}

/** Distinct bytes of `size` (a different hash per call). */
let salt = 0;
function bytesOf(size: number): Uint8Array {
  const out = new Uint8Array(size);
  salt += 1;
  for (let i = 0; i < size; i += 4096) out[i] = (i / 4096 + salt) % 251;
  out[0] = salt % 256;
  return out;
}

async function uploadChunks(client: TestClient, data: Uint8Array): Promise<string> {
  const sha = await sha256Hex(data);
  let index = 0;
  for (let offset = 0; offset < data.byteLength; offset += MAX_CHUNK_BYTES) {
    const res = await client.fetch(`/blobs/${sha}/chunks/${index}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: data.slice(offset, offset + MAX_CHUNK_BYTES),
    });
    expect(res.status).toBe(200);
    index += 1;
  }
  return sha;
}

function complete(client: TestClient, sha: string, size: number): Promise<Response> {
  return client.fetch(`/blobs/${sha}/complete`, {
    method: "POST",
    body: JSON.stringify({ size, mime: "application/pdf" }),
  });
}

async function multipart(
  client: TestClient,
  path: string,
  fields: Record<string, string>,
  bytes: Uint8Array,
) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new File([bytes as BlobPart], "manual.pdf", { type: "application/pdf" }));
  return client.server.app.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${client.token}` },
    body: form,
  });
}

describe("the blob upload follows the org's file limit (contracts §74.1)", () => {
  it("25 MB without a setting: 25 MB passes, one byte more is too_large with max_mb 25", async () => {
    const { s, admin } = await server();
    expect(s.runtime.maxFileBytes()).toBe(25 * MB);
    const big = bytesOf(25 * MB + 1);
    const sha = await uploadChunks(admin, big);
    const refused = await complete(admin, sha, big.byteLength);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "too_large", max_mb: 25 });
    const fits = bytesOf(25 * MB);
    const ok = await complete(admin, await uploadChunks(admin, fits), fits.byteLength);
    expect(ok.status).toBe(200);
  });

  it("an admin sets 1 MB: 2 MB is refused with the number, 0.5 MB is accepted; stored files stay", async () => {
    const { s, admin } = await server();
    const earlier = bytesOf(3 * MB);
    const earlierSha = await uploadChunks(admin, earlier);
    expect((await complete(admin, earlierSha, earlier.byteLength)).status).toBe(200);

    expect((await setOrgSettings(s, { max_file_mb: 1 })).rejected).toEqual([]);
    expect(s.runtime.maxFileBytes()).toBe(MB);
    const two = bytesOf(2 * MB);
    const refused = await complete(admin, await uploadChunks(admin, two), two.byteLength);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "too_large", max_mb: 1 });
    const half = bytesOf(MB / 2);
    const ok = await complete(admin, await uploadChunks(admin, half), half.byteLength);
    expect(ok.status).toBe(200);
    // Lowering the limit never touches what is stored.
    expect(s.runtime.blobs.has(earlierSha)).toBe(true);
    expect((await admin.fetch(`/blobs/${earlierSha}`, { method: "HEAD" })).status).toBe(200);
  });

  it("raising the limit to 100 MB lets a 30 MB file through", async () => {
    const { s, admin } = await server();
    await setOrgSettings(s, { max_file_mb: 100 });
    const data = bytesOf(30 * MB);
    const ok = await complete(admin, await uploadChunks(admin, data), data.byteLength);
    expect(ok.status).toBe(200);
  });

  it("the schema refuses a limit above 200 or below 1; the server never goes above 200 MB", async () => {
    const { s, admin } = await server();
    expect((await setOrgSettings(s, { max_file_mb: 201 })).rejected).not.toEqual([]);
    expect((await setOrgSettings(s, { max_file_mb: 0 })).rejected).not.toEqual([]);
    expect((await setOrgSettings(s, { max_file_mb: 200 })).rejected).toEqual([]);
    expect(s.runtime.maxFileBytes()).toBe(MAX_FILE_BYTES_CAP);
    // 200 MB + 1 byte of chunks, as sparse files (no disk is filled): too_large before a read.
    const sha = "e".repeat(64);
    const sparseChunks = () => {
      const dir = s.runtime.blobs.tmpDir(sha);
      mkdirSync(dir, { recursive: true });
      const count = MAX_FILE_BYTES_CAP / MAX_CHUNK_BYTES;
      for (let i = 0; i < count; i++) {
        writeFileSync(join(dir, String(i)), "");
        truncateSync(join(dir, String(i)), MAX_CHUNK_BYTES);
      }
      writeFileSync(join(dir, String(count)), "x");
    };
    sparseChunks();
    const refused = await complete(admin, sha, MAX_FILE_BYTES_CAP + 1);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "too_large", max_mb: 200 });
    // A caller that asks for more than the cap still gets the cap.
    sparseChunks();
    expect(
      await s.runtime.blobs.complete(sha, MAX_FILE_BYTES_CAP + 1, 10 * MAX_FILE_BYTES_CAP),
    ).toEqual({
      ok: false,
      error: "too_large",
    });
  });
});

describe("the restricted upload follows the org's file limit (contracts §74.1, §50)", () => {
  it("create and new revision: 2 MB refused with max_mb 1, 0.5 MB accepted", async () => {
    const { s, admin } = await server();
    await setOrgSettings(s, { max_file_mb: 1 });
    const fields = {
      site_id: mainSiteId(s),
      title: "Press 7 wiring",
      kind: "drawing",
      access_class: "restricted",
    };
    const refused = await multipart(admin, "/api/admin/documents", fields, bytesOf(2 * MB));
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ error: "too_large", max_mb: 1 });
    const created = await multipart(admin, "/api/admin/documents", fields, bytesOf(MB / 2));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const path = `/api/admin/documents/${id}/revisions`;
    const big = await multipart(admin, path, {}, bytesOf(2 * MB));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large", max_mb: 1 });
    expect((await multipart(admin, path, {}, bytesOf(MB / 2))).status).toBe(201);
  });

  it("a 30 MB restricted file passes once the limit is 50 MB (was refused at 25)", async () => {
    const { s, admin } = await server();
    const fields = {
      site_id: mainSiteId(s),
      title: "Big drawing",
      kind: "drawing",
      access_class: "restricted",
    };
    const data = bytesOf(30 * MB);
    const before = await multipart(admin, "/api/admin/documents", fields, data);
    expect(before.status).toBe(413);
    expect(await before.json()).toEqual({ error: "too_large", max_mb: 25 });
    await setOrgSettings(s, { max_file_mb: 50 });
    expect((await multipart(admin, "/api/admin/documents", fields, data)).status).toBe(201);
  });
});

describe("request bodies (contracts §74.1: Bun's limit is server-wide)", () => {
  it("Bun allows the 200 MB cap plus room; other routes keep the old 128 MiB", () => {
    expect(REQUEST_BODY_MAX).toBeGreaterThan(MAX_FILE_BYTES_CAP);
    expect(DEFAULT_BODY_MAX).toBe(128 * MB);
    expect(isFileUploadPath("POST", "/api/admin/documents")).toBe(true);
    expect(
      isFileUploadPath("POST", "/api/admin/documents/01J0000000000000000000000/revisions"),
    ).toBe(true);
    // a device's PLC program or HMI export is one request too (contracts §152)
    expect(isFileUploadPath("POST", "/api/lk/v1/files")).toBe(true);
    expect(isFileUploadPath("POST", "/api/lk/v1/events")).toBe(false);
    expect(isFileUploadPath("PATCH", "/api/admin/documents/01J0000000000000000000000")).toBe(false);
    expect(isFileUploadPath("POST", "/sync/push")).toBe(false);
    expect(isFileUploadPath("PUT", "/blobs/abc/chunks/0")).toBe(false);
  });

  it("a declared body above 128 MiB is 413 too_large on another route, not on the restricted upload", async () => {
    const { admin } = await server();
    const declared = String(DEFAULT_BODY_MAX + 1);
    const push = await admin.server.app.request("/sync/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.token}`, "Content-Length": declared },
      body: "{}",
    });
    expect(push.status).toBe(413);
    expect(await push.json()).toEqual({ error: "too_large" });
    // The restricted upload gets past the guard and answers with the org's limit instead.
    const upload = await admin.server.app.request("/api/admin/documents", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "multipart/form-data; boundary=x",
        "Content-Length": declared,
      },
      body: "--x--",
    });
    expect(upload.status).toBe(413);
    expect(await upload.json()).toEqual({ error: "too_large", max_mb: 25 });
  });
});
