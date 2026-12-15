import { expect, test } from "@playwright/test";
import { serverOnly } from "./helpers.ts";

test("GET /api/health returns JSON with a version", async ({ request }) => {
  serverOnly();
  const res = await request.get("/api/health");
  expect(res.ok()).toBe(true);
  expect(res.headers()["content-type"]).toContain("application/json");
  const body = (await res.json()) as Record<string, unknown>;
  expect(typeof body.version).toBe("string");
  expect(typeof body.fingerprint).toBe("string");
});

test("the footer health widget shows the server version", async ({ page }) => {
  serverOnly();
  await page.goto("/");
  const health = page.locator(".health");
  await expect(health).toHaveAttribute("data-status", "ok");
  await expect(health).toContainText(/v\d+\.\d+\.\d+/);
});

test("GET /health is a server-rendered page without sign-in (contracts §51)", async ({
  request,
}) => {
  serverOnly();
  const res = await request.get("/health");
  expect(res.ok()).toBe(true);
  expect(res.headers()["content-type"]).toContain("text/html");
  expect(res.headers()["cache-control"]).toBe("no-store");
  const html = await res.text();
  const api = (await (await request.get("/api/health")).json()) as {
    version: string;
    instance_id: string;
    fingerprint: string;
    min_client_version: string;
  };
  expect(html).toContain("LineKeeper Up");
  expect(html).toContain(`<code>${api.version}</code>`);
  expect(html).toContain(api.instance_id);
  expect(html).toContain(api.fingerprint);
  expect(html).toContain(api.min_client_version);
  expect(html).toContain("https://127.0.0.1:");
  expect(html).toContain("Last snapshot");
  expect(html).toContain("Uptime");
  // Not the SPA: no bundle, no script.
  expect(html).not.toContain("<script");
});
