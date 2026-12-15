// Contracts §189 against the real server, in the smoke project, as the smoke admin (STATUS → Next
// N.3): a machine is linked to a device (the dialog's copied `lkup://device?…&key=lkdev_…`, the
// device's hello over the stand's request context), the device pushes a `drawing_parts` snapshot,
// and the machine's Bill of materials shows **On the drawing** — a number that is not in the catalog
// is added as a new part with one tap: the part has no stock, and the row turns into «In this
// machine's parts». A second machine, whose device sends the same number, finds that part in the
// catalog and links it with **Add to this machine**. A hidden number folds away and comes back.
// Screenshots of the block at a phone and a desktop width go to the test's output folder.

import { expect, type Page, test } from "@playwright/test";
import { openRow, pickFromPageMenu } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const MIN = 60_000;

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: SMOKE_URL,
  });
  await signIn(page);
});

interface Linked {
  assetId: string;
  deviceName: string;
  push: (parts: unknown[], over?: Record<string, unknown>) => Promise<{ status: string }>;
}

/** A machine, a link for it, the device bound by its first hello; `push` sends a drawing snapshot. */
async function linkedMachine(page: Page, name: string, tag: string): Promise<Linked> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name, { timeout: 20_000 });
  await expect(page.getByTestId("asset-code")).toHaveText(/^[A-Z]+-\d+$/, { timeout: 20_000 });

  await pickFromPageMenu(page, "asset-connect-device");
  const dialog = page.getByTestId("connect-device-dialog");
  await dialog.getByTestId("connect-device-make").click();
  const made = page.getByTestId("connect-device-made");
  await expect(made.getByTestId("connect-device-link-made")).toBeVisible({ timeout: 20_000 });
  await made.getByTestId("connect-device-copy").click();
  await expect(made.getByTestId("connect-device-copy")).toHaveText("Copied");
  const key =
    new URL(await page.evaluate(() => navigator.clipboard.readText())).searchParams.get("key") ??
    "";
  expect(key).toMatch(/^lkdev_[A-Za-z0-9_-]{43}$/);
  await made.getByTestId("connect-device-done").click();

  const deviceName = `linekeeper-${tag}`;
  const deviceId = `e2e-device-${tag}`;
  const call = (path: string, data: unknown) =>
    page.request.post(path, { headers: { Authorization: `Bearer ${key}` }, data });
  const bound = await call("/api/lk/v1/hello", {
    contract: "lk-contract/1",
    device_id: deviceId,
    device_name: deviceName,
    software: "1.38.0",
    sent_at: Date.now(),
  });
  expect(bound.status(), await bound.text()).toBe(200);
  expect(((await bound.json()) as { accepts: string[] }).accepts).toContain("drawing_parts");

  let n = 0;
  const push = async (parts: unknown[], over: Record<string, unknown> = {}) => {
    n += 1;
    const res = await call("/api/lk/v1/events", {
      contract: "lk-contract/1",
      device_id: deviceId,
      sent_at: Date.now(),
      events: [
        {
          event_id: `e2e-dp-${tag}-${n}`,
          kind: "drawing_parts",
          at: Date.now() - MIN + n * 1000,
          drawing: { documents: [{ key: "d1", title: "Main panel", revision: "B" }] },
          parts,
          more: 0,
          without_number: 0,
          ...over,
        },
      ],
    });
    expect(res.status(), await res.text()).toBe(200);
    return (
      ((await res.json()) as { results: Array<{ status: string }> }).results[0] ?? {
        status: "none",
      }
    );
  };
  return { assetId, deviceName, push };
}

const drawingPart = (catalog: string, over: Record<string, unknown> = {}) => ({
  catalog,
  for: [{ ref: "TS1", kind: "temperature controller" }],
  more_for: 0,
  sheets: [{ doc: "d1", sheet: 4 }],
  by: "person",
  checked: true,
  uncertain: false,
  ...over,
});

