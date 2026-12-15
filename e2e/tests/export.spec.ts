// Export (contracts §30; plan 4.2, 7 "export everything, anytime") against the real server: a
// manager downloads the work orders as CSV from Settings → Export and the file parses back with
// the importer's own CSV reader (the BOM, the English header, a title with a comma and quotes, the
// number), then the procedures (§58.5); a technician's page says managers only and the API
// answers 403.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/lib/csv.ts";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

const WORK_ORDER_COLUMNS = [
  "number",
  "title",
  "type",
  "status",
  "priority",
  "category",
  "asset_code",
  "asset_name",
  // contracts §62.5: every asset of a round
  "asset_codes",
  "assignee",
  "created",
  "due",
  "done_at",
  "closed_at",
  "hold_reason",
  "cause",
  "action",
  // contracts §55: the failure codes
  "problem_code",
  "cause_code",
  "action_code",
  "request_number",
  "pm_schedule",
  // contracts §58.5: the procedure the checklist was copied from
  "procedure",
  "source_work_order",
  // contracts §40: the helpers and the cost of the work order
  "helpers",
  "labor_hours",
  // contracts §64: the estimate in minutes
  "estimate_min",
  "labor_cost",
  "parts_cost",
  "other_cost",
  "total_cost",
  // contracts §69.4: the team's name
  "team",
  // contracts §77.4: the template's name
  "template",
  // contracts §78.5: a configurable hold reason's label, else the built-in code
  "hold_reason_label",
  // contracts §82: the imported work order's id in the old CMMS and when it was reported there
  "external_ref",
  "reported_at",
  // contracts §89.2: the label scans it asked for
  "scan",
  // contracts §97.3: the parent work order's number
  "parent",
  "id",
  // contracts §122.13: the GL code of its category, after `id`
  "gl_code",
  // contracts §169.5: «yes» for a quick fix, the last column
  "quick_fix",
];

// contracts §58.5
const PROCEDURE_COLUMNS = ["title", "site", "items", "active", "updated", "id"];

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(page: Page, name: string, role: string): Promise<string> {
  const admin = smokeAdmin();
  const headers = { Authorization: `Bearer ${admin.token}` };
  const created = await page.request.post("/api/admin/people", {
    headers,
    data: { name, role },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", {
    headers,
    data: { person_id },
  });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return ((await invite.json()) as { code: string }).code;
}

test.beforeEach(() => {
  serverOnly();
});

test("a manager downloads the work orders as CSV and the importer's parser reads it back; a technician is refused", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts
  const admin = smokeAdmin();
  const title = `E2E ${RUN} "Pump 4", leaking`;
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { title, priority: "high" },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };

  await signInWith(page, await personWithInvite(page, `Mia ${RUN}`, "manager"));
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", {
      name: /^Export/,
    })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Export");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Work orders as CSV" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.csv$/);
  await expect(page.getByTestId("export-status")).toHaveText(
    `Downloaded ${file.suggestedFilename()}.`,
  );

  const bytes = readFileSync(await file.path());
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM for Excel
  const text = bytes.toString("utf8");
  expect(text).toContain("\r\n");
  const { rows, delimiter, unterminatedQuote } = parseCsv(text);
  expect(delimiter).toBe(",");
  expect(unterminatedQuote).toBe(false);
  expect(rows[0]).toEqual(WORK_ORDER_COLUMNS);
  const row = rows.find((r) => r[WORK_ORDER_COLUMNS.indexOf("id")] === wo.work_order_id);
  expect(row, "the new work order's row").toBeTruthy();
  const cell = (name: string) => row?.[WORK_ORDER_COLUMNS.indexOf(name)];
  expect(cell("number")).toBe(wo.number);
  expect(cell("title")).toBe(title);
  expect(cell("status")).toBe("open");
  expect(cell("priority")).toBe("high");
  expect(cell("created")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  expect(rows.every((r) => r.length === WORK_ORDER_COLUMNS.length)).toBe(true);

  // contracts §58.5: the procedures, the ones for all sites among them
  const procedures = page.waitForEvent("download");
  await page.getByRole("button", { name: "Procedures as CSV" }).click();
  const procFile = await procedures;
  expect(procFile.suggestedFilename()).toMatch(/^lkup-procedures-\d{4}-\d\d-\d\d\.csv$/);
  const procRows = parseCsv(readFileSync(await procFile.path()).toString("utf8")).rows;
  expect(procRows[0]).toEqual(PROCEDURE_COLUMNS);
  expect(procRows.slice(1).every((r) => r.length === PROCEDURE_COLUMNS.length)).toBe(true);

  // A technician: the page is for managers, and the server refuses the file itself.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const tech = await context.newPage();
  try {
    await signInWith(tech, await personWithInvite(page, `Tom ${RUN}`, "technician"));
    await tech.goto("/settings/export");
    await expect(tech.getByText("Managers and admins only")).toBeVisible({ timeout: 15_000 });
    const token = await tech.evaluate(() => localStorage.getItem("lkup.session_token"));
    const refused = await tech.request.get("/api/export/work-orders.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toEqual({ error: "forbidden" });
  } finally {
    await context.close();
  }
});
