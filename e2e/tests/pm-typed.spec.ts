// Typed checklist items, the out-of-limits corrective, meters and the PM import (contracts §38),
// against the real server as the smoke admin: a weekly schedule with the eight items → the work
// order → a reading out of limits makes the server write a corrective work order (linked by
// `source_work_order_id`) and a comment on the PM work order; the required photo blocks Done until
// it is taken; a meter on an asset gets its readings and its page; two schedules come in from CSV.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

/** A valid 8 × 8 PNG (a red square). */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=",
  "base64",
);

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

function adminToken(): string {
  return (JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode).token;
}

async function createAsset(page: Page, name: string, code?: string): Promise<string> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  if (code) await form.getByLabel(/^Code/).fill(code);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  return page.url().split("/").pop() ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("a typed schedule: the work order, a reading out of limits → the corrective on the server, the required photo blocks Done", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  const title = `Sealer heaters check ${run}`;
  const assetId = await createAsset(page, `Sealer ${run}`);

  // the schedule with eight typed items
  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel(/^Asset/).selectOption(assetId);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("Schedule type").selectOption("floating");
  await form.getByLabel("First due date").fill(day(2));
  const editor = form.getByTestId("pm-checklist-editor");
  await editor.getByRole("button", { name: "Add number item" }).click();
  await editor.getByLabel("Item 1", { exact: true }).fill("Heater temperature");
  await editor.getByLabel("Unit for item 1").fill("°C");
  await editor.getByLabel("Minimum for item 1").fill("150");
  await editor.getByLabel("Maximum for item 1").fill("180");
  await expect(editor.getByTestId("pm-item-preview")).toHaveText("150–180 °C");
  await editor.getByRole("button", { name: "Add number item" }).click();
  await editor.getByLabel("Item 2", { exact: true }).fill("Air pressure");
  await editor.getByLabel("Unit for item 2").fill("bar");
  await editor.getByLabel("Minimum for item 2").fill("5.5");
  await editor.getByLabel("Maximum for item 2").fill("7");
  await editor.getByRole("button", { name: "Add photo item" }).click();
  await editor.getByLabel("Item 3", { exact: true }).fill("Photo of the sealing plate");
  await expect(editor.getByLabel("Item 3 is required")).toBeChecked();
  for (const [i, label] of [
    "Sealing faces clean",
    "Cables undamaged",
    "Guard in place",
    "Peel test passed",
    "No heater alarm",
  ].entries()) {
    await editor.getByRole("button", { name: "Add pass/fail item" }).click();
    await editor.getByLabel(`Item ${i + 4}`, { exact: true }).fill(label);
  }
  await expect(editor.getByText("8 of 50")).toBeVisible();
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);

  // the generator's work order, with the typed checklist
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  const pmNumber = (await history.getByRole("link").textContent()) ?? "";
  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const checklist = page.getByTestId("wo-checklist");
  await expect(checklist.getByTestId("wo-checklist-item")).toHaveCount(8);
  const temp = checklist.getByTestId("wo-checklist-item").nth(0);
  await expect(temp).toContainText("limits 150–180 °C");
  const plate = checklist.getByTestId("wo-checklist-item").nth(2);
  await expect(plate.getByTestId("wo-checklist-required")).toHaveText("required");

  // a reading out of limits: red, written, and the server writes the corrective
  await temp.getByLabel("Reading for Heater temperature").fill("190");
  await expect(temp.getByTestId("wo-checklist-out")).toHaveText("Out of limits");
  await temp.getByRole("button", { name: "Save" }).click();
  await expect(temp).toHaveAttribute("data-answer", "number");
  await expect(temp).toHaveAttribute("data-out", "true");
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.locator("[data-kind=comment]")).toContainText(/Out of limits → WO-\d+/, {
    timeout: 30_000,
  });
  const comment = (await timeline.locator("[data-kind=comment]").first().textContent()) ?? "";
  const correctiveNumber = /Out of limits → (WO-\d+)/.exec(comment)?.[1] ?? "";
  expect(correctiveNumber).not.toBe("");
  // the server holds the link: the export reads it back
  const exported = await page.request.get("/api/export/work-orders.json", {
    headers: { Authorization: `Bearer ${adminToken()}` },
  });
  expect(exported.status()).toBe(200);
  const rows = ((await exported.json()) as { rows: Record<string, unknown>[] }).rows;
  const pmWo = rows.find((r) => r.number === pmNumber);
  const corrective = rows.find((r) => r.number === correctiveNumber);
  expect(corrective?.source_work_order_id).toBe(pmWo?.id);
  expect(corrective).toMatchObject({
    type: "corrective",
    priority: "high",
    title: "Heater temperature: 190 °C (limits 150–180 °C)",
    asset_id: assetId,
  });
  expect(corrective?.assignee_id ?? null).toBeNull();

  // a corrected reading inside the limits changes nothing
  await temp.getByLabel("Reading for Heater temperature").fill("172");
  await temp.getByRole("button", { name: "Save" }).click();
  await expect(temp).not.toHaveAttribute("data-out", "true");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await expect(timeline.locator("[data-kind=comment]")).toHaveCount(1);

  // the required photo blocks Done until it is taken
  const bar = page.getByTestId("wo-actions");
  // the first answer has started it (contracts §60.1): no Start to press
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await expect(bar.getByRole("button", { name: "Done" })).toBeEnabled();
  await bar.getByRole("button", { name: "Done" }).click();
  await expect(bar.getByTestId("wo-done-required")).toHaveText(
    "Answer the required checklist items first: 3. Photo of the sealing plate",
  );
  await expect(bar.getByRole("button", { name: "Confirm done" })).toBeDisabled();
  await bar.getByRole("button", { name: "Cancel" }).click();
  await plate
    .getByTestId("wo-checklist-photo-input")
    .setInputFiles({ name: "plate.png", mimeType: "image/png", buffer: PNG });
  await expect(plate).toHaveAttribute("data-answer", "photo", { timeout: 15_000 });
  await expect(plate.getByTestId("wo-checklist-thumb")).toBeVisible({ timeout: 15_000 });
  await expect(timeline.locator("[data-kind=attachment]")).toHaveCount(1);
  await bar.getByRole("button", { name: "Done" }).click();
  await expect(bar.getByTestId("wo-done-required")).toHaveCount(0);
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // the corrective links back to the PM work order
  await page.goto(`/work-orders/${corrective?.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Heater temperature: 190 °C (limits 150–180 °C)",
    { timeout: 20_000 },
  );
  await expect(page.getByTestId("wo-source").getByRole("link")).toHaveText(pmNumber);
});

test("meters on an asset: a counter, its readings and its page", async ({ page }) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  await createAsset(page, `Filler ${run}`);
  const section = page.getByRole("region", { name: "Meters" });
  await expect(section.getByText("No meters on this asset yet.")).toBeVisible();
  await section.getByRole("button", { name: "Add meter…" }).click();
  const form = section.getByRole("form", { name: "Meter" });
  await form.getByLabel("Name").fill("Run hours");
  await form.getByLabel("Unit").fill("h");
  await form.getByRole("button", { name: "Add meter" }).click();
  const row = section.getByTestId("asset-meter");
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: "Add reading…" }).click();
  const reading = row.getByRole("form", { name: "New reading" });
  await reading.getByLabel("Reading", { exact: true }).fill("1204.5");
  await reading.getByRole("button", { name: "Save reading" }).click();
  await expect(row.getByTestId("meter-latest")).toContainText("1,204.5 h");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  await row.getByRole("link", { name: "Run hours" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Run hours");
  await expect(page.getByTestId("meter-reading")).toHaveCount(1);
  await page.getByRole("button", { name: "Add reading…" }).click();
  const second = page.getByRole("form", { name: "New reading" });
  await second.getByLabel("Reading", { exact: true }).fill("1190");
  await expect(second.getByText(/a counter never goes down/)).toBeVisible();
  await second.getByLabel("Reading", { exact: true }).fill("1212");
  await second.getByRole("button", { name: "Save reading" }).click();
  await expect(page.getByTestId("meter-reading")).toHaveCount(2);
  await expect(page.getByTestId("meter-chart")).toHaveAttribute("data-count", "2");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  // after a reload the readings come from the confirmed replica
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Run hours", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("meter-reading")).toHaveCount(2);
  await page.getByTestId("meter-reading").first().getByRole("button", { name: "Retract" }).click();
  await expect(page.locator("[data-testid=meter-reading][data-retracted]")).toHaveCount(1);
});

test("PM schedules come in from CSV with typed checklists", async ({ page }) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  const code = `SL-${run}`.toUpperCase();
  await createAsset(page, `Sealer CSV ${run}`, code);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  await page.goto("/pm");
  // An empty list shows the link in the header and in the empty state: either one.
  await page.getByRole("link", { name: "Import CSV" }).first().click();
  await expect(page).toHaveURL(/\/pm\/import$/);
  const csv = [
    "title,asset,every,unit,mode,first due,priority,lead days,checklist",
    `Heaters ${run},${code},1,week,floating,${day(30)},high,2,Heater temperature#°C:150:180|!@Sealing plate|Guards closed`,
    `Compressor ${run},${code},3,month,fixed,${day(40)},,7,Air filter replaced|Running hours#h::`,
    `Broken ${run},NOPE-${run},1,week,fixed,${day(30)},,,`,
  ].join("\n");
  await page.getByLabel("Or paste the rows").fill(csv);
  await page.getByRole("button", { name: "Read the pasted rows" }).click();
  await expect(page.getByTestId("import-ready")).toHaveText("2 ready to import");
  await expect(page.getByTestId("import-problems")).toHaveText("1 with problems (skipped)");
  await expect(page.getByTestId("import-preview")).toContainText(
    `No asset with the code NOPE-${run}.`,
  );
  await expect(page.getByTestId("import-preview")).toContainText(
    "Heater temperature · Number · 150–180 °C",
  );
  await page.getByRole("button", { name: "Import 2 schedules" }).click();
  await expect(page.getByTestId("import-server")).toHaveText(
    "The server has confirmed everything.",
    {
      timeout: 30_000,
    },
  );
  await page.getByRole("link", { name: "Open the schedules" }).click();
  await expect(page.getByRole("link", { name: `Heaters ${run}` })).toBeVisible();
  await page.getByRole("link", { name: `Heaters ${run}` }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Heaters ${run}`);
  const editor = page.getByTestId("pm-checklist-editor");
  await expect(editor.getByTestId("pm-item")).toHaveCount(3);
  await expect(editor.getByTestId("pm-item-preview")).toHaveText("150–180 °C");
  await expect(editor.getByLabel("Item 2 is required")).toBeChecked();
});
