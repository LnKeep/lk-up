// Parts, the storeroom and the labels (plan 4.2, 4.3 item 1 for parts, 4.4; contracts §35) as the
// smoke admin against the real server: a machine is added, 50 parts are imported from a CSV with a
// Spanish header (compatible with the machine, an opening stock into the storeroom the server
// created), the list shows their stock, the labels page prints them with the bin, the part page
// receives and adjusts, and the asset page lists the compatible parts.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

// One run writes everything under this prefix, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();
const COUNT = 50;

/** 50 parts, header in Spanish; every part fits the run's machine, most have an opening stock. */
function importCsv(machineCode: string): string {
  const rows = [
    [
      "código",
      "nombre",
      "fabricante",
      "número de pieza",
      "unidad",
      "costo",
      "mínimo",
      "ubicación",
      "categoría",
      "compatibles",
      "existencias",
    ],
  ];
  for (let i = 1; i <= COUNT; i++) {
    const bin = `${"ABC"[i % 3]}-${String((i % 12) + 1).padStart(2, "0")}`;
    rows.push([
      `E2E-${RUN}-P${i}`,
      `Part ${i} ${RUN}`,
      i % 2 ? "SKF" : "Festo",
      `MPN-${RUN}-${i}`,
      "pc",
      `${(i % 20) + 1},50`,
      String(i % 4),
      bin,
      i % 2 ? `Bearings ${RUN}` : `Pneumatics ${RUN}`,
      machineCode,
      i % 5 === 0 ? "" : String((i % 6) + 1),
    ]);
  }
  return `${rows.map((r) => r.join(";")).join("\r\n")}\r\n`;
}

async function addMachine(page: Page): Promise<{ code: string; url: string }> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(`Filler ${RUN}`);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  await expect(page.getByTestId("asset-code")).toHaveText(/^A-\d{4,}$/, { timeout: 30_000 });
  return { code: (await page.getByTestId("asset-code").textContent()) ?? "", url: page.url() };
}

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("import 50 parts with an opening stock, print their labels, receive and adjust, see them on the machine", async ({
  page,
}) => {
  // ~200 writes in chunks of 25, each chunk taken by the server before the next.
  test.setTimeout(240_000);
  const machine = await addMachine(page);

  await page.goto("/parts/import");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import parts", {
    timeout: 20_000,
  });
  await page.getByTestId("csv-file").setInputFiles({
    name: "parts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(String.fromCharCode(0xfeff) + importCsv(machine.code), "utf8"),
  });
  const mapping = page.getByTestId("csv-mapping");
  await expect(mapping.getByLabel("Field for existencias")).toHaveValue("stock");
  await expect(mapping.getByLabel("Field for compatibles")).toHaveValue("compatible");
  await expect(page.getByTestId("import-ready")).toHaveText(`${COUNT} ready to import`);
  await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
  await expect(page.getByTestId("import-new-categories")).toHaveText("2 new categories");
  await expect(page.getByTestId("import-receipts")).toHaveText("40 opening stocks");
  await page.getByRole("button", { name: `Import ${COUNT} parts` }).click();
  const summary = page.getByTestId("import-summary");
  await expect(summary).toBeVisible({ timeout: 180_000 });
  await expect(summary.getByTestId("import-server")).toHaveText(
    "The server has confirmed everything.",
    { timeout: 60_000 },
  );

  // the list: the run's parts with their stock and lamps; part 5 has no stock and a minimum of 1
  await summary.getByRole("link", { name: "Open the parts list" }).click();
  await page.getByRole("searchbox", { name: "Search" }).fill(`E2E-${RUN}-`);
  await expect(page.getByTestId("parts-count")).toHaveText(`${COUNT} parts`);
  const part5 = page
    .locator("tr")
    .filter({ has: page.getByRole("link", { name: `Part 5 ${RUN}` }) });
  await expect(part5.getByTestId("part-stock")).toHaveAttribute("data-level", "stop");
  await expect(part5.getByTestId("part-stock")).toContainText("0 pc");
  const part1 = page
    .locator("tr")
    .filter({ has: page.getByRole("link", { name: `Part 1 ${RUN}` }) });
  await expect(part1.getByTestId("part-stock")).toContainText("2 pc");
  await expect(part1).toContainText("B-02");

  // labels for the filtered list: 50 labels on two Letter sheets, the bin on each
  await page.getByRole("link", { name: "Print labels" }).click();
  await expect(page).toHaveURL(/\/parts\/labels\?ids=/);
  await expect(page.getByTestId("label-summary")).toContainText(
    `${COUNT} labels · 2 Letter sheets`,
  );
  const sheets = page.getByTestId("label-sheet");
  await expect(sheets).toHaveCount(2);
  await expect(sheets.first().getByTestId("label")).toHaveCount(30);
  const label = sheets.first().getByTestId("label").first();
  await expect(label).toContainText(`E2E-${RUN}-P`);
  await expect(label.getByTestId("label-bin")).toBeVisible();
  await expect(label.locator("svg")).toHaveCount(1);
  await page.getByRole("button", { name: "50 × 25 mm (thermal)" }).click();
  await expect(sheets).toHaveCount(COUNT);

  // the part page: receive 3, adjust to a count of 4
  await page.goto("/parts");
  await page.getByRole("searchbox", { name: "Search" }).fill(`E2E-${RUN}-P1`);
  await page.getByRole("link", { name: `Part 1 ${RUN}`, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Part 1 ${RUN}`);
  await expect(page.getByTestId("part-bin")).toHaveText("B-02");
  await expect(page.getByTestId("part-stock")).toContainText("2 pc");
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("3");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText("5 pc");
  await page.getByTestId("part-adjust").click();
  const adjust = page.getByTestId("adjust-sheet");
  await adjust.getByLabel(/^Counted on the shelf/).fill("4");
  await adjust.getByLabel(/^Note/).fill("Counted after the shift");
  await adjust.getByRole("button", { name: "Adjust" }).click();
  await expect(page.getByTestId("part-stock")).toContainText("4 pc");
  const moves = page.getByTestId("part-movements").getByTestId("movement");
  await expect(moves).toHaveCount(3);
  await expect(moves.first()).toContainText("Adjusted");
  await expect(moves.first()).toContainText("-1 pc");
  // the machine is listed as compatible and the label QR names this part on this server
  await expect(page.getByTestId("part-fits").getByRole("link", { name: /Filler/ })).toBeVisible();
  const id = page.url().split("/").pop() ?? "";
  await expect(page.getByRole("img", { name: `QR code of Part 1 ${RUN}` })).toHaveAttribute(
    "data-qr",
    new RegExp(`^https://qr\\.linekeeper\\.net/p/${id}\\?s=[0-9A-Z]{26}$`),
  );

  // the asset page lists the compatible parts with their stock
  await page.goto(machine.url);
  const section = page.getByTestId("asset-parts");
  await expect(section.getByTestId("asset-parts-list").getByRole("link")).toHaveCount(COUNT, {
    timeout: 30_000,
  });
  const row = section
    .locator("li")
    .filter({ has: page.getByRole("link", { name: `Part 1 ${RUN}` }) });
  await expect(row.getByTestId("part-stock")).toContainText("4 pc");
});
