// The machine's bill of materials with quantities (plan 6.1 П2; contracts §80), against the real
// server: the smoke admin (a manager and up) makes three parts with stock and a machine, builds
// its BOM on the asset page with Add to BOM… (2 pc, 2.5 m, 4 pc), a technician on a phone-sized
// browser opens a work order on the machine and uses the BOM — one batch of three consumption
// movements — and the stock on the asset page drops by the quantities; the BOM's Export CSV and
// Settings → Export's bom.csv list the three lines.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, openBrowserAs, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

function adminToken(): string {
  return (JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode).token;
}

/** A person with a membership on the smoke site, and a one-time invite for them. */
async function technician(page: Page, name: string): Promise<string> {
  const headers = { Authorization: `Bearer ${adminToken()}` };
  const created = await page.request.post("/api/admin/people", {
    headers,
    data: { name, role: "technician" },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invited = await page.request.post("/api/admin/invites", {
    headers,
    data: { person_id },
  });
  expect(invited.status(), "POST /api/admin/invites").toBe(201);
  return ((await invited.json()) as { code: string }).code;
}

function idFromUrl(page: Page, prefix: string): string {
  const m = new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`).exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /${prefix}/<id> in ${page.url()}`);
  return m[1];
}

/** A part with a unit and a unit cost, and 10 of it received into the storeroom. */
async function partWithStock(page: Page, name: string, unit: string, cost: string) {
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel("Unit", { exact: true }).fill(unit);
  await form.getByLabel(/^Unit cost/).fill(cost);
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const id = idFromUrl(page, "parts");
  await expect(page.getByTestId("part-code")).toHaveText(/^P-\d{4,}$/, { timeout: 30_000 });
  const code = (await page.getByTestId("part-code").textContent()) ?? "";
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("10");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText(`10 ${unit}`);
  return { id, code, name };
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("a manager builds a BOM of three parts, a technician on a phone uses it on a work order, the stock drops, the CSV lists the lines", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const bearing = await partWithStock(page, `Bearing ${RUN}`, "pc", "12.5");
  const hose = await partWithStock(page, `Hose ${RUN}`, "m", "3.2");
  const seal = await partWithStock(page, `Seal ${RUN}`, "pc", "6.4");

  // The machine and its BOM, built on the asset page.
  const machineName = `Filler ${RUN}`;
  await page.goto("/assets/new");
  const assetForm = page.getByTestId("asset-form");
  await assetForm.getByLabel(/^Name/).fill(machineName);
  await assetForm.getByLabel(/^Kind/).selectOption("machine");
  await assetForm.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const machineId = idFromUrl(page, "assets");
  const section = page.getByTestId("asset-parts");
  await expect(section.getByRole("heading", { name: "Bill of materials" })).toBeVisible();
  await section.getByTestId("asset-bom-add").click();
  const adding = section.getByTestId("asset-parts-add");
  for (const [part, qty] of [
    [bearing, "2"],
    [hose, "2.5"],
    [seal, "4"],
  ] as const) {
    await adding.getByLabel("Find a part").fill(part.name);
    const pick = adding.getByTestId("bom-pick").filter({ hasText: part.name });
    await expect(pick).toHaveCount(1);
    await pick.getByRole("button", { name: "Choose" }).click();
    await adding.getByTestId("bom-qty").fill(qty);
    await adding.getByTestId("bom-qty-save").click();
    await expect(
      section.getByTestId("asset-bom-line").filter({ hasText: part.name }),
    ).toBeVisible();
  }
  await adding.getByRole("button", { name: "Done" }).click();
  const lines = section.getByTestId("asset-bom-line");
  await expect(lines).toHaveCount(3);
  await expect(lines.filter({ hasText: hose.name }).getByTestId("asset-bom-qty")).toHaveText(
    "2.5 m",
  );
  // 2 × 12.50 + 2.5 × 3.20 + 4 × 6.40 = 58.60
  await expect(section.getByTestId("asset-bom-total")).toContainText("58.60");

  // The BOM's own CSV: the three lines, plain numbers, the unit in its column.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    section.getByTestId("bom-csv").click(),
  ]);
  const path = await download.path();
  const csv = readFileSync(path, "utf8");
  expect(csv).toContain(`${bearing.code},${bearing.name},2,pc,10,12.50,25.00,`);
  expect(csv).toContain(`${hose.code},${hose.name},2.5,m,10,3.20,8.00,`);
  expect(csv).toContain(`${seal.code},${seal.name},4,pc,10,6.40,25.60,`);

  // A work order on the machine.
  await page.goto(`/work-orders/new?asset=${machineId}`);
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(`Overhaul ${RUN}`);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const woId = idFromUrl(page, "work-orders");

  // The technician, on a phone-sized screen, uses the BOM: three lines in one batch.
  const tech = await openBrowserAs(browser, await technician(page, `Tom ${RUN}`), {
    baseURL,
    context: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  });
  try {
    await waitForRecord(tech.page, "work_order", woId);
    await tech.page.goto(`/work-orders/${woId}`);
    await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(`Overhaul ${RUN}`, {
      timeout: 20_000,
    });
    const parts = tech.page.getByTestId("wo-parts");
    await expect(parts.getByTestId("wo-parts-use-bom")).toBeVisible({ timeout: 30_000 });
    await parts.getByTestId("wo-parts-use-bom").click();
    const sheet = parts.getByTestId("use-bom-sheet");
    const rows = sheet.getByTestId("use-bom-line");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: hose.name }).getByTestId("use-bom-qty")).toHaveValue("2.5");
    await expect(sheet.getByTestId("use-bom-warning")).toHaveCount(0);
    // the sheet fits the phone: nothing scrolls sideways
    const overflow = await tech.page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(sheet.getByTestId("use-bom-confirm")).toHaveText("Use 3 lines");
    await sheet.getByTestId("use-bom-confirm").click();
    await expect(parts.getByTestId("wo-parts-line")).toHaveCount(3);
    await waitForConfirmed(tech.page);
    const consumed = (await hooks(tech.page).pending()).length;
    expect(consumed).toBe(0);
  } finally {
    await tech.context.close();
  }

  // The stock on the asset page dropped by the quantities.
  await page.goto(`/assets/${machineId}`);
  const after = page.getByTestId("asset-bom-line");
  await expect(after.filter({ hasText: bearing.name }).getByTestId("part-stock")).toContainText(
    "8 pc",
    { timeout: 30_000 },
  );
  await expect(after.filter({ hasText: hose.name }).getByTestId("part-stock")).toContainText(
    "7.5 m",
  );
  await expect(after.filter({ hasText: seal.name }).getByTestId("part-stock")).toContainText(
    "6 pc",
  );

  // Settings → Export's bom.csv has the three lines of this machine.
  const res = await page.request.get("/api/export/bom.csv", {
    headers: { Authorization: `Bearer ${adminToken()}` },
  });
  expect(res.status()).toBe(200);
  const rows = (await res.text()).split("\r\n").filter((r) => r.includes(machineName));
  expect(rows).toHaveLength(3);
  expect(rows.some((r) => r.endsWith(`,${bearing.code},${bearing.name},2,pc,`))).toBe(true);
  expect(rows.some((r) => r.endsWith(`,${hose.code},${hose.name},2.5,m,`))).toBe(true);
  expect(rows.some((r) => r.endsWith(`,${seal.code},${seal.name},4,pc,`))).toBe(true);
});
