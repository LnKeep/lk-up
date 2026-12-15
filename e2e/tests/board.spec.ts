// The wall board (contracts §160) against the real server, in the smoke project, as the smoke admin. A
// machine is made in the app and stopped by a public problem report (a stop and a new request). In
// Settings → Devices the admin adds a board for the machine's site and copies the address, which holds
// the token in its fragment. A fresh browser context (no session, nothing of the app) opens that
// address: the fragment is removed, the page is dark with nothing to touch, the machine is in "Down
// now" and the request under "New requests". The wall's token opens the data route and nothing else;
// reloading the address-less page still works from the kept token. Revoke in Settings → Devices, and
// the wall's next load says "Not authorised". Security words the audit rows.

import { expect, type Page, test } from "@playwright/test";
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

test("an admin adds a board for a site, a screen with no sign-in shows a stopped machine, and Revoke ends the screen's access", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);

  // ----- a machine, stopped by a problem report that also makes a new request -----
  const machine = `E2E ${RUN} Wall press`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(machine);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(machine, { timeout: 20_000 });
  await expect(page.getByTestId("asset-code")).toHaveText(/^[A-Z]+-\d+$/, { timeout: 20_000 });
  const code = (await page.getByTestId("asset-code").textContent()) ?? "";

  const context = await page.request.get(`/api/report/context?a=${assetId}`);
  expect(context.status()).toBe(200);
  const siteId = ((await context.json()) as { asset: { site_id: string } }).asset.site_id;
  const requestTitle = `Belt slips ${RUN}`;
  const reported = await page.request.post("/api/report", {
    data: { title: requestTitle, asset_id: assetId, stopped: true, priority: "high" },
  });
  expect(reported.status(), await reported.text()).toBe(201);

  // ----- Settings → Devices → Wall boards: add one for the machine's site -----
  await page.goto("/settings/devices");
  const boards = page.getByTestId("boards");
  await expect(boards).toBeVisible({ timeout: 20_000 });
  await boards.getByTestId("board-add").click();
  const dialog = page.getByTestId("board-add-dialog");
  const boardName = `Hall ${RUN} wall`;
  await dialog.getByTestId("board-name").fill(boardName);
  await dialog.getByTestId("board-site").selectOption(siteId);
  await dialog.getByTestId("board-add-confirm").click();
  const issued = page.getByTestId("board-issued");
  await expect(issued).toBeVisible();
  const address = await issued.getByTestId("board-url").inputValue();
  expect(address).toMatch(/\/board#t=lkboard_[A-Za-z0-9_-]{43}$/);
  await issued.getByTestId("board-copy").click();
  await expect(issued.getByTestId("board-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
  const token = new URL(address).hash.replace("#t=", "");
  await issued.getByTestId("board-done").click();
  await expect(page.getByTestId("board-issued")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(token);
  const row = boards.getByRole("row").filter({ hasText: boardName });
  await expect(row.getByTestId("board-row")).toHaveAttribute("data-state", "waiting");

  // ----- the wall: a fresh context, no session, opens the address -----
  const wall = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: SMOKE_URL });
  try {
    const screen = await wall.newPage();
    const url = new URL(address);
    await screen.goto(`${url.pathname}${url.hash}`);
    const down = screen.getByTestId("board-down");
    await expect(down).toBeVisible({ timeout: 20_000 });
    // the token is in the page's memory and storage, not in the address
    expect(new URL(screen.url()).hash).toBe("");
    expect(screen.url()).not.toContain(token);
    await expect(screen.getByTestId("board")).toHaveAttribute("data-state", "live");
    // dark whatever the device's setting, and nothing to touch
    await expect(screen.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(
      screen.getByTestId("board").locator("a, button, input, select, textarea"),
    ).toHaveCount(0);
    // the machine is down, by code and name, with how long
    await expect(down).toContainText(code);
    await expect(down).toContainText(machine);
    await expect(down).toContainText(/\d+ min/);
    // the request is under New requests, with its priority in words
    const requests = screen.getByTestId("board-requests");
    await expect(requests).toContainText(requestTitle);
    await expect(requests).toContainText("High");
    await expect(screen.getByTestId("board-updated")).toContainText(/Updated \d{2}:\d{2}/);

    // the wall's token opens the board data and nothing else
    const asWall = { Authorization: `Bearer ${token}` };
    const data = await screen.request.get("/api/board/data", { headers: asWall });
    expect(data.status()).toBe(200);
    expect(data.headers()["cache-control"]).toBe("no-store");
    const shown = (await data.json()) as { down: { items: Array<{ machine: { name: string } }> } };
    expect(shown.down.items.map((d) => d.machine.name)).toContain(machine);
    for (const other of ["/api/session", "/api/v1/me", "/sync/pull", "/api/admin/boards"]) {
      expect((await screen.request.get(other, { headers: asWall })).status(), other).toBe(401);
    }
    expect((await screen.request.get("/api/board/data")).status()).toBe(401);

    // a screen that restarted opens `/board` with no address fragment and carries on
    await screen.goto("/board");
    await expect(screen.getByTestId("board-down")).toContainText(machine, { timeout: 20_000 });

    // the admin's list shows the screen has asked
    await page.reload();
    await expect(row.getByTestId("board-row")).toHaveAttribute("data-state", "connected", {
      timeout: 20_000,
    });
    await expect(page.locator("body")).not.toContainText(token);

    // ----- Revoke asks first, then the screen's next load is "Not authorised" -----
    await row.getByTestId("board-revoke").click();
    const confirm = page.getByTestId("board-revoke-dialog");
    await expect(confirm).toContainText(`Revoke “${boardName}”?`);
    await confirm.getByTestId("board-revoke-confirm").click();
    await expect(row.getByTestId("board-row")).toHaveAttribute("data-state", "revoked");
    await expect(row.getByTestId("board-revoke")).toHaveCount(0);

    await screen.reload();
    await expect(screen.getByTestId("board")).toHaveAttribute("data-state", "unauthorized", {
      timeout: 20_000,
    });
    await expect(screen.getByTestId("board")).toContainText("Not authorised");
    await expect(screen.getByTestId("board-down")).toHaveCount(0);
    expect((await screen.request.get("/api/board/data", { headers: asWall })).status()).toBe(401);
    // the dead token is not kept: a restart says the screen is not set up
    await screen.goto("/board");
    await expect(screen.getByTestId("board")).toHaveAttribute("data-state", "unpaired");
  } finally {
    await wall.close();
  }

  // ----- Security words the audit rows -----
  await page.goto("/settings/security");
  const audit = page.getByRole("table", { name: "Audit log" });
  await expect(audit).toContainText("Wall board revoked", { timeout: 20_000 });
  await expect(audit).toContainText("Wall board made");
  await expect(page.locator("body")).not.toContainText(token);
});
