// Settings → Documents (contracts §135.5): an admin picks the Andon preset and saves; a list PDF
// printed afterwards carries the embedded Source Sans (two TrueType font files), a sample page
// is served for the draft theme; at the end the theme goes back to Modern so the other specs
// print as before.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});
// Two saves, each pushed by the browser's own sync round, and PDFs drawn in between.
test.setTimeout(180_000);

function adminToken(): string {
  return (JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode).token;
}

/** The TrueType font files embedded in a list PDF printed now (pdf-lib packs its objects into
 * object streams, so the bytes are parsed, not searched). */
async function fontFiles(page: Page): Promise<number> {
  const res = await page.request.post("/api/print/table.pdf?lang=en", {
    headers: { Authorization: `Bearer ${adminToken()}` },
    data: {
      list: "work_orders",
      title: "Work orders",
      filters: "",
      columns: [{ label: "Number" }, { label: "Title" }],
      rows: [["WO-1", "Check the guard"]],
    },
  });
  expect(res.status()).toBe(200);
  const doc = await PDFDocument.load(new Uint8Array(await res.body()));
  let count = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict && object.has(PDFName.of("FontFile2"))) count += 1;
  }
  return count;
}

async function choose(page: Page, preset: string): Promise<void> {
  await page.goto("/settings/documents");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Document theme");
  await page.getByTestId(`theme-preset-${preset}`).check();
  await page.getByTestId("theme-save").click();
  await expect(page.getByTestId("theme-save")).toBeDisabled();
  // the server has the setting once the browser's sync round pushed it: the badge says Synced
  // (the page has a second «Synced» since §155: the machine case sheet's own, so the theme's region)
  await expect(
    page.getByRole("region", { name: "Document theme" }).getByText("Synced", { exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
}

test("the Andon preset reaches the list PDF; the sample is drawn for the draft", async ({
  page,
}) => {
  await page.goto("/settings/documents");
  await expect(page.getByTestId("theme-preset-modern")).toBeChecked();
  await expect(page.getByTestId("theme-preview")).toHaveAttribute("data-state", "shown");

  try {
    await choose(page, "andon");
    await expect.poll(() => fontFiles(page), { timeout: 60_000 }).toBe(2);
  } finally {
    await choose(page, "modern");
  }
  await expect.poll(() => fontFiles(page), { timeout: 60_000 }).toBe(0);
});
