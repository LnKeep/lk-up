import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AppContext, createApp } from "./app.ts";
import { createCa } from "./certs.ts";
import { dirWebSource, IMMUTABLE_CACHE, NO_CACHE, WEB_BUILD_NOT_FOUND_HTML } from "./static.ts";

const HEALTH_KEYS = [
  "version",
  "schema_v",
  "instance_id",
  "epoch",
  "fingerprint",
  "mode",
  "seq_high",
  "journal_exported_seq",
  "journal_exported_at",
  "log_floor_seq",
  "min_client_version",
];

let webDir: string;

const baseCtx: Omit<AppContext, "web"> = {
  version: "0.1.0",
  schemaVersion: 1,
  instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  epoch: () => "01ARZ3NDEKTSV4RRFFQ69G5FAW",
  fingerprint: "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
  mode: "authority",
};

beforeAll(() => {
  webDir = mkdtempSync(join(tmpdir(), "lkup-web-"));
  mkdirSync(join(webDir, "assets"));
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>t</title><div id=app></div>");
  writeFileSync(join(webDir, "assets", "app-abc123.js"), "console.log('hi')");
  writeFileSync(join(webDir, "manifest.webmanifest"), "{}");
});

afterAll(() => {
  rmSync(webDir, { recursive: true, force: true });
});