test("a manager adds a number from the drawing as a new part without stock; a second machine finds it in the catalog", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const number = `E5CC-${RUN}-000`;
  const other = `F-${RUN}-20`;

  // ----- machine A: a drawing with two numbers -----
  const a = await linkedMachine(page, `E2E ${RUN} Packer A`, `a${RUN.toLowerCase()}`);
  expect(
    await a.push(
      [
        drawingPart(number, { words: `Temperature controller ${RUN}`, maker: "Omron" }),
        drawingPart(other, { uncertain: true, checked: false, words: `Fuse ${RUN}` }),
      ],
      { more: 3, without_number: 1 },
    ),
  ).toMatchObject({ status: "accepted" });

  await page.goto(`/assets/${a.assetId}`);
  await openRow(page, "parts");
  const block = page.getByTestId("drawing-parts");
  await expect(block).toBeVisible({ timeout: 30_000 });
  await expect(block.getByRole("heading", { name: "On the drawing" })).toBeVisible();
  await expect(block.getByTestId("drawing-parts-from")).toContainText(
    `From the drawing “Main panel” rev B, read by LineKeeper device ${a.deviceName}`,
  );
  const row = (catalog: string) =>
    block.getByTestId("drawing-part").filter({ has: page.getByText(catalog, { exact: true }) });
  await expect(block.getByTestId("drawing-part")).toHaveCount(2);
  await expect(row(number).getByTestId("drawing-part-state")).toHaveText("Not in your catalog");
  await expect(row(other).getByTestId("drawing-part-trust")).toHaveText(
    "Not checked · Read with doubt",
  );
  await expect(row(number).getByTestId("drawing-part-where")).toHaveText(
    "For TS1 (temperature controller) · sheet 4",
  );
  await expect(block.getByTestId("drawing-parts-more")).toHaveText("+3 more parts on the device");
  await expect(block.getByTestId("drawing-parts-nonumber")).toHaveText(
    "1 part on the drawing has no number and is not listed",
  );

  // the block at a desktop width and at a phone width
  await block.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("drawing-parts-desktop.png"),
    fullPage: false,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openRow(page, "parts");
  await block.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("drawing-parts-phone.png"), fullPage: false });
  await page.setViewportSize({ width: 1280, height: 800 });

  // ----- Add as a new part -----
  await row(number).getByTestId("drawing-part-new").click();
  await expect(row(number).getByTestId("drawing-part-state")).toContainText(
    "In this machine's parts: P-",
    { timeout: 30_000 },
  );
  await expect(row(number).getByTestId("drawing-part-new")).toHaveCount(0);
  const code = (await row(number).getByTestId("drawing-part-state").innerText()).replace(
    "In this machine's parts: ",
    "",
  );
  expect(code).toMatch(/^P-\d+$/);

  // the part is on the machine's list, with no stock, and its description names the drawing
  const fits = page.getByTestId("asset-parts").getByTestId("asset-parts-list");
  const fitRow = fits.locator("li").filter({ hasText: `Temperature controller ${RUN}` });
  await expect(fitRow).toHaveCount(1, { timeout: 30_000 });
  await expect(fitRow.getByTestId("part-stock")).toContainText("0");
  await fitRow.getByRole("link").first().click();
  await expect(page).toHaveURL(ULID_PATH("parts"));
  await expect(page.getByTestId("part-code")).toHaveText(code);
  await expect(page.getByTestId("part")).toContainText(
    "On the drawing “Main panel” rev B, sheet 4, for TS1.",
  );
  await expect(page.getByTestId("part")).toContainText(
    `Added from LineKeeper device ${a.deviceName}`,
  );
  await expect(page.getByTestId("part-fits").getByRole("link", { name: /Packer A/ })).toBeVisible();
  await expect(page.getByTestId("part").getByTestId("part-stock").first()).toContainText("0");

  // ----- Hide and Show again -----
  await page.goto(`/assets/${a.assetId}`);
  await openRow(page, "parts");
  await expect(block).toBeVisible({ timeout: 30_000 });
  await row(other).getByTestId("drawing-part-hide").click();
  await expect(block.getByTestId("drawing-part")).toHaveCount(1, { timeout: 20_000 });
  await expect(block.getByTestId("drawing-parts-hidden").locator("summary")).toHaveText(
    "Hidden: 1",
  );
  await page.reload();
  await openRow(page, "parts");
  await expect(block.getByTestId("drawing-part")).toHaveCount(1, { timeout: 30_000 });
  await block.getByTestId("drawing-parts-hidden").locator("summary").click();
  await block.getByTestId("drawing-part-show").click();
  await expect(block.getByTestId("drawing-part")).toHaveCount(2, { timeout: 20_000 });
  await expect(block.getByTestId("drawing-parts-hidden")).toHaveCount(0);

  // ----- machine B: its device prints the same number; the part is found in the catalog -----
  const b = await linkedMachine(page, `E2E ${RUN} Packer B`, `b${RUN.toLowerCase()}`);
  expect(await b.push([drawingPart(number.toLowerCase())])).toMatchObject({ status: "accepted" });
  await page.goto(`/assets/${b.assetId}`);
  await openRow(page, "parts");
  const blockB = page.getByTestId("drawing-parts");
  await expect(blockB).toBeVisible({ timeout: 30_000 });
  const rowB = blockB.getByTestId("drawing-part");
  await expect(rowB.getByTestId("drawing-part-state")).toHaveText(`In your catalog: ${code}`, {
    timeout: 30_000,
  });
  await rowB.getByTestId("drawing-part-link").click();
  await expect(rowB.getByTestId("drawing-part-state")).toHaveText(
    `In this machine's parts: ${code}`,
    { timeout: 30_000 },
  );
  // one part serves both machines: nothing new was made for B
  const fitsB = page.getByTestId("asset-parts").getByTestId("asset-parts-list");
  await expect(fitsB.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
});
