// Contracts §31: `PUT /api/admin/backup/target`, `POST /api/admin/backup/keys` and the `backups`
// readout of `GET /api/admin/server` — admin only, audited.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { COPY_FOLDER } from "../backup/copier.ts";
import { decryptKeys, KEYS_MAGIC } from "../backup/keys.ts";
import type { BackupsStatus } from "../backup/service.ts";
import { bootstrap } from "../bootstrap.ts";
import type { AuditEvent } from "./audit.ts";
import {
  createTestServer,
  FINGERPRINT,
  FIRST_INVITE,
  inviteFor,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-routes-"));
  dirs.push(dir);
  return dir;
}
async function server(withKeys = false): Promise<TestServer> {
  let dir: string | undefined;
  let instanceId: string | undefined;
  if (withKeys) {
    dir = tempDir();
    instanceId = (await bootstrap(dir, { hostname: "plant-pc", lanIps: ["192.168.1.20"] }))
      .instanceId;
  }
  const s = await createTestServer({ dir, instanceId });
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PASS = "a long enough passphrase";

function put(client: TestClient, body: unknown): Promise<Response> {
  return client.fetch("/api/admin/backup/target", { method: "PUT", body: JSON.stringify(body) });
}

async function audited(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

/** `GET /api/admin/server` needs `serverInfo` (serve.ts); the testkit app has none. */
async function serverInfo(s: TestServer, admin: TestClient): Promise<Record<string, unknown>> {
  const app = createApp({
    version: "0.9.0-test",
    schemaVersion: 1,
    instanceId: s.instanceId,
    epoch: () => s.runtime.epoch,
    fingerprint: FINGERPRINT,
    mode: "authority",
    web: null,
    sync: s.runtime,
    serverInfo: { dataDir: s.dir, san: [], port: 8420, host: "0.0.0.0" },
  });
  const res = await app.request("/api/admin/server", { headers: admin.headers() });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("backup endpoints (contracts §31)", () => {
  it("admin only: a technician is refused, a missing session is 401", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    expect((await put(tech, { path: null })).status).toBe(403);
    const keys = await tech.fetch("/api/admin/backup/keys", {
      method: "POST",
      body: JSON.stringify({ passphrase: PASS }),
    });
    expect(keys.status).toBe(403);
    const anonymous = await s.app.request("/api/admin/backup/target", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: null }),
    });
    expect(anonymous.status).toBe(401);
    s.runtime.restoring = true;
    expect((await put(admin, { path: null })).status).toBe(503);
    s.runtime.restoring = false;
  });

  it("PUT target: checks the folder, starts a copy, is audited; null stops the copies", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    for (const body of [{}, { path: 42 }, { path: "" }, "not json"]) {
      const res = await admin.fetch("/api/admin/backup/target", {
        method: "PUT",
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const relative = await put(admin, { path: "backups/nas" });
    expect(relative.status).toBe(400);
    expect(await relative.json()).toEqual({ error: "path_not_writable", reason: "not_absolute" });
    const missing = await put(admin, { path: join(tempDir(), "unplugged") });
    expect(await missing.json()).toEqual({ error: "path_not_writable", reason: "not_found" });
    const inside = await put(admin, { path: s.dir });
    expect(await inside.json()).toEqual({ error: "path_not_writable", reason: "inside_data_dir" });

    const target = tempDir();
    const res = await put(admin, { path: ` ${target} ` });
    expect(res.status).toBe(200);
    const status = (await res.json()) as BackupsStatus;
    expect(status).toMatchObject({
      target,
      last_copy_at: null,
      last_copy_error: null,
      keys_saved_at: null,
    });
    // The copy it started: the catch-up snapshot, then the folder.
    await s.runtime.backups.settled();
    expect(existsSync(join(target, COPY_FOLDER, s.instanceId, "manifest.json"))).toBe(true);
    const info = await serverInfo(s, admin);
    expect(info.platform).toBe(process.platform);
    // Plan 4.3 item 7: the recovery readout appears only after a restore (runtime.test.ts).
    expect(info.recovery).toBeNull();
    expect(info.backups).toEqual({
      last_snapshot_at: expect.any(Number),
      next_snapshot_at: expect.any(Number),
      last_snapshot_error: null,
      target,
      last_copy_at: s.clock.now(),
      last_copy_error: null,
      keys_saved_at: null,
    });
    expect((await audited(admin, "backup_target_set"))[0]?.detail).toEqual({ path: target });

    const cleared = await put(admin, { path: null });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as BackupsStatus).target).toBeNull();
    expect(await audited(admin, "backup_target_cleared")).toHaveLength(1);
  });

  it("POST keys: the encrypted file as a download, keys_saved_at, audit keys_exported", async () => {
    const s = await server(true);
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await serverInfo(s, admin)).backups).toMatchObject({ keys_saved_at: null });
    const short = await admin.fetch("/api/admin/backup/keys", {
      method: "POST",
      body: JSON.stringify({ passphrase: "too short" }),
    });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "passphrase_too_short", min_length: 12 });
    const invalid = await admin.fetch("/api/admin/backup/keys", { method: "POST", body: "{}" });
    expect(invalid.status).toBe(400);

    const res = await admin.fetch("/api/admin/backup/keys", {
      method: "POST",
      body: JSON.stringify({ passphrase: PASS }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="lkup-keys-${s.instanceId}.lkupkeys"`,
    );
    const text = await res.text();
    expect(text.startsWith(KEYS_MAGIC)).toBe(true);
    const payload = await decryptKeys(text, PASS);
    expect(payload.instance_id).toBe(s.instanceId);
    expect(Buffer.from(payload.files["ca.key"], "base64").toString()).toBe(
      readFileSync(join(s.dir, "ca.key"), "utf8"),
    );
    expect((await serverInfo(s, admin)).backups).toMatchObject({ keys_saved_at: s.clock.now() });
    const events = await audited(admin, "keys_exported");
    expect(events).toHaveLength(1);
    expect(events[0]?.who).toBe(admin.person_id);
    expect(events[0]?.detail).toEqual({ file: `lkup-keys-${s.instanceId}.lkupkeys` });
    // The passphrase itself is never recorded anywhere.
    expect(JSON.stringify(await (await admin.fetch("/api/admin/audit")).json())).not.toContain(
      PASS,
    );
  });

  it("POST keys without the key files (not a bootstrapped data directory) is 409 keys_missing", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const res = await admin.fetch("/api/admin/backup/keys", {
      method: "POST",
      body: JSON.stringify({ passphrase: PASS }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "keys_missing",
      missing: ["instance.key", "ca.key", "ca.crt", "config.json"],
    });
  });
});
