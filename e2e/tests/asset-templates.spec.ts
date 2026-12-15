// Asset templates (plan 6.1 П2; contracts §85), against the real server: the smoke admin (a manager
// and up) makes three parts with stock, then Settings → Asset templates: a template with two PM
// lines (every day, the work order a day early; every 500 h of a «Run hours» counter) and three BOM
// lines (2 pc, 2.5 m, 4 pc). A new asset From template… gets its counter, both schedules and the
// BOM in one batch; the server's generator makes the daily schedule's work order; a work order on
// the machine uses the BOM and the stock drops by the quantities. New assets from template… makes
// two more machines from a pasted column, each with its schedules and BOM.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { expectNoAttentionCards, serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

interface AdminWo {
  work_order_id: string;
  title: string;
  asset_id?: string | null;
}

async function adminWorkOrders(page: Page): Promise<AdminWo[]> {
  const res = await page.request.get("/api/admin/work-orders", { headers: auth() });
  expect(res.status(), "GET /api/admin/work-orders").toBe(200);
  return ((await res.json()) as { work_orders: AdminWo[] }).work_orders;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
}

function idFromUrl(page: Page, prefix: string): string {
  const m = new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`).exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /${prefix}/<id> in ${page.url()}`);
  return m[1];
}

/** A part with a unit, and 10 of it received into the storeroom. */
async function partWithStock(page: Page, name: string, unit: string) {
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel("Unit", { exact: true }).fill(unit);
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("10");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText(`10 ${unit}`);
  return { id: idFromUrl(page, "parts"), name };
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("a template with two PM lines and three BOM lines makes machines whose PM generates and whose BOM is used on a work order", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const bearing = await partWithStock(page, `Bearing ${RUN}`, "pc");
  const hose = await partWithStock(page, `Hose ${RUN}`, "m");
  const seal = await partWithStock(page, `Seal ${RUN}`, "pc");
  const templateName = `Filler ${RUN}`;
  const grease = `Grease ${RUN}`;

  // Settings → Asset templates: the template.
  await page.goto("/settings/asset-templates");
  await page.getByTestId("asset-template-new").click();
  const form = page.getByTestId("asset-template-form");
  await form.getByTestId("asset-template-name").fill(templateName);
  await form.getByTestId("asset-template-model").fill("Modulfill");
  await form.getByTestId("asset-template-pm-add").click();
  await form.getByTestId("asset-template-pm-add").click();
  const [daily, hours] = [
    form.getByTestId("asset-template-pm-line").nth(0),
    form.getByTestId("asset-template-pm-line").nth(1),
  ];
  await daily.getByTestId("asset-template-pm-title").fill(grease);
  await daily.getByTestId("asset-template-pm-count").fill("1");
  await daily.getByTestId("asset-template-pm-unit").selectOption("day");
  await daily.getByLabel("Lead time, days").fill("1");
  await hours.getByTestId("asset-template-pm-title").fill(`Overhaul ${RUN}`);
  await hours.getByTestId("asset-template-pm-rule").selectOption("meter");
  await hours.getByTestId("asset-template-pm-meter-name").fill("Run hours");
  await hours.getByTestId("asset-template-pm-meter-unit").fill("h");
  await hours.getByTestId("asset-template-pm-meter-interval").fill("500");
  for (const [part, qty] of [
    [bearing, "2"],
    [hose, "2.5"],
    [seal, "4"],
  ] as const) {
    await form.getByTestId("asset-template-bom-search").fill(part.name);
    await form.getByTestId("asset-template-bom-option").filter({ hasText: part.name }).click();
    const line = form.getByTestId("asset-template-bom-line").filter({ hasText: part.name });
    await line.getByTestId("asset-template-bom-qty").fill(qty);
  }
  await form.getByTestId("asset-template-save").click();
  const row = page
    .getByTestId("asset-templates")
    .getByRole("row")
    .filter({ hasText: templateName });
  await expect(row.getByTestId("asset-template-makes-cell")).toHaveText("2 PM · 3 BOM");
  await synced(page);

  // A new asset From template…: the counter, both schedules and the BOM in one batch.
  await page.goto("/assets/new");
  const assetForm = page.getByTestId("asset-form");
  await assetForm.getByLabel(/^Name/).fill(`Filler ${RUN} A`);
  await assetForm.getByTestId("asset-template-open").click();
  await assetForm.getByTestId("asset-template-search").fill(RUN);
  await assetForm.getByTestId("asset-template-option").filter({ hasText: templateName }).click();
  await expect(assetForm.getByTestId("asset-template-chosen")).toHaveText(
    `Template: ${templateName}`,
  );
  await expect(assetForm.getByLabel(/^Model/)).toHaveValue("Modulfill");
  await expect(assetForm.getByTestId("asset-template-makes")).toHaveText(
    "With it: 2 PM schedules, 3 BOM lines.",
  );
  await assetForm.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const machineId = idFromUrl(page, "assets");
  const bom = page.getByTestId("asset-parts").getByTestId("asset-bom-line");
  await expect(bom).toHaveCount(3, { timeout: 30_000 });
  await expect(bom.filter({ hasText: hose.name }).getByTestId("asset-bom-qty")).toHaveText("2.5 m");
  await expect(page.getByTestId("asset-meter").filter({ hasText: "Run hours" })).toHaveCount(1);
  await synced(page);

  // The server's generator: the daily schedule's work order on this machine.
  await expect
    .poll(
      async () =>
        (await adminWorkOrders(page)).filter((w) => w.title === grease).map((w) => w.work_order_id)
          .length,
      { timeout: 60_000 },
    )
    .toBe(1);
  await page.goto("/pm");
  await expect(page.getByRole("link", { name: grease, exact: true })).toHaveCount(1, {
    timeout: 20_000,
  });
  await expect(page.getByRole("link", { name: `Overhaul ${RUN}`, exact: true })).toHaveCount(1);

  // The BOM used on a work order on the machine: three lines in one batch, the stock drops.
  await page.goto(`/work-orders/new?asset=${machineId}`);
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(`Rebuild ${RUN}`);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const parts = page.getByTestId("wo-parts");
  await expect(parts.getByTestId("wo-parts-use-bom")).toBeVisible({ timeout: 30_000 });
  await parts.getByTestId("wo-parts-use-bom").click();
  const sheet = parts.getByTestId("use-bom-sheet");
  await expect(sheet.getByTestId("use-bom-line")).toHaveCount(3);
  await sheet.getByTestId("use-bom-confirm").click();
  await expect(parts.getByTestId("wo-parts-line")).toHaveCount(3);
  await synced(page);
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

  // New assets from template…: two more machines from a pasted column.
  await page.goto("/assets");
  await page.getByTestId("assets-from-template-link").click();
  const bulk = page.getByTestId("assets-from-template");
  await bulk.getByTestId("assets-from-template-template").selectOption({ label: templateName });
  await expect(bulk.getByTestId("assets-from-template-makes")).toHaveText(
    "Each asset gets 2 PM schedules and 3 BOM lines.",
  );
  await bulk.getByTestId("assets-from-template-lines").fill(`Filler ${RUN} B\nFiller ${RUN} C\n`);
  await bulk.getByTestId("assets-from-template-review").click();
  const dialog = page.getByTestId("assets-from-template-dialog");
  await expect(dialog.getByTestId("bulk-changes")).toHaveAttribute("data-count", "2");
  await expect(dialog.getByTestId("bulk-skips")).toHaveAttribute("data-count", "0");
  await dialog.getByTestId("bulk-apply").click();
  await expect(page.getByTestId("toast")).toHaveText("Changed 2, skipped 0");
  await expect(page).toHaveURL(/\/assets$/);
  await synced(page);
  await page.goto(`/assets?q=${encodeURIComponent(`Filler ${RUN}`)}`);
  await expect(page.getByTestId("asset-count")).toHaveText("3 assets", { timeout: 20_000 });
  await page.getByRole("link", { name: `Filler ${RUN} C` }).click();
  await expect(page.getByTestId("asset-parts").getByTestId("asset-bom-line")).toHaveCount(3, {
    timeout: 30_000,
  });
  await expect
    .poll(async () => (await adminWorkOrders(page)).filter((w) => w.title === grease).length, {
      timeout: 60_000,
    })
    .toBe(3);
  await expectNoAttentionCards(page);
});
