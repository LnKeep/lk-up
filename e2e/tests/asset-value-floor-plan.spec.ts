// The asset's linear value and floor plans (plan 6.1 П3; contracts §102), against the real server:
// the smoke admin (a manager and up) makes a hall and a press with its purchase cost, day and
// expected life; the asset page shows the current value; Reports → Assets value lists it and its
// CSV carries the numbers to the cent; `assets.csv` has the three columns after the warranty. The
// hall gets a floor plan (a PNG made here), the press a pin placed by a tap and dragged; an open
// work order turns its lamp amber; Zoom in scales the plan; a tap on the pin opens the press.

import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/lib/csv.ts";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();
const DAY = 86_400_000;

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
}

function idFromUrl(page: Page, prefix: string): string {
  const m = new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`).exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /${prefix}/<id> in ${page.url()}`);
  return m[1];
}

/** A plain PNG of `width` × `height` in one grey: a stand-in for a drawing of the hall. */
function planPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const rows = Buffer.alloc((width + 1) * height, 0xd0);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0; // filter: none
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A pin's place on the plan in per cent, as its style says. */
async function pinPlace(page: Page): Promise<{ x: number; y: number }> {
  const pin = page.getByTestId("plan-pin").first();
  const left = await pin.evaluate((el) => (el as HTMLElement).style.left);
  const top = await pin.evaluate((el) => (el as HTMLElement).style.top);
  return { x: Number.parseFloat(left), y: Number.parseFloat(top) };
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("a press with its purchase shows its value, Reports and assets.csv carry it, and its pin on the hall's plan follows its state", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const hallName = `Hall ${RUN}`;
  const pressName = `Press ${RUN}`;
  // Twelve whole months ago and a half: 12 of 24 months used in any zone → 600.00 of 1200.00.
  const bought = new Date(Date.now() - 380 * DAY).toISOString().slice(0, 10);

  // A hall, and the press in it with its purchase.
  await page.goto("/locations/new");
  const locForm = page.getByTestId("location-form");
  await locForm.getByLabel(/^Name/).fill(hallName);
  await locForm.getByRole("button", { name: "Add location" }).click();
  await expect(page).toHaveURL(/\/locations\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const hallId = idFromUrl(page, "locations");

  await page.goto(`/assets/new?location=${hallId}`);
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(pressName);
  await form.getByTestId("asset-purchase-date").fill(bought);
  await form.getByTestId("asset-purchase-cost").fill("1200,00");
  await form.getByTestId("asset-expected-life").fill("24");
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const pressId = idFromUrl(page, "assets");
  const value = page.getByTestId("asset-value");
  await expect(value.getByTestId("asset-current-value")).toContainText("600.00");
  await expect(value.getByTestId("asset-current-value")).toContainText("12 of 24 months used");
  await expect(value.getByTestId("asset-maintenance")).toContainText("0.00");
  await synced(page);

  // Reports → Assets value: the press with its numbers; the CSV to the cent.
  await page.goto("/reports");
  const block = page.getByTestId("report-asset-value");
  const row = block.getByRole("row").filter({ hasText: pressName });
  await expect(row).toContainText("1200.00");
  await expect(row).toContainText("600.00");
  const download = page.waitForEvent("download");
  await block.getByRole("button", { name: "Export as CSV" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^lkup-report-asset-value-\d{4}-\d\d-\d\d\.csv$/);
  const { rows } = parseCsv(readFileSync(await file.path()).toString("utf8"));
  expect(rows[0]).toEqual([
    "Asset",
    "Purchased",
    "Cost",
    "Life (months)",
    "Current value",
    "Maintenance so far",
  ]);
  const line = rows.find((r) => (r[0] ?? "").includes(pressName));
  expect(line?.slice(1)).toEqual([bought, "1200.00", "24", "600.00", "0.00"]);

  // assets.csv: the three columns after the warranty, before id.
  const res = await page.request.get("/api/export/assets.csv", { headers: auth() });
  expect(res.status(), "GET /api/export/assets.csv").toBe(200);
  const exported = parseCsv(await res.text()).rows;
  const header = exported[0] ?? [];
  expect(header.indexOf("purchase_date")).toBe(header.indexOf("warranty_until") + 1);
  expect(
    header.slice(header.indexOf("purchase_date"), header.indexOf("purchase_date") + 3),
  ).toEqual(["purchase_date", "purchase_cost", "expected_life_months"]);
  const mine = exported.find((r) => r[r.length - 1] === pressId) ?? [];
  expect(mine[header.indexOf("purchase_date")]).toBe(bought);
  expect(mine[header.indexOf("purchase_cost")]).toBe("1200.00");
  expect(mine[header.indexOf("expected_life_months")]).toBe("24");

  // The hall's floor plan: a PNG of 800 × 400; the press placed by a tap, then dragged.
  await page.goto(`/locations/${hallId}`);
  const plan = page.getByTestId("location-plan");
  await plan.getByTestId("plan-file").setInputFiles({
    name: "hall.png",
    mimeType: "image/png",
    buffer: planPng(800, 400),
  });
  const image = plan.getByTestId("plan-image");
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(800);
  await plan.getByTestId("plan-edit-pins").click();
  await plan.getByTestId("plan-place-asset").selectOption(pressId);
  // The mouse works in window coordinates: the plan has to be on screen first.
  await plan.getByTestId("plan-viewport").scrollIntoViewIfNeeded();
  const box = await image.boundingBox();
  if (!box) throw new Error("no plan image box");
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.4);
  const pin = plan.getByTestId("plan-pin");
  await expect(pin).toHaveCount(1);
  await expect(pin).toHaveAttribute("data-lamp", "run");
  const placed = await pinPlace(page);
  expect(Math.abs(placed.x - 30)).toBeLessThan(1.5);
  expect(Math.abs(placed.y - 40)).toBeLessThan(1.5);
  const at = await pin.boundingBox();
  if (!at) throw new Error("no pin box");
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width / 2 + box.width * 0.2, at.y + at.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
  await expect.poll(async () => (await pinPlace(page)).x).toBeGreaterThan(45);
  await plan.getByTestId("plan-edit-pins").click();
  await synced(page);
  await page.reload();
  await expect(page.getByTestId("plan-pin")).toHaveCount(1, { timeout: 30_000 });
  const dragged = await pinPlace(page);
  expect(Math.abs(dragged.x - 50)).toBeLessThan(2);
  expect(Math.abs(dragged.y - 40)).toBeLessThan(2);

  // An open work order on the press: its lamp turns amber.
  await page.goto(`/work-orders/new?asset=${pressId}`);
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(`Leak ${RUN}`);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await page.goto(`/locations/${hallId}`);
  const amber = page.getByRole("button", { name: new RegExp(`${pressName}: Open work$`) });
  await expect(amber).toHaveAttribute("data-lamp", "warn", { timeout: 30_000 });

  // Zoom in scales the plan; a tap on the pin opens the press.
  const viewport = page.getByTestId("plan-viewport");
  const before = Number(await viewport.getAttribute("data-scale"));
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect
    .poll(async () => Number(await viewport.getAttribute("data-scale")))
    .toBeGreaterThan(before);
  await page.getByRole("button", { name: "Fit" }).click();
  await amber.click();
  await expect(page).toHaveURL(new RegExp(`/assets/${pressId}$`));
});
