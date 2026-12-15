// The report builder, saved reports and dashboards (contracts §91.1, §91.2) against the real
// server: a manager builds «stops by machine» over a tagged machine of their own (the asset
// filter, the sum of downtime hours, bars), exports it as CSV, PDF (`%PDF-`) and Excel (a zip
// whose sheet holds the hours), saves it shared, puts it and the Downtime block on a shared
// dashboard; a second manager on a phone-sized screen finds the dashboard in Reports with the
// owner's name and sees the same chart; a technician gets the managers-only state.

import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("RB", SMOKE_URL, SMOKE_ADMIN_FILE);
const HOUR = 3_600_000;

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

test("a manager builds, exports, saves and shares a report on a dashboard; a second manager opens it on a phone", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const ownerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const readerId = await createPerson(p, `Reader ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const machine = `Press ${p.tag}`;

  // A machine of this run with two stops: 1 h and 30 min, ended two days ago.
  const admin = await nodeFor(p, adminId, `Admin ${p.tag} phone`);
  const created = await admin.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, `RB-${p.tag}`),
  });
  const assetId = created.entity_id;
  const t = Date.now() - 48 * HOUR;
  for (const [from, hours] of [
    [0, 1],
    [3, 0.5],
  ] as const) {
    await admin.write({
      entity: "downtime_event",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        asset_id: assetId,
        started_at: t + from * HOUR,
        ended_at: t + from * HOUR + hours * HOUR,
        reason: "breakdown",
        reported_by: adminId,
      },
    });
  }
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? [], "the machine and its stops were refused").toEqual([]);
  const reportName = `Stops ${p.tag}`;
  const boardName = `Board ${p.tag}`;

  const desk = await browserFor(browser, p, ownerId);
  const phone = await browserFor(browser, p, readerId, PHONE);
  const tech = await browserFor(browser, p, techId);
  try {
    // ----- the owner builds the report -----
    const page = desk.page;
    await page.goto("/reports");
    await waitForRecord(page, "asset", assetId);
    await page.getByTestId("rb-new").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("New report");
    await page.getByTestId("rb-dataset").selectOption("downtime");
    await page.getByTestId("rb-period").selectOption("all");
    await page.getByTestId("rb-group-1").selectOption("asset");
    await page.getByTestId("rb-metric").selectOption("sum:downtime_hours");
    await page.getByTestId("rb-chart-kind").selectOption("bar");
    await page.getByTestId("rb-filter").click();
    const panel = page.getByTestId("filter-panel");
    await panel.locator('select[data-filter="asset"]').selectOption(assetId);
    await panel.getByRole("button", { name: "Done" }).click();
    await expect(page.getByTestId("rb-chip")).toHaveCount(1);
    await expect(page.getByTestId("rb-total")).toHaveText("Downtime (h): 1.5 h");
    await expect(page.getByTestId("rb-based")).toHaveText("Based on 2 records.");
    const chart = page.getByTestId("rb-chart");
    await expect(chart).toHaveAttribute("data-categories", "1");
    await expect(chart.getByTestId("rb-chart-bar")).toHaveCount(1);

    // CSV, PDF and Excel of what is shown
    await page.getByTestId("rb-name").fill(reportName);
    const csv = page.waitForEvent("download");
    await page.getByTestId("rb-csv").click();
    const csvFile = await csv;
    expect(csvFile.suggestedFilename()).toMatch(
      /^lkup-report-stops-rb-.*-all-time-\d{4}-\d\d-\d\d\.csv$/,
    );
    const lines = readFileSync(await csvFile.path(), "utf8")
      .replace(/^﻿/, "")
      .split("\r\n");
    expect(lines[0]).toBe("Asset,Downtime (h)");
    expect(lines[1]).toBe(`RB-${p.tag} · ${machine},1.5`);
    expect(lines[2]).toBe("Total,1.5");
    const pdf = page.waitForEvent("download");
    await page.getByTestId("rb-pdf").click();
    const pdfFile = await pdf;
    expect(pdfFile.suggestedFilename()).toMatch(/\.pdf$/);
    expect(
      readFileSync(await pdfFile.path())
        .subarray(0, 5)
        .toString("latin1"),
    ).toBe("%PDF-");
    const xlsx = page.waitForEvent("download");
    await page.getByTestId("rb-xlsx").click();
    const xlsxFile = await xlsx;
    expect(xlsxFile.suggestedFilename()).toMatch(/\.xlsx$/);
    const sheet = unzip(readFileSync(await xlsxFile.path())).get("xl/worksheets/sheet1.xml") ?? "";
    expect(sheet).toContain(machine);
    expect(sheet).toContain("<v>1.5</v>");

    // saved, shared with every manager
    await page.getByTestId("rb-shared").check();
    await page.getByTestId("rb-save").click();
    await expect(page).toHaveURL(/\/reports\/saved\/[0-9A-HJKMNP-TV-Z]{26}$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(reportName);
    await waitForConfirmed(page);
    const reportId = page.url().split("/").at(-1) ?? "";

    // ----- a dashboard with the report and the Downtime block, shared -----
    await page.goto("/reports");
    await page.getByTestId("dash-new").click();
    await page.getByTestId("dash-name").fill(boardName);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(boardName);
    await page.getByTestId("dash-edit").click();
    await page.getByTestId("dash-add-choice").selectOption(`report:${reportId}`);
    await page.getByTestId("dash-add").click();
    await expect(page.getByTestId("dash-tile")).toHaveCount(1);
    await page.getByTestId("dash-add-choice").selectOption("block:downtime");
    await page.getByTestId("dash-add").click();
    await expect(page.getByTestId("dash-tile")).toHaveCount(2);
    await page.getByTestId("dash-shared").check();
    await expect(page.getByTestId("dash-shared")).toBeChecked();
    await page.getByTestId("dash-edit").click();
    await waitForConfirmed(page);
    const dashId = page.url().split("/").at(-1) ?? "";
    await expect(page.getByTestId("dash-tile").first().getByTestId("rb-chart")).toHaveAttribute(
      "data-categories",
      "1",
    );

    // ----- the second manager, on a phone -----
    await phone.page.goto("/reports");
    await waitForRecord(phone.page, "dashboard", dashId);
    const entry = phone.page.getByTestId("dash-list").getByRole("listitem").filter({
      hasText: boardName,
    });
    await expect(entry).toContainText(`shared by Manager ${p.tag}`);
    await entry.getByRole("link", { name: boardName }).click();
    await expect(phone.page.getByRole("heading", { level: 1 })).toHaveText(boardName);
    await expect(phone.page.getByTestId("dash-shared-by")).toHaveText(`Shared by Manager ${p.tag}`);
    await expect(phone.page.getByTestId("dash-edit")).toHaveCount(0);
    const tiles = phone.page.getByTestId("dash-tile");
    await expect(tiles).toHaveCount(2);
    await expect(tiles.first().getByTestId("rb-chart")).toHaveAttribute("data-categories", "1");
    await expect(tiles.nth(1).getByRole("heading", { level: 2 })).toHaveText("Downtime by asset");
    // the report itself opens read-only for them
    await tiles.first().getByRole("link", { name: reportName }).click();
    await expect(phone.page.getByTestId("rb-shared-by")).toContainText(`Manager ${p.tag}`);
    await expect(phone.page.getByTestId("rb-total")).toHaveText("Downtime (h): 1.5 h");

    // ----- a technician -----
    await tech.page.goto(`/reports/saved/${reportId}`);
    await expect(tech.page.getByText("Managers and admins only")).toBeVisible({ timeout: 20_000 });
  } finally {
    await desk.context.close();
    await phone.context.close();
    await tech.context.close();
  }
});
