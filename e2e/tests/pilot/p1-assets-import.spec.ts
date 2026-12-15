// Pilot scenario 1 (plan 4.3 item 1, contracts §21, §34): a manager imports 150 assets from a CSV
// with English headers — 25 machines in 5 halls, 5 parts each, the halls created on the way — and
// prints labels for all of them as one document: the labels page holds 150 labels on five Letter
// sheets, Print / Save as PDF calls `window.print` once (stubbed), and the printed PDF has five
// pages. The criterion's "within 15 minutes" is measured and has to hold with a wide margin.

import { expect, test } from "@playwright/test";
import { diagnostics } from "../sync/browser.ts";
import { browserFor, createPerson, nodeFor, statesOf, usePilot } from "./pilot.ts";

const pilot = usePilot("P1");

/** 25 machines over 5 halls, 5 parts each: 150 rows, English headers, comma-separated. */
function importCsv(tag: string): string {
  const rows = [["name", "code", "location", "parent", "kind", "status", "serial", "manufacturer"]];
  for (let m = 1; m <= 25; m++) {
    const code = `${tag}-M${m}`;
    rows.push([
      `Filler ${m} ${tag}`,
      code,
      `${tag} Plant / Hall ${((m - 1) % 5) + 1}`,
      "",
      "machine",
      m % 10 === 0 ? "stopped" : "running",
      `SN-${m}`,
      // a quoted field with a comma: the parser must keep it whole
      '"Krones, AG"',
    ]);
    for (let p = 1; p <= 5; p++) {
      rows.push([`Part ${m}.${p} ${tag}`, `${code}-${p}`, "", code, "sub assembly", "", "", ""]);
    }
  }
  return `${rows.map((r) => r.join(",")).join("\r\n")}\r\n`;
}

test.describe("4.3 item 1 — a manager imports 150 assets and prints their labels as one document", () => {
  test("import 150 assets from a CSV, then 150 labels in one print", async ({
    browser,
    browserName,
  }) => {
    test.setTimeout(360_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const { context, page } = await browserFor(browser, p, managerId);
    try {
      // 1. The import: mapping by the English headers, 150 clean rows, locations first.
      const started = Date.now();
      await page.goto("/assets");
      await page.getByRole("link", { name: "Import CSV" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets");
      await page.getByTestId("csv-file").setInputFiles({
        name: "assets.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(importCsv(p.tag), "utf8"),
      });
      const mapping = page.getByTestId("csv-mapping");
      await expect(mapping.getByLabel("Field for parent")).toHaveValue("parent");
      await expect(mapping.getByLabel("Field for location")).toHaveValue("location");
      await expect(page.getByTestId("import-ready")).toHaveText("150 ready to import");
      await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
      await expect(page.getByTestId("import-counts")).toContainText("6 new locations");
      await page.getByRole("button", { name: "Import 150 assets" }).click();
      const summary = page.getByTestId("import-summary");
      await expect(summary).toBeVisible({ timeout: 240_000 });
      // With the demo plant in the replica a sync round takes about 0.6 s and carries a few of the
      // 281 ops: 35–70 s here, more beside the other scenarios on a busy Mac.
      await expect(summary.getByTestId("import-server"))
        .toHaveText("The server has confirmed everything.", { timeout: 180_000 })
        .catch(async (e: Error) => {
          // What the sync loop last saw (the last push answer, the storage backend, the outbox)
          // and what the server holds of the run: why the ops are still waiting (§34).
          const onServer = (await statesOf(await nodeFor(p, managerId, "p1 diagnostics"))).filter(
            (s) => s.entity === "asset" && String(s.fields.code).startsWith(`${p.tag}-M`),
          ).length;
          throw new Error(
            `${e.message}\nsync: ${await diagnostics(page)}\nserver holds ${onServer} of 150 assets`,
          );
        });
      const importMs = Date.now() - started;
      test.info().annotations.push({ type: "import", description: `${importMs} ms for 150 rows` });
      expect(importMs, "the criterion allows 15 minutes").toBeLessThan(15 * 60_000);

      // 2. The list has all 150; the labels page prints what the filter shows.
      await summary.getByRole("link", { name: "Open the asset list" }).click();
      await page.getByRole("searchbox", { name: "Search" }).fill(`${p.tag}-M`);
      await expect(page.getByText("150 assets")).toBeVisible({ timeout: 20_000 });
      await page.getByRole("link", { name: "Print labels" }).click();
      await expect(page).toHaveURL(/\/assets\/labels\?ids=/);
      await expect(page.getByTestId("label-summary")).toContainText("150 labels · 5 Letter sheets");
      const labels = page.getByTestId("label");
      await expect(labels).toHaveCount(150);
      await expect(labels.filter({ hasText: `${p.tag}-M1-1` })).toHaveCount(1);
      await expect(labels.locator("svg")).toHaveCount(150);
      const sheets = page.getByTestId("label-sheet");
      await expect(sheets).toHaveCount(5);

      // 3. One print for all of them: window.print once, a PDF of five Letter pages.
      await page.evaluate(() => {
        const w = window as Window & { __prints?: number };
        w.__prints = 0;
        w.print = () => {
          w.__prints = (w.__prints ?? 0) + 1;
        };
      });
      await page.getByRole("button", { name: "Print / Save as PDF" }).click();
      expect(await page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(
        1,
      );
      if (browserName === "chromium") {
        const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: false });
        const pages = pdf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) ?? [];
        expect(pages.length, "150 labels print as one five-page document").toBe(5);
      }
    } finally {
      await context.close();
    }
  });
});
