import { expect, test } from "@playwright/test";
import { chooseLanguage, signIn } from "./helpers.ts";

// Contracts §93: the «?» in a page header opens that page's help in a side sheet; «All help» and
// the search reach every other page's help; the help is in the bundle, so with the network gone
// it still opens on other pages; and it follows the language switch.

test("the «?» opens each page's help, All help and search work, and the help opens offline", async ({
  page,
  context,
}) => {
  await signIn(page);
  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });

  const button = page.getByTestId("help-button");
  await button.click();
  const sheet = page.getByTestId("help-sheet");
  await expect(sheet.getByRole("heading", { level: 2 })).toHaveText("Work orders");
  await expect(sheet.getByTestId("help-page")).toHaveAttribute("data-help", "work-orders");
  await expect(sheet.getByTestId("help-video")).toHaveCount(0);

  // search across all the help, then back to this page's help
  await sheet.getByTestId("help-search").fill("unscheduled");
  await sheet
    .getByTestId("help-results")
    .getByRole("button", { name: /Calendar/ })
    .click();
  await expect(sheet.getByTestId("help-page")).toHaveAttribute("data-help", "calendar");
  await sheet.getByRole("button", { name: "This page's help" }).click();
  await expect(sheet.getByTestId("help-page")).toHaveAttribute("data-help", "work-orders");

  // All help: every page, by title
  await sheet.getByTestId("help-all").click();
  await expect(sheet.getByRole("heading", { level: 2 })).toHaveText("All help");
  await expect(sheet.getByTestId("help-index").getByRole("button")).not.toHaveCount(0);
  await sheet.getByTestId("help-index").getByRole("button", { name: "Parts", exact: true }).click();
  await expect(sheet.getByTestId("help-page")).toHaveAttribute("data-help", "parts");

  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(button).toBeFocused();

  // offline: other pages' help still opens (it ships in the app, nothing is fetched)
  await context.setOffline(true);
  try {
    for (const [key, link, title] of [
      ["assets", "Assets", "Assets"],
      ["pm", "PM", "Preventive maintenance"],
    ] as const) {
      await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("link", { name: link, exact: true })
        .click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
      await page.getByTestId("help-button").click();
      await expect(page.getByTestId("help-page")).toHaveAttribute("data-help", key);
      await page.getByTestId("help-sheet").getByRole("button", { name: "Close" }).click();
      await expect(page.getByTestId("help-sheet")).toHaveCount(0);
    }
  } finally {
    await context.setOffline(false);
  }
});

test("the help follows the language", async ({ page }) => {
  await signIn(page);
  await page.goto("/calendar");
  await chooseLanguage(page, "Español");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Calendario");
  await page.getByTestId("help-button").click();
  const sheet = page.getByTestId("help-sheet");
  await expect(sheet.getByRole("heading", { level: 2 })).toHaveText("Calendario");
  await expect(sheet.getByTestId("help-page")).toHaveAttribute("lang", "es");
  await expect(sheet.getByTestId("help-search")).toHaveAttribute(
    "placeholder",
    "Buscar en la ayuda",
  );
  await page.keyboard.press("Escape");
  await chooseLanguage(page, "English");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Calendar");
});
