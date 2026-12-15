import { expect, test } from "@playwright/test";
import { chooseLanguage, signIn } from "./helpers.ts";

// The shell needs a session (plan 5.8): without one every screen shows /sign-in.
test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("switching language to Español changes a known heading and persists", async ({ page }) => {
  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });

  await chooseLanguage(page, "Español");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Órdenes de trabajo");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Órdenes de trabajo", {
    timeout: 20_000,
  });

  await chooseLanguage(page, "English");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders");
});
