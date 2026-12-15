// Contracts §95.2 against the real server: every Reports block has PDF and Excel beside its CSV;
// the work orders block downloads `lkup-report-work-orders-<from>-<to>.pdf` (a `%PDF-` file) and
// the parts block the `.xlsx` (a zip) under the block's CSV name, through §70's table routes.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

test.beforeEach(() => {
  serverOnly();
});

test("a Reports block as PDF and as Excel", async ({ page }) => {
  await signIn(page);
  await page.goto("/reports");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reports", { timeout: 20_000 });
  const blocks = page.locator("section.report");
  await expect(blocks.first()).toBeVisible();
  const count = await blocks.count();
  expect(count).toBeGreaterThanOrEqual(9);
  for (let i = 0; i < count; i++) {
    const block = blocks.nth(i);
    await expect(block.getByRole("button", { name: "Export as CSV" })).toBeVisible();
    await expect(block.getByRole("button", { name: "Export as PDF" })).toBeVisible();
    await expect(block.getByRole("button", { name: "Export as Excel" })).toBeVisible();
  }

  const pdf = page.waitForEvent("download");
  await page.getByTestId("report-work-orders-pdf").click();
  const pdfFile = await pdf;
  expect(pdfFile.suggestedFilename()).toMatch(
    /^lkup-report-work-orders-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.pdf$/,
  );
  expect(
    readFileSync(await pdfFile.path())
      .subarray(0, 5)
      .toString("latin1"),
  ).toBe("%PDF-");

  const xlsx = page.waitForEvent("download");
  await page.getByTestId("report-parts-xlsx").click();
  const xlsxFile = await xlsx;
  expect(xlsxFile.suggestedFilename()).toMatch(
    /^lkup-report-parts-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.xlsx$/,
  );
  expect(
    readFileSync(await xlsxFile.path())
      .subarray(0, 2)
      .toString("latin1"),
  ).toBe("PK");
  await expect(page.getByTestId("reports-status")).toHaveText(/^Downloaded lkup-report-parts-/);
});
