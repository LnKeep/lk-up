// Purchase orders (contracts §103) against the real server, in the smoke project with people of its
// own: an administrator sets the site's purchase order approval at 50; a manager starts a draft for
// a vendor, adds two lines (the prices from the parts' own costs), submits — over 50 it waits for
// approval —, approves, marks it sent, receives four of ten belts (the order is partly received),
// then the rest with one belt more than ordered (refused until «Receive more than ordered» is
// ticked) and every bearing — the order is received and the belts' stock is the receipts; the PDF
// downloads as `PO-<n>.pdf` and the CSV carries the lines; Reports → Spend by vendor shows the
// value received. With «Draft purchase orders below minimum» on, a part at its minimum with the
// vendor's preferred offer gets a draft «Drafted by the server». The settings are lifted at the end.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("PO", SMOKE_URL, SMOKE_ADMIN_FILE);

/** Settings → Organization → Purchasing for one site: the threshold and the auto-PO switch. */
async function setPurchasing(
  page: Page,
  siteId: string,
  over: string,
  auto: boolean,
): Promise<void> {
  await page.goto("/settings/organization");
  const site = page.getByTestId("purchasing-site").and(page.locator(`[data-site="${siteId}"]`));
  await expect(site).toBeVisible({ timeout: 30_000 });
  await site.getByTestId("purchasing-over").fill(over);
  const box = site.getByTestId("purchasing-auto");
  if ((await box.isChecked()) !== auto) await box.click();
  await page.getByTestId("purchasing-save").click();
  await expect(page.getByTestId("purchasing-save")).toBeDisabled();
  await waitForConfirmed(page);
}

