import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("a theme applies at once, survives a reload and Reset returns to the light wall", async ({
  page,
}) => {
  const html = page.locator("html");
  await page.goto("/settings");
  await page.getByRole("link", { name: "Appearance" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Appearance");
  await expect(html).not.toHaveAttribute("data-theme");
  const wall = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  await page.getByRole("radio", { name: /^Dark/ }).check();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .not.toBe(wall);

  // The inline script in index.html sets the theme before the app starts.
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark", { timeout: 20_000 });
  await expect(page.getByRole("radio", { name: /^Dark/ })).toBeChecked();

  await page.getByTestId("lamps-cvd").check();
  await expect(html).toHaveAttribute("data-lamps", "cvd");

  await page.getByTestId("appearance-reset").click();
  await expect(html).not.toHaveAttribute("data-theme");
  await expect(html).not.toHaveAttribute("data-lamps");
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe(wall);
});
