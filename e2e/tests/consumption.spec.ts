// Consumption from a work order, offline and exactly once; the stock alert; the correction
// (plan 4.3 items 3 and 6; contracts §36), against the real server: the smoke admin adds a part
// with a minimum and receives one; two technicians' browsers open the same work order, go
// offline and each use one — both movements land once the browsers are back, the stock reads
// −1 in red on the part page, the admin's bell shows `stock_negative`; the admin adjusts the
// count to 3 with a note and the below-minimum list no longer names the part.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import {
  hooks,
  openBrowserAs,
  unsyncedBadge,
  waitForConfirmed,
  waitForRecord,
} from "./sync/browser.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

/** A person with a membership on the smoke site, and a one-time invite for them. */
async function technician(page: Page, name: string): Promise<string> {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const headers = { Authorization: `Bearer ${admin.token}` };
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

/** Offline on the work order page: Use a part… → the run's part by search → 1 → confirm. */
async function useOneOffline(page: Page, partName: string): Promise<void> {
  const section = page.getByTestId("wo-parts");
  await section.getByTestId("wo-parts-use").click();
  const sheet = section.getByTestId("use-part-sheet");
  await sheet.getByTestId("use-part-search").fill(partName);
  const pick = sheet.getByTestId("use-part-pick").filter({ hasText: partName });
  await expect(pick).toHaveCount(1);
  await expect(pick.getByTestId("part-stock")).toContainText("1 pc");
  await pick.getByRole("button", { name: "Use" }).click();
  const form = section.getByTestId("use-part-form");
  await expect(form.getByTestId("use-part-qty")).toHaveValue("1");
  await expect(form.getByTestId("use-part-warning")).toHaveCount(0);
  await form.getByTestId("use-part-confirm").click();
  await expect(section.getByTestId("wo-parts-line")).toHaveCount(1);
  await expect(section.getByTestId("wo-parts-line").first()).toContainText("-1 pc");
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("two technicians use the last unit offline: both movements land once, stock −1, the admin's bell, the correction", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const partName = `Bearing 6205 ${RUN}`;

  // The part with a minimum of 2 and one on the shelf.
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(partName);
  await form.getByLabel(/^Minimum/).fill("2");
  await form.getByLabel(/^Unit cost/).fill("12.5");
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const partId = idFromUrl(page, "parts");
  await expect(page.getByTestId("part-code")).toHaveText(/^P-\d{4,}$/, { timeout: 30_000 });
  const partCode = (await page.getByTestId("part-code").textContent()) ?? "";
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("1");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText("1 pc");

  // The work order both technicians will work on.
  await page.goto("/work-orders/new");
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(`Rotor bearing ${RUN}`);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const woId = idFromUrl(page, "work-orders");
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 30_000 });
  const woNumber = (await page.getByTestId("wo-number").textContent()) ?? "";

  const tom = await openBrowserAs(browser, await technician(page, `Tom ${RUN}`), { baseURL });
  const luis = await openBrowserAs(browser, await technician(page, `Luis ${RUN}`), { baseURL });
  try {
    // Both phones hold the part, the storeroom and the work order before the network goes.
    for (const tech of [tom, luis]) {
      await waitForRecord(tech.page, "part", partId);
      await waitForRecord(tech.page, "work_order", woId);
      await tech.page.goto(`/work-orders/${woId}`);
      await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(
        `Rotor bearing ${RUN}`,
        { timeout: 20_000 },
      );
      await expect(tech.page.getByTestId("wo-parts").getByTestId("wo-parts-use")).toBeVisible();
    }

    // Offline, each uses one: both queues hold exactly one movement.
    await tom.context.setOffline(true);
    await luis.context.setOffline(true);
    await useOneOffline(tom.page, partName);
    await useOneOffline(luis.page, partName);
    const queued: string[] = [];
    for (const tech of [tom, luis]) {
      await expect(unsyncedBadge(tech.page)).toBeVisible();
      const pending = await hooks(tech.page).pending();
      expect(pending.map((o) => `${o.entity}/${o.kind}`)).toEqual(["inventory_movement/append"]);
      queued.push(pending[0]?.entity_id ?? "");
    }

    // Online: both land, each once; the stock is −1 in red on the part page.
    await tom.context.setOffline(false);
    await luis.context.setOffline(false);
    await waitForConfirmed(tom.page);
    await waitForConfirmed(luis.page);
    await page.goto(`/parts/${partId}`);
    await expect(page.getByTestId("part-stock")).toContainText("-1 pc", { timeout: 30_000 });
    await expect(page.getByTestId("part-stock")).toHaveAttribute("data-negative", "true");
    const moves = page.getByTestId("part-movements").getByTestId("movement");
    await expect(moves).toHaveCount(3);
    await expect(moves.filter({ hasText: "Used" })).toHaveCount(2);
    await expect(moves.filter({ hasText: woNumber })).toHaveCount(2);
    // the replica of either phone holds both rows, confirmed
    for (const id of queued) {
      expect(await hooks(tom.page).get("inventory_movement", id)).not.toBeNull();
      expect(await hooks(luis.page).get("inventory_movement", id)).not.toBeNull();
    }
    // the work order page: two lines, the parts cost 2 × 12.50
    await tom.page.reload();
    await expect(tom.page.getByTestId("wo-parts").getByTestId("wo-parts-line")).toHaveCount(2, {
      timeout: 30_000,
    });
    await expect(tom.page.getByTestId("wo-parts-cost")).toHaveText("$25.00");

    // The admin (a lead of the site) is told: the bell shows stock_negative, which opens the part.
    await page.goto("/notifications");
    const alert = page
      .getByTestId("notification-list")
      .getByRole("link")
      .filter({ hasText: `Stock of ${partCode} ${partName} is -1 after ${woNumber}` });
    await expect(alert).toHaveCount(1, { timeout: 30_000 });
    await expect(alert).toHaveAttribute("href", `/parts/${partId}`);
    await alert.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(partName);

    // The correction: a new count of 3 with a note; nothing below the minimum any more.
    await page.getByTestId("part-adjust").click();
    const adjust = page.getByTestId("adjust-sheet");
    await adjust.getByLabel(/^Counted on the shelf/).fill("3");
    await adjust.getByLabel(/^Note/).fill("Found a box in the workshop");
    await adjust.getByRole("button", { name: "Adjust" }).click();
    await expect(page.getByTestId("part-stock")).toContainText("3 pc");
    await expect(page.getByTestId("part-stock")).toHaveAttribute("data-level", "ok");
    await expect(moves).toHaveCount(4);
    await expect(moves.first()).toContainText("Adjusted");
    await expect(moves.first()).toContainText("+4 pc");
    await page.goto("/parts");
    await page.getByRole("searchbox", { name: "Search" }).fill(RUN);
    await page.getByTestId("parts-below").click();
    await expect(page.getByTestId("parts-count")).toHaveText("0 parts");
  } finally {
    await tom.context.close();
    await luis.context.close();
  }
});