test("a purchase order from draft to received with approval over the site's amount; PDF, CSV, spend; the server drafts below minimum", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = rig();
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const vendorName = `Valley ${p.tag}`;
  const belt = { code: `${p.tag}-BLT`, name: `V-belt ${p.tag}` };
  const bearing = { code: `${p.tag}-BRG`, name: `Bearing ${p.tag}` };
  const seal = { code: `${p.tag}-SEAL`, name: `Seal ${p.tag}` };

  // The manager's phone: a vendor of the site and two parts it supplies (no stock).
  const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const stamps = { created_at: t, updated_at: t };
  const vendor = await phone.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, name: vendorName },
  });
  const beltPart = await phone.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamps,
      site_id: p.site_id,
      ...belt,
      unit: "pc",
      unit_cost: 2.5,
      vendor_id: vendor.entity_id,
    },
  });
  await phone.write({
    entity: "part",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, ...bearing, unit: "pc", unit_cost: 4 },
  });
  const pushed = await phone.syncOnce();
  expect(pushed.push?.rejected ?? [], "the setup was refused").toEqual([]);

  const admin = await browserFor(browser, p, adminId);
  const desk = await browserFor(browser, p, managerId);
  try {
    await setPurchasing(admin.page, p.site_id, "50", false);

    // A draft for the vendor, its two lines.
    await desk.page.goto("/purchase-orders");
    await waitForRecord(desk.page, "vendor", vendor.entity_id);
    await desk.page.getByTestId("po-new").click();
    await desk.page.getByTestId("po-new-vendor").selectOption(vendor.entity_id);
    await desk.page.getByTestId("po-new-save").click();
    await expect(desk.page.getByTestId("po-page")).toBeVisible({ timeout: 30_000 });
    const poId = new URL(desk.page.url()).pathname.split("/").pop() ?? "";
    const addLine = async (code: string, qty: string, price: string) => {
      await desk.page.getByTestId("po-add-line").click();
      const form = desk.page.getByTestId("po-line-form");
      const option = form.getByTestId("po-line-part-select").locator("option", { hasText: code });
      await form
        .getByTestId("po-line-part-select")
        .selectOption((await option.getAttribute("value")) ?? "");
      await form.getByTestId("po-line-qty-input").fill(qty);
      if (price !== "") await form.getByTestId("po-line-price").fill(price);
      else await expect(form.getByTestId("po-line-price")).toHaveValue("2.5");
      await form.getByTestId("po-line-save").click();
      await expect(form).toHaveCount(0);
    };
    // the belt names the vendor: its own cost is the line's price
    await addLine(belt.code, "10", "");
    await addLine(bearing.code, "10", "4");
    await expect(desk.page.getByTestId("po-line")).toHaveCount(2);
    await expect(desk.page.getByTestId("po-total")).toContainText("65");

    // 65 over 50: Submit asks; the manager approves; sent.
    await expect(desk.page.getByTestId("po-needs-approval")).toHaveAttribute("data-needs", "yes", {
      timeout: 30_000,
    });
    await desk.page.getByTestId("po-submit").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Waiting for approval");
    await desk.page.getByTestId("po-approve").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Approved");
    await desk.page.getByTestId("po-mark-sent").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Sent");

    // Four of ten belts: partly received.
    await desk.page.getByTestId("po-receive").click();
    let sheet = desk.page.getByTestId("po-receive-sheet");
    await sheet.getByTestId("po-receive-qty").nth(0).fill("4");
    await sheet.getByTestId("po-receive-qty").nth(1).fill("0");
    await sheet.getByTestId("po-receive-save").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Partly received");

    // The rest, one belt over: refused until the tick; then received.
    await desk.page.getByTestId("po-receive").click();
    sheet = desk.page.getByTestId("po-receive-sheet");
    await expect(sheet.getByTestId("po-receive-qty").nth(0)).toHaveValue("6");
    await sheet.getByTestId("po-receive-qty").nth(0).fill("7");
    await expect(sheet.getByTestId("po-receive-over-line")).toHaveText("1 pc more than ordered");
    await sheet.getByTestId("po-receive-save").click();
    await expect(sheet.getByTestId("po-receive-problem")).toContainText("More than ordered");
    await sheet.getByTestId("po-receive-over").check();
    await sheet.getByTestId("po-receive-save").click();
    await expect(desk.page.getByTestId("po-status")).toHaveText("Received");
    await expect(desk.page.getByTestId("po-line-received").nth(0)).toHaveAttribute(
      "data-received",
      "11",
    );
    await waitForConfirmed(desk.page);

    // The PDF and the CSV for outside purchasing.
    const download = desk.page.waitForEvent("download");
    await desk.page.getByTestId("po-pdf").click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^PO-\d+\.pdf$/);
    expect(
      readFileSync(await file.path())
        .subarray(0, 5)
        .toString("latin1"),
    ).toBe("%PDF-");
    const token = await sessionToken(desk.page);
    const res = await desk.page.request.get(`/api/purchase-orders/${poId}/csv`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status()).toBe(200);
    const lines = (await res.text()).replace(/^﻿/, "").trimEnd().split("\r\n");
    expect(lines[0]).toBe(
      "po_number,vendor,vendor_part_no,part_code,part,quantity,unit,unit_price,line_total,storeroom,expected_on,note,gl_code",
    );
    expect(lines.find((l) => l.includes(belt.code))).toContain(",10,pc,2.50,25.00,");
    expect(lines.find((l) => l.includes(bearing.code))).toContain(",10,pc,4.00,40.00,");

    // The belts' stock is the receipts.
    await desk.page.goto(`/parts/${beltPart.entity_id}`);
    await expect(desk.page.getByTestId("part-stock").first()).toContainText("11 pc", {
      timeout: 30_000,
    });

    // Reports → Spend by vendor: 11 × 2.50 + 10 × 4.00 = 67.50 received this month.
    await desk.page.goto("/reports");
    const spend = desk.page.getByTestId("report-spend-vendor");
    await expect(spend).toContainText(vendorName, { timeout: 30_000 });
    await expect(spend.locator("tr", { hasText: vendorName })).toContainText("67.50");

    // Auto-PO: on for the site; a seal at its minimum with the vendor's preferred offer.
    await setPurchasing(admin.page, p.site_id, "50", true);
    const sealPart = await phone.write({
      entity: "part",
      kind: "create",
      payload: { ...stamps, site_id: p.site_id, ...seal, unit: "pc", min_qty: 5 },
    });
    await phone.write({
      entity: "vendor_part",
      kind: "create",
      payload: {
        ...stamps,
        site_id: p.site_id,
        part_id: sealPart.entity_id,
        vendor_id: vendor.entity_id,
        unit_price: 1.9,
        preferred: true,
      },
    });
    const more = await phone.syncOnce();
    expect(more.push?.rejected ?? [], "the seal was refused").toEqual([]);
    await desk.page.goto(`/purchase-orders?auto=yes&vendor=${vendor.entity_id}`);
    await expect(desk.page.getByTestId("po-row-auto")).toHaveCount(1, { timeout: 60_000 });
    await desk.page.getByTestId("po-link").click();
    await expect(desk.page.getByTestId("po-auto")).toBeVisible({ timeout: 30_000 });
    const sealLine = desk.page.getByTestId("po-line").filter({ hasText: seal.name });
    await expect(sealLine.getByTestId("po-line-qty")).toHaveAttribute("data-qty", "5");
    await expect(desk.page.getByTestId("po-status")).toHaveText("Draft");
  } finally {
    // Lift the settings for the other specs of the run.
    await setPurchasing(admin.page, p.site_id, "", false).catch(() => {});
    await admin.context.close();
    await desk.context.close();
  }
});
