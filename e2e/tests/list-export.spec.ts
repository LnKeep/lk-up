// A list as a PDF and an Excel sheet (contracts §70) against the real server: a manager narrows
// the work order list (a search and the High priority), **PDF** downloads `lkup-work-orders-<date>.pdf`
// (a `%PDF-` file) and **Excel** `lkup-work-orders-<date>.xlsx`, a zip whose sheet holds the
// filtered work orders' numbers and not the one the filter left out; Settings → Export gives the
// work orders dataset as xlsx too. The table routes take a session of any role and refuse a list
// over 5 000 rows (`400 too_large`).

import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

async function personWithInvite(page: Page, name: string, role: string): Promise<string> {
  const admin = smokeAdmin();
  const headers = { Authorization: `Bearer ${admin.token}` };
  const created = await page.request.post("/api/admin/people", { headers, data: { name, role } });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return ((await invite.json()) as { code: string }).code;
}

async function workOrder(page: Page, title: string, priority: string): Promise<string> {
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${smokeAdmin().token}` },
    data: { title, priority },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  return ((await created.json()) as { number: string }).number;
}

/** The files of a zip whose local headers carry the sizes (fflate's `zipSync` writes them so). */
function unzip(bytes: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at + 30 <= bytes.length && bytes.readUInt32LE(at) === 0x04034b50) {
    const method = bytes.readUInt16LE(at + 8);
    const size = bytes.readUInt32LE(at + 18);
    const nameLength = bytes.readUInt16LE(at + 26);
    const extraLength = bytes.readUInt16LE(at + 28);
    const name = bytes.subarray(at + 30, at + 30 + nameLength).toString("utf8");
    const start = at + 30 + nameLength + extraLength;
    const data = bytes.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(data) : data).toString("utf8"));
    at = start + size;
  }
  return out;
}

test.beforeEach(() => {
  serverOnly();
});

test("a manager gets the filtered work order list as a PDF and an Excel sheet", async ({
  page,
}) => {
  test.slow();
  const tag = `E2E ${RUN} LX`;
  const pump = await workOrder(page, `${tag} pump seal`, "high");
  const belt = await workOrder(page, `${tag} belt`, "high");
  const paint = await workOrder(page, `${tag} paint`, "low");

  await signInWith(page, await personWithInvite(page, `Mia Lists ${RUN}`, "manager"));
  await page.goto("/work-orders");
  await page.getByRole("button", { name: "All", exact: true }).click();
  const bar = page.getByTestId("filter-bar");
  await bar.getByLabel("Search").fill(tag);
  await expect(page.getByTestId("wo-count")).toHaveText("3 work orders", { timeout: 15_000 });
  await page.getByTestId("filter-button").click();
  await page
    .getByRole("dialog", { name: "Filters" })
    .getByRole("checkbox", { name: "High" })
    .check();
  await expect(page.getByTestId("wo-count")).toHaveText("2 work orders");
  await page.getByRole("dialog", { name: "Filters" }).getByRole("button", { name: "Done" }).click();
  await expect(page).toHaveURL(/priority=high/);

  // PDF → lkup-work-orders-<date>.pdf
  const pdf = page.waitForEvent("download");
  await bar.getByTestId("list-pdf").click();
  const pdfFile = await pdf;
  expect(pdfFile.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.pdf$/);
  expect(
    readFileSync(await pdfFile.path())
      .subarray(0, 5)
      .toString("latin1"),
  ).toBe("%PDF-");

  // Excel → a zip whose sheet holds the two High work orders only
  const xlsx = page.waitForEvent("download");
  await bar.getByTestId("list-xlsx").click();
  const xlsxFile = await xlsx;
  expect(xlsxFile.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.xlsx$/);
  const files = unzip(readFileSync(await xlsxFile.path()));
  expect([...files.keys()].sort()).toEqual(
    [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/workbook.xml",
      "xl/worksheets/sheet1.xml",
    ].sort(),
  );
  const sheet = files.get("xl/worksheets/sheet1.xml") ?? "";
  expect(sheet).toContain(`>${pump}<`);
  expect(sheet).toContain(`>${belt}<`);
  expect(sheet).not.toContain(`>${paint}<`);
  expect(sheet).toContain(`${tag} pump seal`);
  await expect(bar.getByRole("status")).toHaveCount(0);

  // Settings → Export → Work orders as Excel
  await page.goto("/settings/export");
  const exported = page.waitForEvent("download");
  await page.getByRole("button", { name: "Work orders as Excel" }).click();
  const exportFile = await exported;
  expect(exportFile.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.xlsx$/);
  const dataset = unzip(readFileSync(await exportFile.path()));
  expect(dataset.get("xl/worksheets/sheet1.xml") ?? "").toContain(`>${paint}<`);
});

test("the table routes take any session and refuse more than 5 000 rows", async ({ page }) => {
  await signInWith(page, await personWithInvite(page, `Olga Lists ${RUN}`, "operator"));
  const token = (await page.evaluate(() => localStorage.getItem("lkup.session_token"))) ?? "";
  const headers = { Authorization: `Bearer ${token}` };
  const base = {
    list: "work_orders",
    title: "Work orders",
    filters: "",
    columns: [{ label: "A" }],
  };
  const ok = await page.request.post("/api/print/table.pdf?lang=es", {
    headers,
    data: { ...base, rows: [["WO-1"]] },
  });
  expect(ok.status()).toBe(200);
  expect((await ok.body()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
  const big = await page.request.post("/api/print/table.xlsx", {
    headers,
    data: { ...base, rows: Array.from({ length: 5001 }, (_, i) => [`WO-${i}`]) },
  });
  expect(big.status()).toBe(400);
  expect(await big.json()).toMatchObject({ error: "too_large" });
  const anonymous = await page.request.post("/api/print/table.pdf", {
    data: { ...base, rows: [] },
  });
  expect(anonymous.status()).toBe(401);
});
