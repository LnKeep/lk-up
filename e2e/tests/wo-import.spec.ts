// Work order import (contracts §82) on the demo plant (the pilot server; the `wo-import` project of
// playwright.config.ts): a manager imports 200 rows of history (closed and done work orders with
// their external refs, reported in February 2023 and closed in March 2023, some with labour and
// parts cost); the server confirms everything; the reports count them in February as created and
// in March as done and closed (by `reported_at` and `closed_at`, not by the day of the import); no
// status transition and no stock movement is written, the labour and the «Imported parts» lines
// are; a second import of the same file changes nothing (report mode: 200 problems; update mode:
// 200 unchanged, nothing to import); a MaintainX export maps with Source = MaintainX and the card
// says «Imported from <file> · <ref>». The demo plant has no work orders in 2023, so the counts
// are the run's alone.

import { expect, type Page, test } from "@playwright/test";
import { formatCsv } from "../../apps/web/src/lib/csv.ts";
import { browserFor, createPerson, pairPerson, statesOf, usePilot } from "./pilot/pilot.ts";
import { waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

const pilot = usePilot("WOI");

const HEADER = [
  "external_ref",
  "title",
  "asset_code",
  "type",
  "priority",
  "status",
  "reported_at",
  "closed_at",
  "assignee_email",
  "labour_hours",
  "parts_cost",
];

/** The run's history: 200 rows, every fourth one done (the rest closed). */
function historyFile(tag: string, assetCode: string, techEmail: string): string {
  const rows: string[][] = [HEADER];
  for (let i = 1; i <= 200; i++) {
    const day = 10 + (i % 10);
    rows.push([
      `${tag}-${i}`,
      `History ${i} ${tag}`,
      assetCode,
      i % 2 === 0 ? "preventive" : "corrective",
      "medium",
      i % 4 === 0 ? "done" : "closed",
      `2023-02-${day} 08:00`,
      `2023-03-${day} 15:30`,
      techEmail,
      i % 10 === 0 ? "1.5" : "",
      i % 10 === 0 ? "12.50" : "",
    ]);
  }
  return formatCsv(rows);
}

async function upload(page: Page, name: string, text: string): Promise<void> {
  await page.getByTestId("csv-file").setInputFiles({
    name,
    mimeType: "text/csv",
    buffer: Buffer.from(String.fromCharCode(0xfeff) + text, "utf8"),
  });
}

/** The Work orders report's Total row for a custom range: created, done, closed. */
async function totals(page: Page, from: string, to: string): Promise<string[]> {
  const filters = page.getByTestId("reports-filters");
  await filters.getByLabel("Period").selectOption("custom");
  await filters.getByLabel("From", { exact: true }).fill(from);
  await filters.getByLabel("To", { exact: true }).fill(to);
  const total = page
    .getByTestId("report-work-orders")
    .getByRole("row")
    .filter({ hasText: /^Total/ });
  await expect(total).toBeVisible();
  const cells = await total.getByRole("cell").allTextContents();
  return cells.slice(1, 4).map((c) => c.trim());
}

test("200 rows of history import, the reports date them by reported and closed time, a second import changes nothing, a MaintainX file maps", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const p = pilot();
  const tag = p.tag;
  const code = `${tag}-M1`;
  const techEmail = `tech-${tag.toLowerCase()}@plant.example`;

  // The admin's phone: the machine the history is about.
  const admin = await pairPerson(p, `Admin ${tag}`, "admin");
  const t = now();
  const machine = await admin.write({
    entity: "asset",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: p.site_id,
      name: `Sealer ${tag}`,
      code,
      kind: "machine",
    },
  });
  const pushed = await admin.syncOnce();
  expect(pushed.push?.rejected ?? [], "the seed was refused").toEqual([]);
  const techId = await createPerson(p, `Tech ${tag}`, "technician", { email: techEmail });

  const managerId = await createPerson(p, `Manager ${tag}`, "manager");
  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  try {
    // The list offers the import to a manager.
    await page.goto("/work-orders");
    await page.getByRole("link", { name: "Import CSV" }).click();
    await expect(page).toHaveURL(/\/work-orders\/import$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Import work orders");
    await waitForRecord(page, "asset", machine.entity_id);
    await waitForRecord(page, "person", techId);

    const file = historyFile(tag, code, techEmail);
    await upload(page, "old-cmms.csv", file);
    await expect(page.getByTestId("import-source")).toHaveValue("linekeeper");
    await expect(page.getByTestId("import-ready")).toHaveText("200 ready to import");
    await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
    await page.getByRole("button", { name: "Import 200 work orders" }).click();
    const summary = page.getByTestId("import-summary");
    await expect(summary).toBeVisible({ timeout: 180_000 });
    await expect(summary.getByTestId("import-server")).toHaveText(
      "The server has confirmed everything.",
      { timeout: 120_000 },
    );

    // What the server holds: 200 work orders of the run, no transitions, no stock movement; the
    // labour of every tenth row at the technician's, the parts cost as «Imported parts».
    const states = await statesOf(admin);
    const mine = states.filter(
      (s) =>
        s.entity === "work_order" &&
        s.cls === "editable" &&
        String(s.fields.external_ref ?? "").startsWith(`${tag}-`),
    );
    expect(mine).toHaveLength(200);
    const ids = new Set(mine.map((s) => s.entity_id));
    const byWo = (entity: string) =>
      states.filter((s) => s.entity === entity && ids.has(String(s.fields.work_order_id)));
    expect(byWo("wo_status_transition")).toHaveLength(0);
    expect(byWo("inventory_movement")).toHaveLength(0);
    const labour = byWo("labor_entry");
    expect(labour).toHaveLength(20);
    expect(labour.every((s) => s.fields.person_id === techId && s.fields.minutes === 90)).toBe(
      true,
    );
    const costs = byWo("additional_cost");
    expect(costs.map((s) => [s.fields.label, s.fields.amount])).toEqual(
      Array.from({ length: 20 }, () => ["Imported parts", 12.5]),
    );
    expect(mine.filter((s) => s.fields.status === "done")).toHaveLength(50);
    expect(mine.every((s) => s.fields.import_file === "old-cmms.csv")).toBe(true);

    // The reports date them by the old system's times, not by today's import.
    await page.goto("/reports");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Reports", {
      timeout: 20_000,
    });
    expect(await totals(page, "2023-02-01", "2023-02-28")).toEqual(["200", "0", "0"]);
    expect(await totals(page, "2023-03-01", "2023-03-31")).toEqual(["0", "200", "150"]);

    // The same file again: reported as already imported, or, updating, nothing to change.
    await page.goto("/work-orders/import");
    await upload(page, "old-cmms.csv", file);
    await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "200");
    await page.getByTestId("import-mode").getByLabel("Update it from the file").check();
    await expect(page.getByTestId("import-actions")).toHaveText(
      "0 new, 0 updated, 200 unchanged, 0 problems",
    );
    await expect(page.getByRole("button", { name: "Import 0 work orders" })).toBeDisabled();

    // A MaintainX export (help.getmaintainx.com/export-work-order-data): Source = MaintainX.
    await page.goto("/work-orders/import");
    const mx = formatCsv([
      [
        "ID",
        "Title",
        "Status",
        "Priority",
        "Work Type",
        "URL",
        "Assigned to",
        "Created on",
        "Completed on",
        "Asset ID",
        "Total Parts Cost",
      ],
      [
        `${tag}-MX-1`,
        `Belt torn ${tag}`,
        "Done",
        "None",
        "Reactive",
        "https://app.getmaintainx.com/workorders/1",
        `Tech ${tag}`,
        "03/04/2023",
        "03/05/2023",
        code,
        "84.20",
      ],
      [
        `${tag}-MX-2`,
        `Grease bearings ${tag}`,
        "In Progress",
        "High",
        "Preventive",
        "",
        "",
        "03/06/2023",
        "",
        code,
        "",
      ],
    ]);
    await upload(page, "maintainx-export.csv", mx);
    // our own header words find little in it
    await expect(page.getByTestId("import-problems")).not.toHaveAttribute("data-count", "0");
    await page.getByTestId("import-source").selectOption("maintainx");
    const mapping = page.getByTestId("csv-mapping");
    await expect(mapping.getByLabel("Field for ID")).toHaveValue("external_ref");
    await expect(mapping.getByLabel("Field for Completed on")).toHaveValue("closed_at");
    await expect(page.getByTestId("import-not-imported")).toHaveText("Not imported: URL");
    await expect(page.getByTestId("import-problems")).toHaveAttribute("data-count", "0");
    const preview = page.getByTestId("import-preview");
    await expect(preview.getByTestId("wo-import-status")).toHaveText(["Done", "Open"]);
    await page.getByRole("button", { name: "Import 2 work orders" }).click();
    await expect(page.getByTestId("import-summary").getByTestId("import-server")).toHaveText(
      "The server has confirmed everything.",
      { timeout: 60_000 },
    );

    const after = await statesOf(admin);
    const done = after.find(
      (s) => s.entity === "work_order" && s.fields.external_ref === `${tag}-MX-1`,
    );
    expect(done?.cls === "editable" && done.fields.status).toBe("done");
    expect(done?.cls === "editable" && done.fields.priority).toBe("low");
    await page.goto(`/work-orders/${done?.entity_id}`);
    await expect(page.getByTestId("wo-imported")).toHaveText(
      `Imported from maintainx-export.csv · ${tag}-MX-1`,
      { timeout: 20_000 },
    );
  } finally {
    await desk.context.close();
  }
});
