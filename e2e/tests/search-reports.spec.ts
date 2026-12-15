// Search and reports (contracts §42) against the real server, as the smoke admin: an asset with a
// serial and a work order with a number reach the browser's replica; the browser goes offline and
// the header search still finds the asset by its serial and the work order by its number (the
// index is over the replica, the server is not asked); back online, /reports renders its blocks
// with the completeness notes and exports one as CSV.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/lib/csv.ts";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

async function addMachine(page: Page, serial: string): Promise<string> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(`Filler ${RUN}`);
  await form.getByLabel(/^Serial number/).fill(serial);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  await expect(page.getByTestId("asset-code")).toHaveText(/^A-\d{4,}$/, { timeout: 30_000 });
  return page.url().replace(/^.*\/assets\//, "");
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("search finds an asset by serial and a work order by number while offline; reports render with their notes", async ({
  page,
  context,
}) => {
  test.slow();
  const admin = smokeAdmin();
  const serial = `SN-${RUN}-7`;
  const assetId = await addMachine(page, serial);
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { title: `Search me ${RUN}`, priority: "high" },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };

  // The work order reaches the replica (a sync round): the search page lists it; then offline.
  await page.goto(`/search?q=${encodeURIComponent(wo.number)}`);
  await expect(page.getByTestId("search-work_orders").getByRole("link")).toHaveAttribute(
    "href",
    `/work-orders/${wo.work_order_id}`,
    { timeout: 30_000 },
  );
  await context.setOffline(true);
  try {
    // The desktop header's field leads to /search?q=; the asset by its serial.
    const field = page.getByRole("searchbox", { name: "Find anything" });
    await field.fill(serial.toLowerCase());
    await field.press("Enter");
    await expect(page).toHaveURL(/\/search\?q=sn-/);
    const assets = page.getByTestId("search-assets");
    await expect(assets).toBeVisible();
    await expect(assets.getByRole("link")).toHaveCount(1);
    await expect(assets.getByRole("link")).toHaveAttribute("href", `/assets/${assetId}`);
    // the serial is highlighted whole (the run tag in the name lights up too)
    await expect(assets.locator("mark").filter({ hasText: serial })).toHaveCount(1);
    await expect(page.getByTestId("search-work_orders")).toHaveCount(0);

    // The work order by its number, exactly; Enter on the row opens it.
    const input = page.getByTestId("search-input");
    await input.fill(wo.number);
    await input.press("Enter");
    const workOrders = page.getByTestId("search-work_orders");
    await expect(workOrders.getByRole("link")).toHaveAttribute(
      "href",
      `/work-orders/${wo.work_order_id}`,
    );
    await expect(workOrders).toContainText(`Search me ${RUN}`);
    await input.press("ArrowDown");
    await input.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/work-orders/${wo.work_order_id}$`));
    await expect(page.getByRole("heading", { level: 1 })).toContainText(`Search me ${RUN}`);
  } finally {
    await context.setOffline(false);
  }

  // Reports: the sidebar link after PM, the blocks with their notes, a CSV of what is shown.
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Reports" })
    .click();
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reports");
  const block = page.getByTestId("report-work-orders");
  await expect(block.getByTestId("report-note")).toHaveText(/^Based on \d+ work orders?/);
  await expect(page.getByTestId("report-requests").getByTestId("report-note")).toHaveText(
    /^Based on \d+ requests?/,
  );
  await expect(page.getByTestId("report-pm").getByTestId("report-note")).toHaveText(
    /^Based on \d+ PM work orders?/,
  );
  await expect(page.getByTestId("report-downtime").getByTestId("report-note")).toHaveText(
    /^Based on \d+ stops?/,
  );
  await expect(page.getByTestId("report-parts").getByTestId("report-note")).toHaveText(
    /^Based on \d+ stock movements?/,
  );
  // this month: the new work order counts as created and open now
  const total = block.getByRole("row").filter({ hasText: /^Total/ });
  await expect(total).toBeVisible();

  const download = page.waitForEvent("download");
  await block.getByRole("button", { name: "Export as CSV" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(
    /^lkup-report-work-orders-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/,
  );
  const bytes = readFileSync(await file.path());
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const { rows } = parseCsv(bytes.toString("utf8"));
  // Contracts §89.2: «Done without scan» shows only while some work order of the period asked for a
  // close scan — other specs on this server (scan-confirm) may have made one, so it is optional here.
  expect((rows[0] ?? []).filter((h) => h !== "Done without scan")).toEqual([
    "Type",
    "Created",
    "Done",
    "Closed",
    "Open now",
  ]);
  // Contracts §169.5: «Quick fix (included above)» follows the Total once the period holds a quick
  // fix — other specs on this server (remark, quick-fix) may have made one, so it is optional here.
  expect(rows.map((r) => r[0]).filter((h) => h !== "Quick fix (included above)")).toEqual([
    "Type",
    "Corrective",
    "Preventive",
    "Inspection",
    "Other",
    "Total",
  ]);
  await expect(page.getByTestId("reports-status")).toHaveText(
    /^Downloaded lkup-report-work-orders-/,
  );
});
