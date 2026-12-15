// Custom fields and the required close fields (contracts §41) against the real server: the smoke
// admin adds a work-order field required to finish (Settings → Custom fields; the Organization
// page shows it ticked under "Closing a work order"); a technician's Done waits for it in the
// sheet, then goes through once it has a value — the value row before the status update; the
// export carries the field as a column before `id` and as `custom.<key>`; the admin deletes the field and the
// requirement goes with it. The spec runs in its own project after the smoke tests: while the
// field is required, every Done on this server would wait for it.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { parseCsv } from "../../apps/web/src/lib/csv.ts";
import { serverOnly, signIn, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(
  page: Page,
  name: string,
  role: string,
): Promise<{ person_id: string; code: string }> {
  const headers = { Authorization: `Bearer ${smokeAdmin().token}` };
  const created = await page.request.post("/api/admin/people", { headers, data: { name, role } });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return { person_id, code: ((await invite.json()) as { code: string }).code };
}

test.beforeEach(() => {
  serverOnly();
});

test("an admin requires a field; a technician's Done waits for it; the export carries it", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts and a few sync rounds
  const admin = smokeAdmin();
  const headers = { Authorization: `Bearer ${admin.token}` };
  const label = `Permit number ${RUN}`;
  const key = `permit_number_${RUN.toLowerCase()}`;

  // The administrator: a text field on work orders, required to finish.
  await signIn(page);
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^Custom fields/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Custom fields");
  const orders = page.getByTestId("custom-fields-work_order");
  const add = orders.getByRole("form", { name: "New work-order field" });
  await add.getByLabel(/^Label/).fill(label);
  await expect(add.getByLabel(/^Key/)).toHaveValue(key);
  await add.getByLabel(/^Kind/).selectOption("text");
  await add.getByLabel("Required to finish a work order").check();
  await add.getByRole("button", { name: "Add field" }).click();
  const row = orders.getByRole("row").filter({ hasText: label });
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("def-required")).toHaveText("Required to finish");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  // the Organization page shows it under "Closing a work order", ticked
  await page.goto("/settings/organization");
  const closing = page.getByTestId("close-fields");
  await expect(closing.getByLabel(new RegExp(`^${label}`))).toBeChecked();
  await expect(closing.getByLabel("Cause", { exact: true })).not.toBeChecked();

  // A work order for a technician, made by the admin API.
  const tech = await personWithInvite(page, `Tom ${RUN}`, "technician");
  const title = `E2E ${RUN} permit required`;
  const created = await page.request.post("/api/admin/work-orders", {
    headers,
    data: { title, priority: "high", assignee_id: tech.person_id },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };

  // The technician: Start, then Done waits for the permit number.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const techPage = await context.newPage();
  try {
    await signInWith(techPage, tech.code);
    await techPage.goto(`/work-orders/${wo.work_order_id}`);
    await expect(techPage.getByRole("heading", { level: 1 })).toHaveText(title, {
      timeout: 20_000,
    });
    // the Details section names the field, empty for now
    const details = techPage.getByTestId("custom-fields");
    await expect(details).toContainText(label);
    await expect(details.getByTestId("custom-field-value")).toHaveText("—");
    const bar = techPage.getByTestId("wo-actions");
    await bar.getByRole("button", { name: "Start", exact: true }).click();
    await expect(techPage.getByTestId("wo-status")).toHaveText("In progress");
    await expect(bar.getByRole("button", { name: "Done" })).toBeEnabled();
    await bar.getByRole("button", { name: "Done" }).click();
    const sheet = bar.getByTestId("wo-done");
    await expect(sheet.getByTestId("wo-done-missing")).toHaveText(`Required to finish: ${label}`);
    await expect(sheet.getByRole("button", { name: "Confirm done" })).toBeDisabled();
    await sheet.getByLabel(new RegExp(`^${label}`)).fill(`P-${RUN}`);
    await expect(sheet.getByTestId("wo-done-missing")).toHaveCount(0);
    await sheet.getByLabel(/^Cause\s*(optional)?$/).fill("Worn belt");
    await sheet.getByRole("button", { name: "Confirm done" }).click();
    await expect(techPage.getByTestId("wo-status")).toHaveText("Done");
    await expect(techPage.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
    await expect(details.getByTestId("custom-field-value")).toHaveText(`P-${RUN}`);
    // the server accepted the value before the status: the record is done with the permit
    await techPage.reload();
    await expect(techPage.getByTestId("wo-status")).toHaveText("Done", { timeout: 20_000 });
    await expect(techPage.getByTestId("custom-field-value")).toHaveText(`P-${RUN}`);
  } finally {
    await context.close();
  }

  // The export: one column per live definition after the fixed ones, and custom.<key> in JSON.
  const csv = await page.request.get("/api/export/work-orders.csv", { headers });
  expect(csv.status()).toBe(200);
  const { rows } = parseCsv(Buffer.from(await csv.body()).toString("utf8"));
  const header = rows[0] ?? [];
  // after the built-in columns, before `id`; `gl_code` (contracts §122.13) and `quick_fix`
  // (contracts §169.5) close the file
  expect(header.indexOf(label)).toBe(header.indexOf("id") - 1);
  expect(header.indexOf("id")).toBe(header.length - 3);
  expect(header.slice(-2)).toEqual(["gl_code", "quick_fix"]);
  const line = rows.find((r) => r[header.indexOf("id")] === wo.work_order_id);
  expect(line?.[header.indexOf(label)]).toBe(`P-${RUN}`);
  expect(line?.[header.indexOf("cause")]).toBe("Worn belt");
  const json = await page.request.get("/api/export/work-orders.json", { headers });
  const body = (await json.json()) as {
    rows: Array<{ id: string; custom?: Record<string, unknown> }>;
  };
  expect(body.rows.find((r) => r.id === wo.work_order_id)?.custom?.[key]).toBe(`P-${RUN}`);

  // The administrator deletes the field: the requirement and the column go with it.
  await page.goto("/settings/custom-fields");
  await page
    .getByTestId("custom-fields-work_order")
    .getByRole("row")
    .filter({ hasText: label })
    .getByRole("button", { name: "Delete" })
    .click();
  const dialog = page.getByTestId("custom-field-delete");
  await expect(dialog).toContainText("1 record has a value in it.");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(
    page.getByTestId("custom-fields-work_order").getByRole("row").filter({ hasText: label }),
  ).toHaveCount(0);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  const after = await page.request.get("/api/export/work-orders.csv", { headers });
  const afterHeader = parseCsv(Buffer.from(await after.body()).toString("utf8")).rows[0] ?? [];
  expect(afterHeader).not.toContain(label);
  await page.goto("/settings/organization");
  // The block is there (it opens with the organization): a built-in field is listed ...
  const closeFields = page.getByTestId("close-fields");
  await expect(closeFields.getByLabel("Cause", { exact: true })).toBeVisible({ timeout: 20_000 });
  // ... and the deleted field is not.
  await expect(closeFields.getByLabel(new RegExp(`^${label}`))).toHaveCount(0);
});
