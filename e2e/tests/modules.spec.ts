// The Parts module switch against the real server (contracts §45 item 6): the smoke admin turns
// Parts off under Settings → Modules (contracts §95.1 moved the switches there from the
// Organization page); the sidebar and the phone's More sheet lose
// Parts, `/parts` says the module is off with the way back to Settings, the search skips parts;
// then turns it on again and Parts is back. The spec runs in its own project after the smoke
// tests: while the module is off, every other spec's Parts would be hidden on this server.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

test.beforeEach(() => {
  serverOnly();
});

/** The Parts switch of Settings → Modules, once the org row is there. */
async function partsSwitch(page: Page) {
  await page.goto("/settings/modules");
  const group = page.getByTestId("modules-setting");
  await expect(group).toBeVisible();
  return group.getByLabel("Parts");
}

/** Waits until the page's queue is empty: the setting has reached the server. */
async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

test("Parts off hides the tab and the sidebar entry; on brings them back", async ({ page }) => {
  test.slow(); // two settings writes and their sync rounds, one viewport change
  await signIn(page);
  const sidebar = page.getByRole("navigation", { name: "Main navigation" });
  await page.goto("/");
  await expect(sidebar.getByRole("link", { name: "Parts" })).toBeVisible({ timeout: 20_000 });

  const off = await partsSwitch(page);
  await expect(off).toBeChecked();
  try {
    // A click, not `uncheck()`: the box is controlled by the replica and flips a moment after
    // the write lands in the page's node, later than `uncheck()` verifies.
    await off.click();
    await expect(off).not.toBeChecked();
    await synced(page);

    // the desktop sidebar
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dashboard", {
      timeout: 20_000,
    });
    await expect(sidebar.getByRole("link", { name: "Parts" })).toHaveCount(0);
    await expect(sidebar.getByRole("link", { name: "Documents" })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "PM" })).toBeVisible();

    // the parts pages say so, with the way back to Settings for a manager and up
    await page.goto("/parts");
    const gate = page.getByTestId("parts-off");
    await expect(gate).toContainText("Parts are turned off for this organization");
    await gate.getByRole("link", { name: "Turn Parts on in Settings" }).click();
    await expect(page).toHaveURL(/\/settings\/modules$/);

    // the phone's More sheet (the bar never had Parts)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const tabs = page.getByRole("navigation", { name: "Main navigation" });
    await expect(tabs.getByRole("link")).toHaveText(["Home", "Work orders", "Scan", "Requests"]);
    await tabs.getByRole("button", { name: "More" }).click();
    const sheet = page.getByRole("dialog", { name: "More" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("link", { name: "Documents" })).toBeVisible();
    await expect(sheet.getByRole("link", { name: "Parts" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1280, height: 800 });
  } finally {
    // on again, whatever happened above: the other specs' server keeps its Parts
    const on = await partsSwitch(page);
    if (!(await on.isChecked())) await on.click();
    await expect(on).toBeChecked();
    await synced(page);
  }

  await page.goto("/");
  await expect(sidebar.getByRole("link", { name: "Parts" })).toBeVisible({ timeout: 20_000 });
  await page.goto("/parts");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Parts", { timeout: 20_000 });
  await expect(page.getByTestId("parts-off")).toHaveCount(0);
});
