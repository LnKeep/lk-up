// The work order PDF (contracts §66) against the real server: a manager opens a work order and
// **PDF** downloads `<number>.pdf` (a `%PDF-` file); the list, narrowed by a search, gives the same
// sheet in a zip through **PDF (zip)**; Settings → Organization → **Print poster…** downloads the
// «Report a problem» poster; the poster's link opens `/report` with the site chosen. The routes
// refuse a technician the poster (managers and up) and an unknown work order (404).

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(page: Page, name: string, role: string): Promise<string> {
  const admin = smokeAdmin();
  const headers = { Authorization: `Bearer ${admin.token}` };
  const created = await page.request.post("/api/admin/people", { headers, data: { name, role } });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return ((await invite.json()) as { code: string }).code;
}

async function sessionToken(page: Page): Promise<string> {
  return (await page.evaluate(() => localStorage.getItem("lkup.session_token"))) ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("a manager downloads a work order's PDF, the list's zip and the report poster", async ({
  page,
}) => {
  test.slow();
  const admin = smokeAdmin();
  const title = `E2E ${RUN} PDF guard check`;
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { title, priority: "high" },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };

  await signInWith(page, await personWithInvite(page, `Mia PDF ${RUN}`, "manager"));

  // The work order page: PDF → <number>.pdf
  await page.goto(`/work-orders/${wo.work_order_id}`);
  await expect(page.getByTestId("wo-number")).toHaveText(wo.number, { timeout: 15_000 });
  // PDF is a row of the page's ⋯ menu (contracts §184.1).
  await page.getByTestId("page-menu").click();
  const sheet = page.waitForEvent("download");
  await page.getByTestId("wo-pdf").click();
  const file = await sheet;
  expect(file.suggestedFilename()).toBe(`${wo.number}.pdf`);
  const bytes = readFileSync(await file.path());
  expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  await expect(page.getByTestId("wo-pdf-note")).toHaveCount(0);

  // The list narrowed to this work order: PDF (zip) → one sheet named by the number
  await page.goto("/work-orders");
  await page.getByRole("button", { name: "All", exact: true }).click();
  await page.getByTestId("filter-bar").getByLabel("Search").fill(`E2E ${RUN} PDF`);
  await expect(page.getByTestId("wo-count")).toHaveText("1 work order");
  const zip = page.waitForEvent("download");
  await page.getByTestId("wo-pdf-zip").click();
  const zipFile = await zip;
  expect(zipFile.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.zip$/);
  const zipBytes = readFileSync(await zipFile.path());
  expect(zipBytes.subarray(0, 2).toString("latin1")).toBe("PK");
  expect(zipBytes.includes(Buffer.from(`${wo.number}.pdf`))).toBe(true);
  expect(zipBytes.includes(Buffer.from("skipped.txt"))).toBe(false);

  // Settings → Organization → Print poster…
  await page.goto("/settings/organization");
  const poster = page.getByTestId("report-poster");
  await expect(poster).toBeVisible({ timeout: 15_000 });
  const posterDownload = page.waitForEvent("download");
  await poster.getByTestId("report-poster-print").click();
  const posterFile = await posterDownload;
  expect(posterFile.suggestedFilename()).toMatch(/^lkup-report-poster-\d{4}-\d\d-\d\d\.pdf$/);
  expect(
    readFileSync(await posterFile.path())
      .subarray(0, 5)
      .toString("latin1"),
  ).toBe("%PDF-");

  // The routes themselves: an unknown work order is 404; a site the manager is not on is 403
  const token = await sessionToken(page);
  const headers = { Authorization: `Bearer ${token}` };
  const missing = await page.request.get("/api/work-orders/01ARZ3NDEKTSV4RRFFQ69G5FAV/pdf", {
    headers,
  });
  expect(missing.status()).toBe(404);
  const elsewhere = await page.request.get(
    "/api/report/poster.pdf?site=01ARZ3NDEKTSV4RRFFQ69G5FAV",
    { headers },
  );
  expect(elsewhere.status()).toBe(403);

  // The poster's link: /report with the site chosen (one site: no question; the page still loads)
  const site = admin.site_ids[0] ?? "";
  await page.goto(`/report?s=${site}`);
  await expect(page.getByRole("form", { name: "Report a problem" })).toBeVisible({
    timeout: 20_000,
  });
});

test("a technician gets the sheet but not the poster", async ({ page }) => {
  await signInWith(page, await personWithInvite(page, `Tom PDF ${RUN}`, "technician"));
  const admin = smokeAdmin();
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { title: `E2E ${RUN} PDF technician` },
  });
  expect(created.status()).toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };
  const headers = { Authorization: `Bearer ${await sessionToken(page)}` };
  const pdf = await page.request.get(`/api/work-orders/${wo.work_order_id}/pdf?lang=es`, {
    headers,
  });
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  expect((await pdf.body()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
  const site = admin.site_ids[0] ?? "";
  const poster = await page.request.get(`/api/report/poster.pdf?site=${site}`, { headers });
  expect(poster.status()).toBe(403);
});
