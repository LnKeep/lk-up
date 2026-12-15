// Pilot scenario 9 (plan 4.3 item 1 for parts; contracts §35, §43): a manager imports 300 parts
// from a CSV with English headers — a quoted comma in the manufacturer column, compatible machines
// by the asset codes of a small asset import of the same run, an opening stock on 100 of them —
// and prints labels for all of them as one document: the labels page holds 300 labels on ten
// Letter sheets, Print / Save as PDF calls `window.print` once (stubbed), and the printed PDF has
// ten pages. The criterion's "within 15 minutes" is measured and has to hold with a wide margin.

import { expect, type Page, test } from "@playwright/test";
import { diagnostics } from "../sync/browser.ts";
import { browserFor, createPerson, nodeFor, statesOf, usePilot } from "./pilot.ts";

const pilot = usePilot("P9");

const MACHINES = 5;
const PARTS = 300;
/** Parts 1…100 come with an opening stock; every third part fits one of the run's machines. */
const WITH_STOCK = 100;

/** Five machines of the run in one hall: the asset codes the parts file refers to. */
function assetsCsv(tag: string): string {
  const rows = [["name", "code", "location", "kind"]];
  for (let m = 1; m <= MACHINES; m++) {
    rows.push([`Filler ${m} ${tag}`, `${tag}-M${m}`, `${tag} Plant / Hall 1`, "machine"]);
  }
  return `${rows.map((r) => r.join(",")).join("\r\n")}\r\n`;
}

/** 300 parts, English headers, comma-separated, a quoted comma in the manufacturer. */
function partsCsv(tag: string): string {
  const rows = [
    [
      "code",
      "name",
      "manufacturer",
      "part no",
      "unit",
      "unit cost",
      "minimum",
      "bin",
      "compatible",
      "stock",
    ],
  ];
  for (let i = 1; i <= PARTS; i++) {
    const bin = `${"ABC"[i % 3]}-${String((i % 12) + 1).padStart(2, "0")}`;
    rows.push([
      `${tag}-P${i}`,
      `Part ${i} ${tag}`,
      // a quoted field with a comma: the parser must keep it whole
      i % 2 ? '"Krones, AG"' : "SKF",
      `MPN-${tag}-${i}`,
      "pc",
      `${(i % 20) + 1}.50`,
      String(i % 4),
      bin,
      i % 3 === 0 ? `${tag}-M${((i / 3) % MACHINES) + 1}` : "",
      i <= WITH_STOCK ? String((i % 6) + 1) : "",
    ]);
  }
  return `${rows.map((r) => r.join(",")).join("\r\n")}\r\n`;
}

/** Waits for the import summary and the server's confirmation; on a timeout adds the sync state. */
async function expectConfirmed(
  page: Page,
  what: string,
  timeouts: { summary: number; server: number },
  onServer: () => Promise<string>,
): Promise<void> {
  const summary = page.getByTestId("import-summary");
  await expect(summary).toBeVisible({ timeout: timeouts.summary });
  await expect(summary.getByTestId("import-server"))
    .toHaveText("The server has confirmed everything.", { timeout: timeouts.server })
    .catch(async (e: Error) => {
      // What the sync loop last saw (the last push answer, the storage backend, the outbox) and
      // what the server holds of the run: why the ops are still waiting (§34).
      throw new Error(
        `${what}: ${e.message}\nsync: ${await diagnostics(page)}\n${await onServer()}`,
      );
    });
}

/** Marks the end of a phase: an annotation on the test and one line on stdout. */
function phaseTimer(): (name: string) => void {
  let last = Date.now();
  return (name) => {
    const ms = Date.now() - last;
    last = Date.now();
    test.info().annotations.push({ type: "phase", description: `${name}: ${ms} ms` });
    console.log(`[p9] ${name}: ${ms} ms`);
  };
}

