import { expect, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

// Contracts §73.3: a device whose stored version is older than the server's shows «Updated to X —
// What's new» once; opening it lands on What's new at that version and the banner stays gone.
// Contracts §73.4: the Feature status page needs no sign-in.

test("an older stored version shows the update banner once, and What's new opens at the version", async ({
  page,
}) => {
  serverOnly();
  const health = (await (await page.request.get("/api/health")).json()) as { version: string };
  await signIn(page);
  // the first run stored the server's version silently: no banner
  await expect(page.getByTestId("health-version")).toHaveText(`v${health.version}`);
  await expect(page.getByTestId("whats-new-banner")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("lkup.seen_version")))
    .toBe(health.version);

  await page.evaluate(() => localStorage.setItem("lkup.seen_version", "0.1.0"));
  await page.reload();
  const banner = page.getByTestId("whats-new-banner");
  await expect(banner).toContainText(`Updated to ${health.version}`);
  await banner.getByRole("link", { name: "What's new" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/whats-new\\?v=${health.version.replace(/\./g, "\\.")}$`),
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("What's new");
  await expect(page.getByTestId("whats-new-banner")).toHaveCount(0);

  await page.goto("/");
  await expect(page.getByTestId("health-version")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("whats-new-banner")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("lkup.seen_version")))
    .toBe(health.version);

  // the footer's version opens What's new too
  await page.getByTestId("health-version").click();
  await expect(page).toHaveURL(/\/whats-new$/);
});

test("Feature status opens without signing in", async ({ page }) => {
  serverOnly();
  await page.goto("/features");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Feature status");
  await expect(page.getByTestId("feature-promise")).toHaveText(
    "Core is free forever; no feature moves to a paid plan.",
  );
  await expect(page.getByRole("table").first()).toBeVisible();
});
