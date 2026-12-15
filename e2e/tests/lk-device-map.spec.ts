// Contracts §181.2 against the real server, in the smoke project, as the smoke admin (STATUS → Next
// G.5): a machine is linked to a device (the dialog's copied `lkup://device?…&key=lkdev_…`, the
// device's hello over the stand's request context), a work order «Gate 2 sensor loose» is written
// on the machine, the device pushes a `map_status` naming three mechanisms, and the machine's page
// shows Machine map — the Gate 2 chip red and worded Finding, Infeed amber, Capper neutral — and
// a tap on Gate 2 lists the work order, with the line that says it is matched by name. A newer map
// replaces the older, an older one is ignored with `stale_snapshot`. The key is never on the page.

import { expect, type Page, test } from "@playwright/test";
import { pickFromPageMenu } from "./asset-rows.ts";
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

test("a device's map statuses show on the machine's page as chips, and a tap on one lists the work order that mentions its name", async ({
  page,
}) => {
  test.setTimeout(180_000);

  // ----- a machine, a link for it, and the device bound by its first hello -----
  const machine = `E2E ${RUN} Packer`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(machine);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(machine, { timeout: 20_000 });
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

  const deviceName = `linekeeper-${RUN.toLowerCase()}`;
  const deviceId = `e2e-device-${RUN.toLowerCase()}`;
  const deviceCall = (path: string, data: unknown) =>
    page.request.post(path, { headers: { Authorization: `Bearer ${key}` }, data });
  const bound = await deviceCall("/api/lk/v1/hello", {
    contract: "lk-contract/1",
    device_id: deviceId,
    device_name: deviceName,
    software: "1.38.0",
    sent_at: Date.now(),
  });
  expect(bound.status(), await bound.text()).toBe(200);
  const answer = (await bound.json()) as { accepts: string[] };
  expect(answer.accepts).toContain("map_status");

  // ----- a work order on the machine that says «Gate 2», and one that does not -----
  const mention = `Gate 2 sensor loose ${RUN}`;
  await page.goto(`/work-orders/new?asset=${assetId}`);
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(mention);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(ULID_PATH("work-orders"));
  const woId = idFrom(page, "work-orders");
  await page.goto(`/work-orders/new?asset=${assetId}`);
  await woForm.getByLabel("Title").fill(`Lubricate the chain ${RUN}`);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(ULID_PATH("work-orders"));
  const otherWo = idFrom(page, "work-orders");

  // ----- the device pushes its map -----
  const mapStatus = async (id: string, at: number, groups: unknown[], more = 0) => {
    const res = await deviceCall("/api/lk/v1/events", {
      contract: "lk-contract/1",
      device_id: deviceId,
      sent_at: Date.now(),
      events: [{ event_id: id, kind: "map_status", at, groups, more }],
    });
    expect(res.status(), await res.text()).toBe(200);
    return ((await res.json()) as { results: Array<{ status: string; reason?: string }> })
      .results[0];
  };
  const now = Date.now();
  expect(
    await mapStatus(
      `e2e-map-${RUN}-1`,
      now - MIN,
      [
        { group: "Gate 2", state: "finding", signals: 7, finding_code: "no_motion" },
        { group: "Infeed", state: "drift", signals: 5 },
        { group: "Capper", state: "ok", signals: 3 },
      ],
      2,
    ),
  ).toEqual({ event_id: `e2e-map-${RUN}-1`, status: "accepted" });

  // ----- the machine's page: a chip per mechanism, each with its word -----
  await page.goto(`/assets/${assetId}`);
  const block = page.getByTestId("machine-map");
  await expect(block).toBeVisible({ timeout: 20_000 });
  await expect(block.getByRole("heading", { name: "Machine map" })).toBeVisible();
  await expect(block.getByTestId("map-from")).toContainText(`From LineKeeper device ${deviceName}`);
  const chips = block.getByTestId("map-chip");
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toHaveAttribute("data-group", "Gate 2");
  await expect(chips.nth(0)).toHaveAttribute("data-state", "finding");
  await expect(chips.nth(0).getByTestId("map-chip-word")).toHaveText("Finding");
  await expect(chips.nth(1)).toHaveAttribute("data-state", "drift");
  await expect(chips.nth(1).getByTestId("map-chip-word")).toHaveText("Slower than before");
  await expect(chips.nth(2).getByTestId("map-chip-word")).toHaveText("Nothing flagged");
  await expect(block.getByTestId("map-more")).toHaveText("+2 more on the device");

  // ----- a tap on Gate 2: the work order that says so, and the line that says why -----
  await chips.nth(0).click();
  const sheet = block.getByTestId("map-sheet");
  await expect(sheet.getByRole("heading", { name: "Records that mention Gate 2" })).toBeVisible();
  await expect(sheet.getByTestId("map-sheet-code")).toHaveText("Finding code: no_motion");
  await expect(sheet.getByTestId("map-sheet-match")).toContainText("Matched by name");
  const orders = sheet.getByTestId("map-list-work-orders");
  await expect(orders.getByRole("link", { name: mention })).toHaveAttribute(
    "href",
    `/work-orders/${woId}`,
  );
  await expect(orders.getByRole("link", { name: `Lubricate the chain ${RUN}` })).toHaveCount(0);
  await expect(sheet.locator(`a[href="/work-orders/${otherWo}"]`)).toHaveCount(0);
  // another mechanism has nothing: it says so
  await chips.nth(2).click();
  await expect(sheet.getByTestId("map-sheet-none")).toBeVisible();
  await expect(sheet.getByTestId("map-sheet-none")).toContainText("No record mentions “Capper”.");
  // the link goes to the work order
  await chips.nth(0).click();
  await orders.getByRole("link", { name: mention }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${woId}$`));

  // ----- a newer map replaces the older one; an older one is ignored -----
  expect(
    await mapStatus(`e2e-map-${RUN}-2`, now, [{ group: "Gate 2", state: "ok", signals: 7 }]),
  ).toEqual({ event_id: `e2e-map-${RUN}-2`, status: "accepted" });
  expect(await mapStatus(`e2e-map-${RUN}-3`, now - 5 * MIN, [])).toEqual({
    event_id: `e2e-map-${RUN}-3`,
    status: "ignored",
    reason: "stale_snapshot",
  });
  await page.goto(`/assets/${assetId}`);
  await expect(block.getByTestId("map-chip")).toHaveCount(1, { timeout: 20_000 });
  await expect(block.getByTestId("map-chip").first().getByTestId("map-chip-word")).toHaveText(
    "Nothing flagged",
  );
  await expect(block.getByTestId("map-more")).toHaveCount(0);

  // the key never reached the page
  await expect(page.locator("body")).not.toContainText(key);
});
