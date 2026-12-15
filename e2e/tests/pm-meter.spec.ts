// PM by meter (contracts §54), against the real server as the smoke admin: a counter on an asset,
// a schedule every 100 h first due at 100; a reading of 60 → nothing; 120 → the generator's work
// order "Due at 100 h"; its Readings block writes 130 with the work order; Done; the schedule is
// next due at 200 with a forecast (the first reading two days back gives the rate).
// Phone test 0.13.0 (findings 8–9): the meter picked before the asset sets the asset, the unit
// stands by Every and in the hint; the meter page's board and chart carry the units, the next due
// value and the forecast; "New meter…" in the form makes a counter with its reading, at 390 px.

import { expect, type Page, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";

/** `YYYY-MM-DDTHH:mm` of now − `hours` on this machine's clock (a `datetime-local` value). */
function localDateTime(hoursAgo: number): string {
  const d = new Date(Date.now() - hoursAgo * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function createAsset(page: Page, name: string): Promise<string> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  return page.url().split("/").pop() ?? "";
}

async function addReading(page: Page, assetId: string, value: string, readAt?: string) {
  await page.goto(`/assets/${assetId}`);
  const row = page.getByRole("region", { name: "Meters" }).getByTestId("asset-meter");
  await row.getByRole("button", { name: "Add reading…" }).click();
  const form = row.getByRole("form", { name: "New reading" });
  await form.getByLabel("Reading", { exact: true }).fill(value);
  if (readAt) await form.getByLabel("Read at").fill(readAt);
  await form.getByRole("button", { name: "Save reading" }).click();
  await expect(row.getByTestId("meter-latest")).toContainText(`${value} h`);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

test.beforeEach(() => {
  serverOnly();
});

test("a meter schedule: 60 → nothing, 120 → the work order due at 100, a reading from its Readings block, Done, next due at 200 with a forecast", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  const title = `Gearbox oil ${run}`;
  const assetId = await createAsset(page, `Filler ${run}`);

  // a counter on the asset
  const meters = page.getByRole("region", { name: "Meters" });
  await meters.getByRole("button", { name: "Add meter…" }).click();
  const meterForm = meters.getByRole("form", { name: "Meter" });
  await meterForm.getByLabel("Name").fill("Run hours");
  await meterForm.getByLabel("Unit").fill("h");
  await meterForm.getByLabel("Kind").selectOption("counter");
  await meterForm.getByRole("button", { name: "Add meter" }).click();
  await expect(meters.getByTestId("asset-meter")).toHaveCount(1);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // the schedule: Trigger Meter, the meter first (it brings its asset), every 100 h, due at 100
  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Trigger").selectOption("meter");
  await expect(form.getByLabel("First due date")).toHaveCount(0);
  await expect(form.getByText("In the unit of the meter chosen above.")).toBeVisible();
  const pick = form.getByLabel("Meter", { exact: true });
  const option = pick.locator("option", { hasText: `Filler ${run} — Run hours (h)` });
  await pick.selectOption((await option.getAttribute("value")) ?? "");
  await expect(form.getByLabel(/^Asset/)).toHaveValue(assetId);
  await form.getByLabel("Every").fill("100");
  await expect(form.getByText("Due every 100 h of Run hours.")).toBeVisible();
  await expect(form.getByTestId("pm-trigger").locator(".meter__unit").first()).toHaveText("h");
  await form.getByLabel(/^First due at/).fill("100");
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const scheduleUrl = page.url();
  await expect(page.getByTestId("pm-meter-next-due")).toHaveAttribute("data-value", "100");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // 60, two days back: below the due value, nothing is generated
  await addReading(page, assetId, "60", localDateTime(48));
  await page.goto(scheduleUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(page.getByText(/None yet/)).toBeVisible();

  // 120: the reading wakes the generator — one work order, due at 100
  await addReading(page, assetId, "120");
  await page.goto(scheduleUrl);
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await expect(page.getByTestId("pm-meter-next-due")).toHaveAttribute("data-value", "200", {
    timeout: 15_000,
  });
  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(
    page.getByText(/^Due at 100 h \(reading 120 on \d{4}-\d{2}-\d{2}\)\.$/),
  ).toBeVisible();

  // the Readings block: 130 with the work order
  const block = page.getByRole("region", { name: "Readings" });
  const meterRow = block.getByTestId("wo-reading-meter");
  await expect(meterRow).toHaveCount(1);
  await expect(meterRow).toContainText("this schedule's meter");
  await meterRow.getByRole("button", { name: "Add reading" }).click();
  const readingForm = meterRow.getByRole("form", { name: "New reading" });
  await readingForm.getByLabel("Reading", { exact: true }).fill("130");
  await readingForm.getByRole("button", { name: "Save reading" }).click();
  await expect(meterRow.getByTestId("wo-reading-taken")).toContainText("130 h");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // Done
  const bar = page.getByTestId("wo-actions");
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await bar.getByRole("button", { name: "Done" }).click();
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // the schedule: next due at 200, forecast from 70 h over two days; nothing new generated
  await page.goto(scheduleUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  const next = page.getByTestId("pm-meter-next-due");
  await expect(next).toHaveAttribute("data-value", "200");
  await expect(next).toContainText("200 h");
  await expect(next.locator("[data-forecast]")).toHaveCount(1);
  await expect(next).toContainText("forecast");
  await expect(page.getByTestId("pm-meter-total")).toContainText("now 130 h");
  await expect(page.getByTestId("pm-history").getByRole("link")).toHaveCount(1);

  // the meter page: the reading taken on the work order links it, the schedule's forecast
  await page.goto(`/assets/${assetId}`);
  await page
    .getByRole("region", { name: "Meters" })
    .getByRole("link", { name: "Run hours" })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Run hours");
  await expect(page.getByTestId("meter-chart")).toHaveAttribute("data-count", "3");
  // the board and the chart with their units: 130 h, h/day, next due 200 h and its forecast
  await expect(page.getByTestId("meter-total")).toHaveText("130 h");
  await expect(page.getByTestId("meter-rate")).toContainText("h/day");
  await expect(page.getByTestId("meter-next-due")).toHaveText("200 h");
  await expect(page.getByTestId("meter-chart-due")).toHaveAttribute("data-value", "200");
  await expect(page.getByTestId("meter-chart-due")).toHaveText("Due at 200 h");
  await expect(page.getByTestId("meter-chart-forecast")).toContainText("≈");
  await expect(page.getByTestId("meter-reading").first()).toContainText("130 h");
  await expect(
    page.getByTestId("meter-reading").first().getByRole("link", { name: "Work order" }),
  ).toBeVisible();
  await expect(page.getByTestId("meter-schedule")).toContainText(title);
  await expect(page.getByTestId("meter-schedule").locator("[data-forecast]")).toHaveCount(1);
});

test("New meter… from the PM form at 390 px: a counter with its reading on the asset, picked, the schedule on it", async ({
  page,
}) => {
  test.slow();
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const run = Date.now().toString(36);
  const title = `Belt check ${run}`;
  const assetId = await createAsset(page, `Conveyor ${run}`);

  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel(/^Asset/).selectOption(assetId);
  await form.getByLabel("Trigger").selectOption("meter");
  await expect(
    form.getByText("This asset has no counter meter yet: add one with New meter…"),
  ).toBeVisible();
  await form.getByRole("button", { name: "New meter…" }).click();
  const dialog = page.getByTestId("new-meter-dialog");
  await expect(dialog.getByText(`Conveyor ${run}`)).toBeVisible();
  await dialog.getByLabel("Name").fill("Belt hours");
  await dialog.getByLabel("Unit").fill("h");
  await dialog.getByLabel(/^Reading now/).fill("250");
  await dialog.getByRole("button", { name: "Add meter" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(form.getByLabel("Meter", { exact: true })).not.toHaveValue("");
  await expect(form.getByText("Now at 250 h.")).toBeVisible();
  await form.getByLabel("Every").fill("100");
  await expect(form.getByLabel(/^First due at/)).toHaveValue("350");
  // nothing on the phone-width form runs off the side
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(page.getByTestId("pm-meter-next-due")).toHaveAttribute("data-value", "350");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // the counter and its reading are on the asset (contracts §183: the Meters row, folded at 390 px)
  await page.goto(`/assets/${assetId}`);
  await openRow(page, "meters");
  const row = page.getByRole("region", { name: "Meters" }).getByTestId("asset-meter");
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("link", { name: "Belt hours" })).toBeVisible();
  await expect(row.getByTestId("meter-latest")).toContainText("250 h");
});