test.describe("4.3 item 1 (parts) — a manager imports 300 parts and prints their labels as one document", () => {
  test("import 300 parts from a CSV (compatible machines, opening stock), then 300 labels in one print", async ({
    browser,
    browserName,
  }) => {
    // 500 ops through the browser's sync loop beside the demo plant: minutes, not seconds.
    test.setTimeout(720_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const { context, page } = await browserFor(browser, p, managerId);
    const phase = phaseTimer();
    const held = async (entity: string, prefix: string) =>
      (await statesOf(await nodeFor(p, managerId, "p9 diagnostics"))).filter(
        (s) => s.entity === entity && String(s.fields.code).startsWith(prefix),
      ).length;
    try {
      // 0. The machines the parts fit: a small asset import of the same run (contracts §21).
      await page.goto("/assets/import");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets", {
        timeout: 20_000,
      });
      await page.getByTestId("csv-file").setInputFiles({
        name: "machines.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(assetsCsv(p.tag), "utf8"),
      });
      await expect(page.getByTestId("import-ready")).toHaveText(`${MACHINES} ready to import`);
      await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
      await page.getByRole("button", { name: `Import ${MACHINES} assets` }).click();
      await expectConfirmed(
        page,
        "the asset import",
        { summary: 120_000, server: 120_000 },
        async () => `server holds ${await held("asset", `${p.tag}-M`)} of ${MACHINES} machines`,
      );
      phase("asset import");

      // 1. The parts: mapping by the English headers, 300 clean rows, 100 opening stocks.
      const started = Date.now();
      await page.goto("/parts");
      await page.getByRole("link", { name: "Import CSV" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import parts");
      await page.getByTestId("csv-file").setInputFiles({
        name: "parts.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(partsCsv(p.tag), "utf8"),
      });
      const mapping = page.getByTestId("csv-mapping");
      await expect(mapping.getByLabel("Field for part no")).toHaveValue("part_no");
      await expect(mapping.getByLabel("Field for compatible")).toHaveValue("compatible");
      await expect(mapping.getByLabel("Field for stock")).toHaveValue("stock");
      await expect(page.getByTestId("import-ready")).toHaveText(`${PARTS} ready to import`);
      await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
      await expect(page.getByTestId("import-receipts")).toHaveText(`${WITH_STOCK} opening stocks`);
      await expect(page.getByTestId("import-counts")).toContainText(
        `${PARTS / 3} compatible machines`,
      );
      await page.getByRole("button", { name: `Import ${PARTS} parts` }).click();
      // 300 parts + 100 compatibility rows + 100 receipts = 500 ops in chunks of 25, each chunk
      // taken by the server before the next; then the loop's confirmation of the last of them.
      await expectConfirmed(
        page,
        "the parts import",
        { summary: 480_000, server: 180_000 },
        async () => `server holds ${await held("part", `${p.tag}-P`)} of ${PARTS} parts`,
      );
      const importMs = Date.now() - started;
      phase(`parts import (${PARTS} rows)`);
      expect(importMs, "the criterion allows 15 minutes").toBeLessThan(15 * 60_000);

      // 2. The list has all 300 under the run's prefix; the labels page prints what the filter shows.
      await page
        .getByTestId("import-summary")
        .getByRole("link", { name: "Open the parts list" })
        .click();
      await page.getByRole("searchbox", { name: "Search" }).fill(`${p.tag}-P`);
      await expect(page.getByTestId("parts-count")).toHaveText(`${PARTS} parts`, {
        timeout: 20_000,
      });
      // one of the opening stocks and one compatible machine made it into the replica's view
      const part3 = page
        .locator("tr")
        .filter({ has: page.getByRole("link", { name: `Part 3 ${p.tag}`, exact: true }) });
      await expect(part3.getByTestId("part-stock")).toContainText("4 pc");
      await page.getByRole("link", { name: "Print labels" }).click();
      await expect(page).toHaveURL(/\/parts\/labels\?ids=/);
      await expect(page.getByTestId("label-summary")).toContainText(
        `${PARTS} labels · 10 Letter sheets`,
      );
      const labels = page.getByTestId("label");
      await expect(labels).toHaveCount(PARTS);
      await expect(labels.filter({ hasText: `${p.tag}-P300` })).toHaveCount(1);
      await expect(labels.locator("svg")).toHaveCount(PARTS);
      await expect(labels.getByTestId("label-bin")).toHaveCount(PARTS);
      const sheets = page.getByTestId("label-sheet");
      await expect(sheets).toHaveCount(10);
      phase("list and labels page");

      // 3. One print for all of them: window.print once, a PDF of ten Letter pages.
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
        expect(pages.length, "300 labels print as one ten-page document").toBe(10);
      }
      phase("print and PDF");

      // 4. On the server: 300 parts of the run, 100 of them with their opening stock (an adjustment,
      //    contracts §122.5: stock the plant already had is not a purchase).
      const states = await statesOf(await nodeFor(p, managerId, `Manager ${p.tag} check`));
      const parts = states.filter(
        (s) => s.entity === "part" && String(s.fields.code).startsWith(`${p.tag}-P`),
      );
      expect(parts).toHaveLength(PARTS);
      const partIds = new Set(parts.map((s) => s.entity_id));
      const opening = states.filter(
        (s) =>
          s.entity === "inventory_movement" &&
          s.fields.reason === "adjustment" &&
          s.fields.note === "Opening stock" &&
          partIds.has(String(s.fields.part_id)),
      );
      expect(opening).toHaveLength(WITH_STOCK);
      expect(
        states.filter(
          (s) =>
            s.entity === "inventory_movement" &&
            s.fields.reason === "receipt" &&
            partIds.has(String(s.fields.part_id)),
        ),
        "an opening stock is no receipt (it would count as spend)",
      ).toHaveLength(0);
      const compat = states.filter(
        (s) => s.entity === "part_compatibility" && partIds.has(String(s.fields.part_id)),
      );
      expect(compat).toHaveLength(PARTS / 3);
      phase("server check");
    } finally {
      await context.close();
    }
  });
});
