// The downtime import (contracts §143, §144) as the smoke admin against the real server: a new
// machine, three stops from a CSV (one with a built-in reason and an end, one with a new reason and
// minutes down, one with an empty reason — "Not specified"), the preview, the import, the
// machine's history and the new reason under Settings.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("import three stops for a machine: the preview, the write, the history and the new reason", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const name = `E2E ${RUN} Sealer`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");

  await page.goto("/downtime/import");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import downtime", {
    timeout: 20_000,
  });
  const reason = `E2E ${RUN} film jam`;
  const csv = [
    "asset,started,ended,minutes,reason,note",
    `${name},2025-03-04 08:15,2025-03-04 16:40,,breakdown,Belt torn`,
    `${name},2025-03-06 06:00,,90,${reason},Film roll jammed`,
    `${name},2025-03-08 10:00,2025-03-08 10:30,,,Nobody said why`,
  ].join("\r\n");
  await page.getByTestId("csv-file").setInputFiles({
    name: "downtime.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`${csv}\r\n`, "utf8"),
  });
  const mapping = page.getByTestId("csv-mapping");
  await expect(mapping.getByLabel("Field for minutes")).toHaveValue("minutes");
  await expect(page.getByTestId("import-ready")).toHaveText("3 ready to import");
  await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
  await expect(page.getByTestId("import-new-reasons")).toHaveText("1 new reason");
  // An empty reason cell reads "Not specified", not "Breakdown" (contracts §144).
  const noReason = page.getByTestId("import-preview").getByRole("row").filter({
    hasText: "Nobody said why",
  });
  await expect(noReason).toContainText("Not specified");
  await page.getByRole("button", { name: "Import 3 stops" }).click();
  const summary = page.getByTestId("import-summary");
  await expect(summary).toBeVisible({ timeout: 60_000 });
  await expect(summary.getByTestId("import-server")).toHaveText(
    "The server has confirmed everything.",
    { timeout: 60_000 },
  );

  // The machine's history: the three stops, ended, with their reasons.
  await page.goto(`/assets/${assetId}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name, { timeout: 20_000 });
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "false");
  const history = page.getByTestId("asset-history");
  await history.getByRole("button", { name: /^Downtime/ }).click();
  const items = history.getByTestId("history-items").getByRole("listitem");
  await expect(items).toHaveCount(6);
  await expect(history.getByTestId("history-items")).toContainText("Breakdown");
  await expect(history.getByTestId("history-items")).toContainText(reason);
  await expect(history.getByTestId("history-items")).toContainText("Not specified");

  // The new reason is a configurable one of the site now.
  await page.goto("/settings/downtime-reasons");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Downtime reasons", {
    timeout: 20_000,
  });
  await expect(page.getByText(reason)).toBeVisible();
});
