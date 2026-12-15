// Contracts §51: `PATCH /api/admin/server { extra_sans }` — admin only, validated, stored in the
// server's own config.json, the leaf reissued, audited; `GET /api/admin/server` reports the
// setting, the environment's names, the SAN set in use and the leaf's expiry.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAddressBook } from "../addresses.ts";
import { createApp } from "../app.ts";
import { bootstrap, FILES, readConfig } from "../bootstrap.ts";
import { readSan } from "../certs.ts";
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
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOST = "plant-pc";
const LAN = ["192.168.1.20"];

/** A server over a bootstrapped data directory, with the address book of serve.ts. */
async function serverWithAddresses(envSans: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "lkup-addr-routes-"));
  dirs.push(dir);
  const boot = await bootstrap(dir, { hostname: HOST, lanIps: LAN, extraSans: envSans });
  const s = await createTestServer({ dir, instanceId: boot.instanceId });
  servers.push(s);
  const addresses = createAddressBook({
    dataDir: dir,
    instanceId: boot.instanceId,
    hostname: HOST,
    lanIps: LAN,
    initial: boot,
  });
  const app = createApp({
    version: "0.12.0-test",
    schemaVersion: 1,
    instanceId: s.instanceId,
    epoch: () => s.runtime.epoch,
    fingerprint: FINGERPRINT,
    mode: "authority",
    web: null,
    sync: s.runtime,
    caCertPem: boot.tls.caCertPem,
    serverInfo: { dataDir: dir, san: boot.san, port: 8420, host: "0.0.0.0", addresses },
  });
  return { s, dir, boot, app };
}

async function patch(
  app: ReturnType<typeof createApp>,
  client: TestClient | null,
  body: unknown,
): Promise<Response> {
  return await app.request("/api/admin/server", {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(client ? client.headers() : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function audited(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

describe("PATCH /api/admin/server (contracts §51)", () => {
  it("admin only; 401 without a session; 503 while restoring; 404 on a server without the address book", async () => {
    const { s, app } = await serverWithAddresses();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    expect((await patch(app, tech, { extra_sans: [] })).status).toBe(403);
    expect((await patch(app, null, { extra_sans: [] })).status).toBe(401);
    s.runtime.restoring = true;
    expect((await patch(app, admin, { extra_sans: [] })).status).toBe(503);
    s.runtime.restoring = false;
    // The testkit's own app has no serverInfo at all.
    const bare = await s.app.request("/api/admin/server", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...admin.headers() },
      body: JSON.stringify({ extra_sans: [] }),
    });
    expect(bare.status).toBe(404);
  });

  it("validates the body and every entry; nothing is stored on a refusal", async () => {
    const { s, app, dir } = await serverWithAddresses();
    const admin = await pairClient(s, FIRST_INVITE);
    for (const body of [{}, { extra_sans: "cmms.lan" }, { extra_sans: [1] }, "not json", []]) {
      const res = await patch(app, admin, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const bad = await patch(app, admin, {
      extra_sans: ["cmms.plant.lan", "https://cmms.plant.lan", "plant pc"],
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: "invalid_address",
      invalid: ["https://cmms.plant.lan", "plant pc"],
    });
    const many = await patch(app, admin, {
      extra_sans: Array.from({ length: 21 }, (_, i) => `h${i}.lan`),
    });
    expect(many.status).toBe(400);
    expect(await many.json()).toEqual({ error: "too_many", max: 20, invalid: ["h20.lan"] });
    expect(readConfig(join(dir, FILES.config)).extra_sans).toBeUndefined();
    expect(await audited(admin, "addresses_set")).toEqual([]);
  });

  it("stores the list, reissues the leaf, answers the readout, is audited; GET agrees", async () => {
    const { s, app, dir, boot } = await serverWithAddresses(["host.docker.internal", "bad host"]);
    const admin = await pairClient(s, FIRST_INVITE);
    const before = (await (
      await app.request("/api/admin/server", { headers: admin.headers() })
    ).json()) as Record<string, unknown>;
    expect(before).toMatchObject({
      extra_sans: [],
      extra_sans_env: ["host.docker.internal", "bad host"],
      extra_sans_invalid: ["bad host"],
      extra_sans_max: 20,
      certificate_pending: false,
      certificate_not_after: boot.leafNotAfter.getTime(),
    });
    expect(before.san).toEqual(boot.san);
    expect(before.addresses).toContain("https://host.docker.internal:8420/");
    const leafBefore = readFileSync(join(dir, FILES.serverCert), "utf8");

    const res = await patch(app, admin, { extra_sans: [" CMMS.tail1234.ts.net", "100.101.1.2"] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      version: "0.12.0-test",
      extra_sans: ["cmms.tail1234.ts.net", "100.101.1.2"],
      extra_sans_env: ["host.docker.internal", "bad host"],
      certificate_pending: false,
    });
    expect(body.san).toEqual(
      expect.arrayContaining([
        { type: "dns", value: "cmms.tail1234.ts.net" },
        { type: "ip", value: "100.101.1.2" },
        { type: "dns", value: "host.docker.internal" },
        { type: "ip", value: "192.168.1.20" },
      ]),
    );
    expect(body.addresses).toEqual(
      expect.arrayContaining([
        "https://100.101.1.2:8420/",
        "https://cmms.tail1234.ts.net:8420/",
        "https://192.168.1.20:8420/",
      ]),
    );
    // The fingerprint never moves; the leaf on disk carries the new names.
    expect(body.fingerprint).toBe(FINGERPRINT);
    expect(readConfig(join(dir, FILES.config)).extra_sans).toEqual([
      "cmms.tail1234.ts.net",
      "100.101.1.2",
    ]);
    const leafAfter = readFileSync(join(dir, FILES.serverCert), "utf8");
    expect(leafAfter).not.toBe(leafBefore);
    expect(readSan(leafAfter)).toContainEqual({ type: "dns", value: "cmms.tail1234.ts.net" });

    const after = (await (
      await app.request("/api/admin/server", { headers: admin.headers() })
    ).json()) as Record<string, unknown>;
    expect(after.extra_sans).toEqual(["cmms.tail1234.ts.net", "100.101.1.2"]);
    expect(after.san).toEqual(body.san);

    const events = await audited(admin, "addresses_set");
    expect(events).toHaveLength(1);
    expect(events[0]?.who).toBe(admin.person_id);
    expect(events[0]?.detail).toEqual({
      extra_sans: ["cmms.tail1234.ts.net", "100.101.1.2"],
      reissued: true,
    });

    // The same list again: stored, not reissued, still audited.
    const same = await patch(app, admin, { extra_sans: ["100.101.1.2", "cmms.tail1234.ts.net"] });
    expect(same.status).toBe(200);
    expect(readFileSync(join(dir, FILES.serverCert), "utf8")).toBe(leafAfter);
    expect((await audited(admin, "addresses_set"))[0]?.detail).toEqual({
      extra_sans: ["100.101.1.2", "cmms.tail1234.ts.net"],
      reissued: false,
    });

    // The health page names the new address as soon as it is served.
    const health = await app.request("/health");
    expect(await health.text()).toContain("https://cmms.tail1234.ts.net:8420/");
  });
});
