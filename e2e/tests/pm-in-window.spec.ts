// PM in the stop window (contracts §163) as the smoke admin against the real server: a machine with a
// weekly PM due in five days (its lead time of three days has not begun, so the server's generator
// has made nothing). Nothing shows while the machine runs. Press Machine stopped: «While it is
// stopped» lists the check with its date and Do it now. Press it: the card says the work order was
// made and the row is gone; the work order exists on the server (a fresh load reads it), preventive,
// with the schedule's checklist, listed among the schedule's generated orders. Machine running again:
// the card is gone, and stays gone after a reload.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("a stopped machine lists the PM due in five days; Do it now makes one work order; running again clears the card", async ({
  page,
}) => {
  test.setTimeout(150_000);

  // The machine.
  const name = `E2E ${RUN} Capper`;
  await page.goto("/assets/new");
  const assetForm = page.getByTestId("asset-form");
  await assetForm.getByLabel(/^Name/).fill(name);
  await assetForm.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");

  // Its weekly PM, first due in five days: the lead time (three days) has not begun.
  const title = `E2E ${RUN} gearbox oil`;
  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByRole("combobox", { name: /^Asset optional$/ }).selectOption(assetId);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("Schedule type").selectOption("fixed");
  await form.getByLabel("First due date").fill(day(5));
  await expect(form.getByLabel("Lead time, days")).toHaveValue("3");
  const editor = form.getByTestId("pm-checklist-editor");
  await editor.getByRole("button", { name: "Add pass/fail item" }).click();
  await editor.getByLabel("Item 1", { exact: true }).fill("Oil level between the marks");
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const scheduleId = idFrom(page, "pm");
  // the server has nothing to generate yet
  await expect(page.getByTestId("pm-history").getByRole("link")).toHaveCount(0);

  // The machine runs: no card.
  await page.goto(`/assets/${assetId}`);
  const block = page.getByTestId("downtime");
  await expect(block).toHaveAttribute("data-down", "false", { timeout: 20_000 });
  await expect(page.getByTestId("pm-window")).toHaveCount(0);

  // Machine stopped: the card lists the check, with its date, under «Down since».
  await block.getByTestId("downtime-stop").click();
  await block.getByRole("button", { name: "Record the stop" }).click();
  await expect(block).toHaveAttribute("data-down", "true");
  const card = page.getByTestId("pm-window");
  await expect(card).toBeVisible();
  await expect(card.getByRole("heading", { name: "While it is stopped" })).toBeVisible();
  const rows = card.getByTestId("pm-window-item");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-schedule", scheduleId);
  await expect(rows.first()).toContainText(title);
  await expect(rows.first().getByTestId("pm-window-when")).toContainText("in 5 days");

  // Do it now: one work order; the row goes, the card says so.
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await rows.first().getByTestId("pm-window-do").click();
  await expect(card.getByTestId("pm-window-made")).toContainText(`Work order made for ${title}.`);
  await expect(card.getByTestId("pm-window-item")).toHaveCount(0);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });

  // The order is on the server: its page, preventive, with the checklist, linked to the schedule.
  await card.getByTestId("pm-window-made-link").click();
  await page.waitForURL(ULID_PATH("work-orders"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await expect(page.getByText("Preventive", { exact: true })).toBeVisible();
  await expect(page.getByTestId("wo-schedule").getByRole("link")).toHaveText(title);
  await expect(page.getByTestId("wo-checklist").getByTestId("wo-checklist-item")).toHaveCount(1);
  const orderId = idFrom(page, "work-orders");

  // Back on the machine: the check is not offered again; Machine running again clears the card.
  await page.goto(`/assets/${assetId}`);
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "true", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("pm-window")).toHaveCount(0);
  await page.getByTestId("downtime-running").click();
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "false");
  await expect(page.getByTestId("pm-window")).toHaveCount(0);

  // A fresh load reads what the server holds: still one order for the schedule, still no card.
  await page.reload();
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "false", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("pm-window")).toHaveCount(0);
  await page.goto(`/pm/${scheduleId}`);
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 20_000 });
  await expect(history.getByRole("link")).toHaveAttribute("href", `/work-orders/${orderId}`);
});