describe("GET /api/health", () => {
  const app = createApp({ ...baseCtx, web: null });

  it("returns the contract shape in the contract order", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(HEALTH_KEYS);
    expect(body).toEqual({
      version: "0.1.0",
      schema_v: 1,
      instance_id: baseCtx.instanceId,
      epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
      fingerprint: baseCtx.fingerprint,
      mode: "authority",
      seq_high: 0,
      journal_exported_seq: 0,
      journal_exported_at: null,
      log_floor_seq: 0,
      min_client_version: "0.2.0",
    });
  });

  it("reports the configured minimum client version as the last key", async () => {
    const raised = createApp({ ...baseCtx, web: null, minClientVersion: "0.3.0" });
    const body = (await (await raised.request("/api/health")).json()) as Record<string, unknown>;
    expect(Object.keys(body).at(-1)).toBe("min_client_version");
    expect(body.min_client_version).toBe("0.3.0");
    // The health endpoint itself is never gated: an old client must be able to learn the minimum.
    const old = await raised.request("/api/health", { headers: { "X-Lkup-Client": "0.1.0" } });
    expect(old.status).toBe(200);
  });

  it("carries X-Server-Time in unix milliseconds", async () => {
    const before = Date.now();
    const res = await app.request("/api/health");
    const header = res.headers.get("x-server-time");
    expect(header).toMatch(/^\d{13}$/);
    const value = Number(header);
    expect(value).toBeGreaterThanOrEqual(before);
    expect(value).toBeLessThanOrEqual(Date.now());
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers CORS preflight for the app origins only", async () => {
    const ok = await app.request("/api/health", {
      method: "OPTIONS",
      headers: {
        Origin: "capacitor://localhost",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization",
      },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
    expect(ok.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
    expect(ok.headers.get("access-control-allow-methods")).toMatch(/PUT/);
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:8420", "https://localhost"]) {
      const res = await app.request("/api/health", { headers: { Origin: origin } });
      expect(res.headers.get("access-control-allow-origin"), origin).toBe(origin);
    }
    const other = await app.request("/api/health", { headers: { Origin: "https://evil.example" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("lets the phone app send its own headers and read the server time (the invite sign-in)", async () => {
    for (const origin of ["capacitor://localhost", "https://localhost"]) {
      const pre = await app.request("/api/pair", {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers":
            "content-type,x-lkup-client,x-lkup-unsynced,authorization,last-event-id",
        },
      });
      expect(pre.status, origin).toBe(204);
      const allowed = (pre.headers.get("access-control-allow-headers") ?? "")
        .toLowerCase()
        .split(",");
      // `last-event-id` (contracts §175): the notification stream's reconnect with a cursor.
      for (const header of [
        "content-type",
        "x-lkup-client",
        "x-lkup-unsynced",
        "authorization",
        "last-event-id",
      ]) {
        expect(allowed, `${origin} ${header}`).toContain(header);
      }
    }
    const res = await app.request("/api/health", { headers: { Origin: "capacitor://localhost" } });
    const exposed = (res.headers.get("access-control-expose-headers") ?? "").toLowerCase();
    expect(exposed).toContain("x-server-time");
    expect(exposed).toContain("retry-after");
  });

  it("returns JSON 404 for unknown API, sync and blob paths (no SPA fallback)", async () => {
    for (const path of ["/api/nothing", "/sync/pull", "/blobs/abc", "/api"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type"), path).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(res.headers.get("x-server-time"), path).toMatch(/^\d{13}$/);
    }
    const post = await app.request("/work-orders", { method: "POST" });
    expect(post.status).toBe(404);
  });

  it("leaves /sync itself to the web app (the sync screen), unlike /sync/<path>", async () => {
    const withWeb = createApp({ ...baseCtx, web: dirWebSource(webDir) });
    const screen = await withWeb.request("/sync");
    expect(screen.status).toBe(200);
    expect(screen.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const api = await withWeb.request("/sync/nothing");
    expect(api.status).toBe(404);
    expect(api.headers.get("content-type")).toMatch(/^application\/json/);
  });
});

describe("static web build", () => {
  it("serves index.html with no-cache and hashed assets as immutable", async () => {
    const app = createApp({ ...baseCtx, web: dirWebSource(webDir) });

    const index = await app.request("/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(index.headers.get("cache-control")).toBe(NO_CACHE);
    expect(index.headers.get("x-server-time")).toMatch(/^\d{13}$/);
    expect(await index.text()).toContain("<div id=app>");

    const asset = await app.request("/assets/app-abc123.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("cache-control")).toBe(IMMUTABLE_CACHE);
    expect(asset.headers.get("content-length")).toBe(String("console.log('hi')".length));

    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("cache-control")).toBe(NO_CACHE);
    expect(manifest.headers.get("content-type")).toMatch(/^application\/manifest\+json/);
  });

  it("falls back to index.html for extension-less routes only", async () => {
    const app = createApp({ ...baseCtx, web: dirWebSource(webDir) });

    const route = await app.request("/work-orders/01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(route.status).toBe(200);
    expect(route.headers.get("cache-control")).toBe(NO_CACHE);
    expect(await route.text()).toContain("<div id=app>");

    const missingAsset = await app.request("/assets/missing.js");
    expect(missingAsset.status).toBe(404);
    const missingImage = await app.request("/logo.png");
    expect(missingImage.status).toBe(404);
  });

  it("answers HEAD with headers and no body", async () => {
    const app = createApp({ ...baseCtx, web: dirWebSource(webDir) });
    const res = await app.request("/assets/app-abc123.js", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE_CACHE);
    expect(await res.text()).toBe("");
  });

  it("never escapes the web root", async () => {
    const app = createApp({ ...baseCtx, web: dirWebSource(webDir) });
    for (const path of ["/..%2F..%2Fpackage.json", "/assets/..%2Findex.html", "/%00", "/a%5Cb"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
    }
  });

  it("serves the built-in page when no web build is available", async () => {
    const app = createApp({ ...baseCtx, web: null });
    const root = await app.request("/");
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await root.text()).toBe(WEB_BUILD_NOT_FOUND_HTML);

    const route = await app.request("/assets");
    expect(route.status).toBe(200);
    expect(await route.text()).toContain("Web build not found");

    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(404);
  });
});

describe("GET /api/trust/ca.crt", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

  it("serves the CA certificate as a download", async () => {
    const app = createApp({ ...baseCtx, web: null, caCertPem: pem });
    const res = await app.request("/api/trust/ca.crt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-x509-ca-cert");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="lkup-ca.crt"');
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe(pem);
  });

  it("is 404 when the server has no CA (tests, replica without TLS)", async () => {
    const app = createApp({ ...baseCtx, web: null });
    const res = await app.request("/api/trust/ca.crt");
    expect(res.status).toBe(404);
  });
});

describe("the trust downloads (contracts §51)", () => {
  const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

  it("serves the same PEM under a .pem name", async () => {
    const app = createApp({ ...baseCtx, web: null, caCertPem: pem });
    const res = await app.request("/api/trust/ca.pem");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-pem-file");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="lkup-ca.pem"');
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe(pem);
    expect((await app.request("/api/trust/lkup-ca.mobileconfig")).status).toBe(200);
  });

  it("serves an Apple profile carrying the CA, named after the host without a plant", async () => {
    const ca = await createCa(baseCtx.instanceId);
    const app = createApp({ ...baseCtx, web: null, caCertPem: ca.certPem, hostname: "plant-pc" });
    const res = await app.request("/api/trust/lkup-ca.mobileconfig");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-apple-aspen-config");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="lkup-ca.mobileconfig"',
    );
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const body = await res.text();
    expect(body).toContain("<string>com.apple.security.root</string>");
    expect(body).toContain(`<string>net.linekeeper.up.ca.${baseCtx.instanceId}</string>`);
    expect(body).toContain("<string>LineKeeper Up — plant-pc</string>");
    expect(body).toContain(ca.certPem.split("\n")[1]?.slice(0, 40) ?? "never");
  });

  it("both are 404 without a CA", async () => {
    const app = createApp({ ...baseCtx, web: null });
    expect((await app.request("/api/trust/ca.pem")).status).toBe(404);
    expect((await app.request("/api/trust/lkup-ca.mobileconfig")).status).toBe(404);
  });
});

describe("GET /health (contracts §51)", () => {
  it("is server-rendered HTML with the fields, no sign-in, never cached, not the SPA", async () => {
    const app = createApp({
      ...baseCtx,
      web: dirWebSource(webDir),
      minClientVersion: "0.3.0",
      startedAt: Date.now() - 2 * 86_400_000 - 3 * 3_600_000 - 4 * 60_000,
      serverInfo: {
        dataDir: "/data",
        san: [
          { type: "dns", value: "plant-pc" },
          { type: "ip", value: "192.168.1.20" },
          { type: "ip", value: "fd00::1" },
        ],
        port: 8420,
        host: "0.0.0.0",
      },
    });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).not.toContain("<div id=app>");
    expect(html).not.toContain("<script");
    for (const needle of [
      "LineKeeper Up",
      "<code>0.1.0</code>",
      "authority",
      baseCtx.instanceId,
      baseCtx.fingerprint,
      "https://plant-pc:8420/",
      "https://192.168.1.20:8420/",
      "https://[fd00::1]:8420/",
      "seq_high",
      "Journal export",
      "2 d 3 h 4 min",
      "Last snapshot",
      "<code>0.3.0</code>",
    ]) {
      expect(html, needle).toContain(needle);
    }
    // No session is needed and none is looked at: a bogus token changes nothing.
    const withToken = await app.request("/health", { headers: { Authorization: "Bearer nope" } });
    expect(withToken.status).toBe(200);
    // HEAD is fine too (a monitor's probe).
    expect((await app.request("/health", { method: "HEAD" })).status).toBe(200);
  });

  it("works without a runtime and without a web build (the counters read 0, the times —)", async () => {
    const app = createApp({ ...baseCtx, web: null });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<code>0</code> exported, <code>0</code> waiting");
    expect(html).toContain('<th scope="row">Uptime</th><td><code>—</code></td>');
    expect(html).toContain("<li>—</li>");
  });
});
