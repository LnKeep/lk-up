// Contracts §146.1 against the real server, in the smoke project, as the smoke admin (STATUS → Next
// H.2): on a machine's page an administrator presses Connect device…, makes the link and copies it (the
// browser has no scanner; the phone app's scan is the unit tests' and the owner's phone check); the
// copied `lkup://device?…&key=lkdev_…` is what the device takes, and the device's first hello (the
// stand's request context) binds it. Settings → LineKeeper devices then lists the link as Connected
// with the device's name, software and last contact; a second link for the machine is refused in
// words; Revoke in the browser makes the link Revoked and the device's next call is 401; Security
// words the audit rows. The key is never on the page.

import { expect, type Page, test } from "@playwright/test";
import { pickFromPageMenu } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);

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

test("an admin links a device to a machine, the device binds it, Revoke cuts it off", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const machine = `E2E ${RUN} Press`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(machine);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(machine, { timeout: 20_000 });
  // the server numbers the machine; the link and the device's page call it «code name»
  await expect(page.getByTestId("asset-code")).toHaveText(/^[A-Z]+-\d+$/, { timeout: 20_000 });
  const code = (await page.getByTestId("asset-code").textContent()) ?? "";
  const label = `${code} ${machine}`;

  // ----- Connect device…: the name is the machine's, the link is made once and copied -----
  await pickFromPageMenu(page, "asset-connect-device");
  const dialog = page.getByTestId("connect-device-dialog");
  await expect(dialog.getByTestId("connect-device-name")).toHaveValue(machine);
  const linkName = `Press line ${RUN}`;
  await dialog.getByTestId("connect-device-name").fill(linkName);
  await dialog.getByTestId("connect-device-make").click();
  const made = page.getByTestId("connect-device-made");
  await expect(made.getByTestId("connect-device-link-made")).toContainText(
    `The link for ${label} is made.`,
  );
  // the browser has no scanner: copying the link is the way to the device
  await expect(made.getByTestId("connect-device-scan")).toHaveCount(0);
  await expect(made.getByTestId("connect-device-no-scanner")).toContainText("Paste the link");
  await made.getByTestId("connect-device-copy").click();
  await expect(made.getByTestId("connect-device-copy")).toHaveText("Copied");
  const connect = await page.evaluate(() => navigator.clipboard.readText());
  const parsed = new URL(connect);
  expect(parsed.protocol).toBe("lkup:");
  expect(parsed.host).toBe("device");
  const key = parsed.searchParams.get("key") ?? "";
  expect(key).toMatch(/^lkdev_[A-Za-z0-9_-]{43}$/);
  expect(parsed.searchParams.get("url")).toMatch(/^https:\/\//);
  expect(parsed.searchParams.get("fp")).toMatch(/^sha256:/);
  expect(parsed.searchParams.get("id")).toBeTruthy();
  // the key is in the copied text only
  await expect(page.locator("body")).not.toContainText(key);
  await made.getByTestId("connect-device-done").click();
  await expect(page.getByTestId("connect-device-made")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(key);

  // ----- a second link for the machine is refused in words -----
  await pickFromPageMenu(page, "asset-connect-device");
  await page.getByTestId("connect-device-make").click();
  const has = page.getByTestId("connect-device-has-device");
  await expect(has).toContainText("This machine already has a device.");
  await has.getByRole("link").click();
  await expect(page).toHaveURL(/\/settings\/lk-devices$/);

  // ----- Settings → LineKeeper devices: waiting until the device's first hello -----
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("LineKeeper devices", {
    timeout: 20_000,
  });
  const table = page.getByTestId("lk-devices");
  const row = table.getByRole("row").filter({ hasText: linkName });
  await expect(row.getByTestId("lk-device-row")).toHaveAttribute("data-state", "waiting");
  await expect(row).toContainText("Waiting for the device");
  await expect(row).toContainText("Not connected yet");
  await expect(row).toContainText("No contact yet");
  await expect(row.getByRole("link", { name: label })).toHaveAttribute(
    "href",
    `/assets/${assetId}`,
  );

  // ----- the device: its first hello binds the link -----
  const deviceCall = (path: string, data: unknown) =>
    page.request.post(path, { headers: { Authorization: `Bearer ${key}` }, data });
  const hello = {
    contract: "lk-contract/1",
    device_id: `e2e-device-${RUN.toLowerCase()}`,
    device_name: `linekeeper-${RUN.toLowerCase()}`,
    software: "1.37.0",
  };
  const bound = await deviceCall("/api/lk/v1/hello", { ...hello, sent_at: Date.now() });
  expect(bound.status(), await bound.text()).toBe(200);
  const answer = (await bound.json()) as { asset: { id: string; name: string } };
  expect(answer.asset).toMatchObject({ id: assetId, name: machine });

  await page.reload();
  await expect(row.getByTestId("lk-device-row")).toHaveAttribute("data-state", "connected", {
    timeout: 20_000,
  });
  await expect(row).toContainText(hello.device_name);
  await expect(row).toContainText("1.37.0");
  await expect(row).toContainText("Connected");
  await expect(row).not.toContainText("No contact yet");
  await expect(page.locator("body")).not.toContainText(key);

  // ----- Revoke asks first, then cuts the device off at once -----
  await row.getByTestId("lk-device-revoke").click();
  const confirm = page.getByTestId("lk-device-revoke-dialog");
  await expect(confirm).toContainText(`Revoke “${linkName}”?`);
  await confirm.getByTestId("lk-device-revoke-confirm").click();
  await expect(row.getByTestId("lk-device-row")).toHaveAttribute("data-state", "revoked");
  await expect(row.getByTestId("lk-device-revoke")).toHaveCount(0);
  const refused = await deviceCall("/api/lk/v1/hello", { ...hello, sent_at: Date.now() });
  expect(refused.status()).toBe(401);

  // ----- Security words the three audit rows -----
  await page.goto("/settings/security");
  const audit = page.getByRole("table", { name: "Audit log" });
  await expect(audit).toContainText("LineKeeper device link revoked", { timeout: 20_000 });
  await expect(audit).toContainText("LineKeeper device connected");
  await expect(audit).toContainText("LineKeeper device link made");
  await expect(page.locator("body")).not.toContainText(key);

  // ----- the machine can be linked again once the old link is revoked -----
  await page.goto(`/assets/${assetId}`);
  await pickFromPageMenu(page, "asset-connect-device");
  await page.getByTestId("connect-device-make").click();
  await expect(page.getByTestId("connect-device-made")).toBeVisible({ timeout: 20_000 });
});
