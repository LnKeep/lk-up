// The 150-row asset import and the label sheets (plan 4.3 item 1, 5.8; contracts §21) as the smoke
// admin against the real server: a generated CSV with a Spanish header — 30 machines over 3 halls
// × 2 lines, 4 parts each — is mapped, previewed and imported (9 new locations, 120 parent links),
// the trees show it; the labels page prints the 150 as 30 labels per Letter sheet, a PDF of five
// Letter pages, and 150 pages at 50 × 25 mm. This file is its own Playwright project that runs
// after the smoke tests: the import is a burst of ~280 ops their pushes should never wait behind.

import { statSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { dateSerial, XLSX_MIME, type XlsxCell, xlsxWorkbook } from "./xlsx.ts";

// One run writes everything under this prefix, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

/** 30 machines over 3 halls × 2 lines, each with 4 parts: 150 rows, header in Spanish. */
function importCsv(): string {
  const rows = [["nombre", "código", "ubicación", "padre", "tipo", "estado", "serie"]];
  for (let m = 1; m <= 30; m++) {
    const hall = ((m - 1) % 3) + 1;
    const line = ((m - 1) % 2) + 1;
    const code = `E2E-${RUN}-M${m}`;
    rows.push([
      `Machine ${m} ${RUN}`,
      code,
      `E2E ${RUN} Hall ${hall} / Line ${line}`,
      "",
      "máquina",
      m % 10 === 0 ? "parado" : "operativo",
      `SN-${m}`,
    ]);
    for (let p = 1; p <= 4; p++) {
      rows.push([`Part ${m}.${p} ${RUN}`, `${code}-${p}`, "", code, "subconjunto", "", ""]);
    }
  }
  return `${rows.map((r) => r.join(";")).join("\r\n")}\r\n`;
}

async function openAssets(page: Page): Promise<void> {
  await page.goto("/assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assets", { timeout: 20_000 });
}

// The labels print the imported assets: one after another.
test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("import 150 assets from a CSV: locations, parents, then the trees", async ({ page }) => {
  // 279 writes in chunks of 25, each chunk taken by the server before the next: a few seconds on
  // an idle machine, much longer when the suite runs beside other checkouts.
  test.setTimeout(300_000);
  await page.goto("/assets/import");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets", {
    timeout: 20_000,
  });
  await page.getByTestId("csv-file").setInputFiles({
    name: "assets.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(String.fromCharCode(0xfeff) + importCsv(), "utf8"),
  });
  const mapping = page.getByTestId("csv-mapping");
  await expect(mapping.getByLabel("Field for padre")).toHaveValue("parent");
  await expect(mapping.getByLabel("Field for ubicación")).toHaveValue("location");
  await expect(page.getByTestId("import-ready")).toHaveText("150 ready to import");
  await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
  await expect(page.getByTestId("import-counts")).toContainText("9 new locations");
  await page.getByRole("button", { name: "Import 150 assets" }).click();
  const summary = page.getByTestId("import-summary");
  await expect(summary).toBeVisible({ timeout: 240_000 });
  await expect(summary.getByTestId("import-server")).toHaveText(
    "The server has confirmed everything.",
    { timeout: 60_000 },
  );

  // the list: 150 of this run, the parts under their machines, the machines in their halls
  await summary.getByRole("link", { name: "Open the asset list" }).click();
  await page.getByRole("searchbox", { name: "Search" }).fill(`E2E-${RUN}`);
  await expect(page.getByText("150 assets")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search" }).fill("");
  const tree = page.getByTestId("asset-tree-locations");
  const hall = tree.locator("li.atree__group").filter({
    has: page.getByRole("link", { name: `E2E ${RUN} Hall 1`, exact: true }),
  });
  await expect(hall.getByRole("link", { name: `Machine 1 ${RUN}`, exact: true })).toBeVisible();
  await expect(hall.getByRole("link", { name: `Part 1.4 ${RUN}`, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Assets", exact: true }).click();
  const byAsset = page.getByTestId("asset-tree-assets");
  await expect(
    byAsset.getByRole("button", { name: `Collapse Machine 30 ${RUN}`, exact: true }),
  ).toBeVisible();
});

test("labels: 30 per Letter sheet for the imported assets, five Letter pages as a PDF", async ({
  page,
  browserName,
}) => {
  test.setTimeout(90_000);
  await openAssets(page);
  await page.getByRole("searchbox", { name: "Search" }).fill(`E2E-${RUN}-`);
  await expect(page.getByText("150 assets")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("link", { name: "Print labels" }).click();
  await expect(page).toHaveURL(/\/assets\/labels\?ids=/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Print labels");
  await expect(page.getByTestId("label-summary")).toContainText("150 labels · 5 Letter sheets");
  const sheets = page.getByTestId("label-sheet");
  await expect(sheets).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    await expect(sheets.nth(i).getByTestId("label")).toHaveCount(30);
  }
  const first = sheets.first().getByTestId("label").first();
  await expect(first).toContainText(`E2E-${RUN}-M1`);
  await expect(first.locator("svg")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Print / Save as PDF" })).toBeVisible();

  // printed: the shell is hidden, one Letter page per sheet
  if (browserName === "chromium") {
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: false });
    const pages = pdf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) ?? [];
    expect(pages.length).toBe(5);
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("heading", { level: 1 })).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeHidden();
    await page.emulateMedia({ media: "screen" });
  }

  // 50 × 25 mm: one label per page
  await page.getByRole("button", { name: "50 × 25 mm (thermal)" }).click();
  await expect(sheets).toHaveCount(150);
});

// Contracts §140: the same page takes an Excel workbook; the assets' sheet is chosen by its name,
// a date cell reads as `YYYY-MM-DD`, a code typed as text keeps its leading zeros.
test("import assets from an Excel workbook: the Assets sheet is chosen, dates and codes as typed", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const rows: XlsxCell[][] = [["name", "code", "location", "kind", "status", "purchase date"]];
  for (let m = 1; m <= 12; m++) {
    rows.push([
      `Mill ${m} ${RUN}`,
      `XL-${RUN}-${String(m).padStart(3, "0")}`,
      `XL ${RUN} Hall`,
      "machine",
      "operational",
      { date: dateSerial("2026-10-05") },
    ]);
  }
  await page.goto("/assets/import");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets", {
    timeout: 20_000,
  });
  await page.getByTestId("csv-file").setInputFiles({
    name: "plant.xlsx",
    mimeType: XLSX_MIME,
    buffer: xlsxWorkbook([
      { name: "Read me", rows: [["Fill the Assets sheet"], ["then import it"]] },
      { name: "Assets", rows },
    ]),
  });
  const sheet = page.getByTestId("xlsx-sheet");
  await expect(sheet).toHaveValue("1");
  await expect(sheet.locator("option")).toHaveText(["Read me", "Assets"]);
  const mapping = page.getByTestId("csv-mapping");
  await expect(mapping.getByLabel("Field for purchase date")).toHaveValue("purchase_date");
  await expect(
    mapping.getByRole("row").filter({ has: page.getByLabel("Field for purchase date") }),
  ).toContainText("2026-10-05");
  await expect(
    mapping.getByRole("row").filter({ has: page.getByLabel("Field for code") }),
  ).toContainText(`XL-${RUN}-001`);
  await expect(page.getByTestId("import-ready")).toHaveText("12 ready to import");
  await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
  await page.getByRole("button", { name: "Import 12 assets" }).click();
  const summary = page.getByTestId("import-summary");
  await expect(summary).toBeVisible({ timeout: 120_000 });
  await expect(summary.getByTestId("import-server")).toHaveText(
    "The server has confirmed everything.",
    { timeout: 60_000 },
  );

  // the Read-me sheet is a header without rows: the message, nothing imported from it
  await page.goto("/assets/import");
  await page.getByTestId("csv-file").setInputFiles({
    name: "plant.xlsx",
    mimeType: XLSX_MIME,
    buffer: xlsxWorkbook([{ name: "Read me", rows: [["Fill the Assets sheet"]] }]),
  });
  await expect(page.getByRole("alert")).toHaveText("The file has a header but no rows.");

  // the list: the twelve, a code with its zeros
  await openAssets(page);
  await page.getByRole("searchbox", { name: "Search" }).fill(`XL-${RUN}-007`);
  await expect(page.getByRole("link", { name: `Mill 7 ${RUN}`, exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search" }).fill(`XL-${RUN}`);
  await expect(page.getByText("12 assets")).toBeVisible();
});

// Contracts §142: the Excel workbook button saves the template workbook as a download.
test("the Excel workbook button downloads lk-up-templates.xlsx", async ({ page }) => {
  await page.goto("/assets/import");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import assets", {
    timeout: 20_000,
  });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("xlsx-template").click(),
  ]);
  expect(download.suggestedFilename()).toBe("lk-up-templates.xlsx");
  const path = await download.path();
  expect(path).toBeTruthy();
  expect(statSync(path ?? "").size).toBeGreaterThan(20_000);
});
