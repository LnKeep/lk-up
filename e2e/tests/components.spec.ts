// Component instances (plan 4.3 item 5, 4.4; contracts §37) as the smoke admin against the real
// server: a machine with a position, a spare component from /components/new, a work order on the
// machine; from the work order to the position (the link carries `?work_order=`) → Install the
// spare under that work order, then Replace it with a new component typed in place; the position's
// history holds both records (after a reload too, from what the server confirmed), the removed
// component's page shows its serial, the Components view lists both, and the export has them.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})`);

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("replace a motor from a work order: the history holds both records and the old serial stays on its page", async ({
  page,
}) => {
  test.setTimeout(150_000);

  // A machine with one position.
  const machineName = `E2E ${RUN} Filler`;
  await page.goto("/assets/new");
  let form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(machineName);
  await form.getByLabel(/^Kind/).selectOption("machine");
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const machineId = idFrom(page, "assets");

  const positionName = `E2E ${RUN} Drive motor`;
  await page.goto(`/assets/new?parent=${machineId}`);
  form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(positionName);
  await form.getByLabel(/^Kind/).selectOption("position");
  await expect(form.getByLabel(/^Part of/)).toHaveValue(machineId);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const positionId = idFrom(page, "assets");
  expect(positionId).not.toBe(machineId);

  // A spare component, from the Components view's Add component.
  const oldSerial = `M-${RUN}-1`;
  await page.goto("/components/new");
  form = page.getByTestId("component-form");
  await form.getByLabel(/^Serial number/).fill(oldSerial);
  await form.getByLabel(/^Name/).fill("Motor 2.2 kW");
  await form.getByLabel(/^Manufacturer/).fill("SEW");
  await form.getByRole("button", { name: "Add component" }).click();
  await page.waitForURL(ULID_PATH("components"));
  const spareId = idFrom(page, "components");
  await expect(page.getByTestId("component-serial")).toHaveText(oldSerial);
  await expect(page.getByTestId("component-status")).toHaveText("Spare");

  // A work order on the machine; its asset link carries the work order to the asset page.
  const title = `E2E ${RUN} replace the drive motor`;
  await page.goto(`/work-orders/new?asset=${machineId}`);
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(title);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await page.waitForURL(ULID_PATH("work-orders"));
  const woId = idFrom(page, "work-orders");
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  const woNumber = (await page.getByTestId("wo-number").textContent()) ?? "";
  await page.getByRole("link", { name: new RegExp(machineName) }).click();
  await page.waitForURL(new RegExp(`/assets/${machineId}\\?work_order=${woId}$`));

  // The machine lists its position with nothing installed; the link keeps the work order.
  const positions = page.getByTestId("positions");
  await expect(positions).toContainText(positionName);
  await expect(positions).toContainText("Nothing installed");
  await positions.getByRole("link", { name: new RegExp(positionName) }).click();
  await page.waitForURL(new RegExp(`/assets/${positionId}\\?work_order=${woId}$`));

  // Install the spare (the work order is prefilled). The spare pool is the server's, shared with
  // component-repair.spec running beside this one: pick the unit by id, never take the first offer.
  const block = page.getByTestId("position-component");
  await expect(block).toHaveAttribute("data-installed", "false");
  await block.getByTestId("cmp-install").click();
  let sheet = block.getByTestId("cmp-sheet");
  await expect(
    sheet.getByLabel("Which component").locator(`option[value="${spareId}"]`),
  ).toHaveCount(1);
  await sheet.getByLabel("Which component").selectOption(spareId);
  await expect(sheet.getByLabel(/^Work order/)).toHaveValue(woId);
  await sheet.getByRole("button", { name: "Install" }).click();
  await expect(block).toHaveAttribute("data-installed", "true");
  await expect(block.getByTestId("installed-now")).toContainText(oldSerial);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // Replace it with a new component typed in place, under the same work order.
  const newSerial = `M-${RUN}-2`;
  await block.getByTestId("cmp-replace").click();
  sheet = block.getByTestId("cmp-sheet");
  await expect(sheet).toContainText(`Installed now: ${oldSerial}`);
  await expect(sheet.getByLabel(/^Work order/)).toHaveValue(woId);
  await sheet.getByLabel("Which component").selectOption("new");
  await sheet.getByLabel(/^Serial number/).fill(newSerial);
  await sheet.getByLabel(/^Name/).fill("Motor 3 kW");
  await sheet.getByLabel(/^Note/).fill("Bearing noise; old motor to the vendor");
  await sheet.getByRole("button", { name: "Replace" }).click();
  await expect(block.getByTestId("installed-now")).toContainText(newSerial);
  const history = block.getByTestId("position-history").getByRole("listitem");
  await expect(history).toHaveCount(3);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // After a reload the history comes from what the server confirmed: both records of the swap.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(positionName, {
    timeout: 20_000,
  });
  await expect(block.getByTestId("installed-now")).toContainText(newSerial);
  await expect(history).toHaveCount(3);
  await expect(history.nth(0)).toHaveAttribute("data-action", "installed");
  await expect(history.nth(0)).toContainText(newSerial);
  await expect(history.nth(0)).toContainText(woNumber);
  await expect(history.nth(1)).toHaveAttribute("data-action", "removed");
  await expect(history.nth(1)).toContainText(oldSerial);
  await expect(history.nth(1)).toContainText("Bearing noise");
  await expect(history.nth(2)).toHaveAttribute("data-action", "installed");
  await expect(history.nth(2)).toContainText(oldSerial);

  // The removed component's page keeps its serial and where it has been.
  await history.nth(1).getByRole("link", { name: oldSerial }).click();
  await page.waitForURL(new RegExp(`/components/${spareId}$`));
  await expect(page.getByTestId("component-serial")).toHaveText(oldSerial);
  await expect(page.getByTestId("component-status")).toHaveText("Removed");
  await expect(page.getByTestId("component-position")).toHaveText("Not installed");
  const own = page.getByTestId("component-history").getByRole("listitem");
  await expect(own).toHaveCount(2);
  await expect(own.nth(0)).toContainText(positionName);

  // The Components view lists both, with the search.
  await page.goto("/assets");
  await page.getByRole("button", { name: "Components" }).click();
  const view = page.getByTestId("components-view");
  const table = view.getByRole("table", { name: "Components" });
  await expect(table).toContainText(oldSerial);
  await expect(table).toContainText(newSerial);
  await view.getByLabel("Search").fill(newSerial);
  const rows = table.getByRole("row");
  await expect(rows).toHaveCount(2); // the header and one component
  await expect(rows.nth(1)).toContainText("Installed");
  await expect(rows.nth(1)).toContainText(positionName);

  // The export (contracts §30, §37) has both datasets for a manager and up.
  const token = await page.evaluate(() => localStorage.getItem("lkup.session_token"));
  const headers = { Authorization: `Bearer ${token}` };
  const components = await page.request.get("/api/export/components.csv", { headers });
  expect(components.status()).toBe(200);
  const csv = await components.text();
  expect(csv).toContain(`${newSerial},Motor 3 kW,,,,installed,`);
  expect(csv).toContain(`${oldSerial},Motor 2.2 kW,,SEW,,removed,`);
  const installations = await page.request.get("/api/export/installations.csv", { headers });
  expect(installations.status()).toBe(200);
  const lines = (await installations.text()).split("\r\n");
  expect(lines.filter((l) => l.includes(`,${oldSerial},`))).toHaveLength(2);
  expect(lines.filter((l) => l.includes(`,${newSerial},installed,`))).toHaveLength(1);
  expect(lines.some((l) => l.includes(`,${woNumber},`))).toBe(true);
});
