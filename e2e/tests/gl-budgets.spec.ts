// GL codes and budgets (contracts §122) against the real server, in the smoke project with people
// of its own (e2e ports 9470–9474). An administrator in the browser adds two GL codes in Settings →
// GL codes and budgets and maps a work-order category and a part category to them in Settings →
// Categories (review M4: both are administrators' — a manager sees the map read-only); a manager
// budgets the site 1 000.00 and the part code 100.00; starts a purchase order of ten
// parts at 5.00 and reads «Budget left this year» before Approve; approved, Reports → Budget shows
// 50.00 committed on the part code; six received — 30.00 spent, 20.00 committed; on a work order of
// the mapped category one hour at 40.00 and three parts used change nothing of the parts' spend, and
// a 2 000.00 cost shows the note (and Save works) and, in Reports, «Over by»; the files — costs-by-gl.csv
// with a labour, an other and a parts line, work-orders.csv ending in the code. The codes are tagged
// with the run, so the assertions read their own lines of a server other specs spend on too.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/lib/csv.ts";
import { browserFor, createPerson, nodeFor, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("GL", SMOKE_URL, SMOKE_ADMIN_FILE);

const COSTS_BY_GL_HEADER =
  "date,fiscal_year,site,currency,gl_code,gl_name,kind,amount,work_order,purchase_order,vendor,item,quantity,unit,source,id";

/** Adds a GL code for all sites in Settings → GL codes and budgets. */
async function addCode(page: Page, code: string, name: string): Promise<void> {
  await page.goto("/settings/budgets");
  await page.getByTestId("gl-code-add").click();
  const form = page.getByTestId("gl-code-form");
  await form.getByTestId("gl-code-code").fill(code);
  await form.getByTestId("gl-code-name").fill(name);
  await form.getByTestId("gl-code-save").click();
  await expect(page.locator(`[data-testid="gl-code-row"][data-code="${code}"]`)).toBeVisible({
    timeout: 30_000,
  });
  await waitForConfirmed(page);
}

/** The row of Reports → Budget by GL code with this code. */
function budgetRow(page: Page, code: string) {
  return page.getByTestId("budget-by-gl").locator("tr", { hasText: code });
}

test("an administrator codes costs, a manager budgets a site and watches spend against it from the order to the files", async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const parts = { code: `${p.tag}-6200`, name: `Spare parts ${p.tag}` };
  const repairs = { code: `${p.tag}-6100`, name: `Maintenance ${p.tag}` };
  const woCategory = `Mechanical ${p.tag}`;
  const partCategory = `Bearings ${p.tag}`;
  const part = { code: `${p.tag}-BRG`, name: `Bearing ${p.tag}` };
  const vendorName = `Valley ${p.tag}`;

  // The manager's phone: the categories, a vendor, a part of the part category, a work order of
  // the work-order category.
  const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const stamps = { created_at: t, updated_at: t };
  const woCat = await phone.write({
    entity: "category",
    kind: "create",
    payload: { ...stamps, name: woCategory, applies_to: "work_order" },
  });
  const partCat = await phone.write({
    entity: "category",
    kind: "create",
    payload: { ...stamps, name: partCategory, applies_to: "part" },
  });
  const vendor = await phone.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, name: vendorName },
  });
  const bearing = await phone.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamps,
      site_id: p.site_id,
      ...part,
      unit: "pc",
      unit_cost: 5,
      category_id: partCat.entity_id,
    },
  });
  const wo = await phone.write({
    entity: "work_order",
    kind: "create",
    payload: {
      ...stamps,
      site_id: p.site_id,
      title: `Free the cups ${p.tag}`,
      status: "open",
      category_id: woCat.entity_id,
    },
  });
  const made = await phone.syncOnce();
  expect(made.push?.rejected ?? [], "the setup was refused").toEqual([]);

  // ----- the codes and the mapping: the administrator's -----
  const boss = await browserFor(browser, p, adminId);
  try {
    await addCode(boss.page, repairs.code, repairs.name);
    await addCode(boss.page, parts.code, parts.name);
    await boss.page.goto("/settings/categories");
    for (const [category, code] of [
      [woCategory, repairs.code],
      [partCategory, parts.code],
    ] as const) {
      const select = boss.page.getByLabel(`GL code of ${category}`);
      await expect(select).toBeVisible({ timeout: 30_000 });
      await select.selectOption({
        label: `${code} · ${code === repairs.code ? repairs.name : parts.name}`,
      });
      await waitForConfirmed(boss.page);
    }
  } finally {
    await boss.context.close();
  }

  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  try {
    // ----- the manager sees the map read-only, and budgets the site -----
    await page.goto("/settings/categories");
    await expect(page.getByTestId("category-gl-text").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel(`GL code of ${woCategory}`)).toHaveCount(0);
    await expect(
      page.locator("tr", { hasText: woCategory }).getByTestId("category-gl-text"),
    ).toHaveText(`${repairs.code} · ${repairs.name}`, { timeout: 30_000 });

    await page.goto("/settings/budgets");
    const budgets = page.getByTestId("budgets");
    await expect(budgets).toBeVisible({ timeout: 30_000 });
    await budgets.getByTestId("budget-total").fill("1000");
    // the field of the part code is the one labelled with it
    const partField = page.getByLabel(`${parts.code} · ${parts.name}`);
    await expect(partField).toBeVisible({ timeout: 30_000 });
    await partField.fill("100");
    await budgets.getByTestId("budget-save").click();
    await expect(budgets.getByTestId("budget-saved")).toBeVisible({ timeout: 30_000 });
    await waitForConfirmed(page);

    // ----- a purchase order of ten bearings at 5.00 -----
    await page.goto("/purchase-orders");
    await waitForRecord(page, "vendor", vendor.entity_id);
    await waitForRecord(page, "part", bearing.entity_id);
    await page.getByTestId("po-new").click();
    await page.getByTestId("po-new-vendor").selectOption(vendor.entity_id);
    await page.getByTestId("po-new-save").click();
    await expect(page.getByTestId("po-page")).toBeVisible({ timeout: 30_000 });
    const poPath = new URL(page.url()).pathname;
    await page.getByTestId("po-add-line").click();
    const form = page.getByTestId("po-line-form");
    await form.getByTestId("po-line-part-select").selectOption(bearing.entity_id);
    // the line's select starts with the part's code
    await expect(form.getByTestId("po-line-gl")).toContainText(`From the part — ${parts.code}`);
    await form.getByTestId("po-line-qty-input").fill("10");
    await form.getByTestId("po-line-price").fill("5");
    await form.getByTestId("po-line-save").click();
    await expect(page.getByTestId("po-line")).toHaveCount(1);
    await expect(page.getByTestId("po-line-gl-code")).toContainText(parts.code);
    // the note above Approve: what is left of this year's budget; the code's own 100.00
    const note = page.getByTestId("po-budget");
    await expect(note).toContainText("Budget left this year", { timeout: 30_000 });
    await expect(note).toContainText("of $1,000.00");
    await expect(note.getByTestId("po-budget-code")).toContainText(
      `${parts.code} ${parts.name}: $100.00 left`,
    );
    await expect(note).toHaveAttribute("data-over", "no");

    // approved: the committed 50.00 is on the part code
    await page.getByTestId("po-approve").click();
    await expect(page.getByTestId("po-status")).toHaveText("Approved");
    await waitForConfirmed(page);
    await page.goto("/reports");
    await expect(budgetRow(page, parts.code)).toContainText("$50.00", { timeout: 30_000 });
    await expect(budgetRow(page, parts.code)).toContainText("$100.00");

    // six received: 30.00 spent, 20.00 committed
    await page.goto(poPath);
    await expect(page.getByTestId("po-page")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("po-receive").click();
    const sheet = page.getByTestId("po-receive-sheet");
    await sheet.getByTestId("po-receive-qty").first().fill("6");
    await sheet.getByTestId("po-receive-save").click();
    await expect(page.getByTestId("po-status")).toHaveText("Partly received");
    await waitForConfirmed(page);
    await page.goto("/reports");
    const row = budgetRow(page, parts.code);
    await expect(row).toContainText("$30.00", { timeout: 30_000 });
    await expect(row).toContainText("$20.00");

    // ----- the work order: one hour at 40.00, three bearings used, a 2 000.00 cost -----
    await phone.write({
      entity: "labor_entry",
      kind: "append",
      payload: {
        site_id: p.site_id,
        work_order_id: wo.entity_id,
        person_id: managerId,
        minutes: 60,
        rate_at: 40,
        worked_on: now(),
      },
    });
    const labour = (await phone.syncOnce()).push?.rejected ?? [];
    expect(labour, "the labour was refused").toEqual([]);
    await page.goto(`/work-orders/${wo.entity_id}`);
    const cost = page.getByTestId("wo-cost");
    await expect(cost.getByTestId("wo-gl")).toContainText(`${repairs.code} · ${repairs.name}`, {
      timeout: 30_000,
    });
    await cost.getByRole("button", { name: "Add cost…" }).click();
    const costForm = cost.getByTestId("cost-form");
    await costForm.getByLabel("What for").fill("Crane hire");
    await costForm.getByLabel("Amount").fill("2000");
    // the cost is above what is left of the site's budget: said, never blocked
    const costNote = costForm.getByTestId("cost-budget-note");
    await expect(costNote).toBeVisible({ timeout: 30_000 });
    await expect(costNote).toHaveAttribute("data-over", "yes");
    await expect(costNote).toContainText("This cost is above what is left of the budget.");
    await costForm.getByRole("button", { name: "Save cost" }).click();
    await expect(cost.getByTestId("wo-cost-entry")).toHaveCount(1, { timeout: 30_000 });
    await waitForConfirmed(page);

    // ----- Reports → Budget: the work-order code carries the labour and the cost; over by -----
    await page.goto("/reports");
    const repairsRow = budgetRow(page, repairs.code);
    await expect(repairsRow).toContainText("$2,040.00", { timeout: 30_000 });
    await expect(page.getByTestId("budget-by-gl").getByTestId("budget-over").first()).toBeVisible();
    await expect(page.getByTestId("budget-notes").first()).toHaveText(
      "Parts count when they are received, with or without a purchase order, not when they are used. The opening stock of an import is not counted. This differs on purpose from Spend by month, which counts only receipts against purchase orders.",
    );

    // ----- the files -----
    const token = (await sessionToken(page)) ?? "";
    const auth = { headers: { Authorization: `Bearer ${token}` } };
    const costsRes = await page.request.get("/api/export/costs-by-gl.csv", auth);
    expect(costsRes.status()).toBe(200);
    const costsCsv = parseCsv((await costsRes.text()).replace(/^﻿/, "")).rows;
    expect(costsCsv[0]?.join(",")).toBe(COSTS_BY_GL_HEADER);
    const mine = costsCsv.slice(1).filter((r) => (r[4] ?? "").startsWith(p.tag));
    expect(mine.map((r) => [r[4], r[6], r[7]]).sort()).toEqual(
      [
        [repairs.code, "labour", "40.00"],
        [repairs.code, "other", "2000.00"],
        [parts.code, "parts", "30.00"],
      ].sort(),
    );
    const woRes = await page.request.get("/api/export/work-orders.csv", auth);
    const woCsv = parseCsv((await woRes.text()).replace(/^﻿/, "")).rows;
    // contracts §169.5: `quick_fix` closes the row, after `gl_code`
    expect(woCsv[0]?.slice(-2)).toEqual(["gl_code", "quick_fix"]);
    const woRow = woCsv.find((r) => r[woCsv[0]?.indexOf("id") ?? 0] === wo.entity_id);
    expect(woRow?.at(-2), "the work order's code sits before the quick-fix cell").toBe(
      repairs.code,
    );
    // the same file through Settings → Export
    await page.goto("/settings/export");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Costs by GL code as CSV" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^lkup-costs-by-gl-\d{4}-\d\d-\d\d\.csv$/);
    expect(readFileSync(await file.path(), "utf8")).toContain(COSTS_BY_GL_HEADER);
  } finally {
    await desk.context.close();
  }
});
