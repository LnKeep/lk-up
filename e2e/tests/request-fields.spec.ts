// Request fields, the category and its responsible person (contracts §65.2–65.3) against the real
// server: the smoke admin adds a request field shown on `/report` and required there, a work-order
// field with the same key and kind, and a work-order category with themselves as the responsible
// person; an anonymous `/report` waits for the required value, then goes out with the kind of
// problem; the request shows both; Accept pre-fills the responsible person and the new work order
// carries the category and the value. The fields are deleted at the end. The spec runs in its own
// project after the smoke tests: while the field is required, every report on this server waits
// for it.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

test.beforeEach(() => {
  serverOnly();
});

test("/report with a required field and a category → request → Accept → the work order has the value and the responsible assignee", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts and several sync rounds
  const admin = smokeAdmin();
  const label = `Line speed ${RUN}`;
  const key = `line_speed_${RUN.toLowerCase()}`;
  const category = `Mechanical ${RUN}`;
  const title = `E2E ${RUN} belt slips`;

  // The administrator: the request field (on /report, required) and its work-order twin.
  await signIn(page);
  await page.goto("/settings/custom-fields");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Custom fields", {
    timeout: 20_000,
  });
  const requests = page.getByTestId("custom-fields-request");
  const addRequest = requests.getByRole("form", { name: "New request field" });
  await addRequest.getByLabel(/^Label/).fill(label);
  await expect(addRequest.getByLabel(/^Key/)).toHaveValue(key);
  await addRequest.getByLabel(/^Kind/).selectOption("number");
  await addRequest.getByLabel("Show on the report page (no sign-in)").check();
  await addRequest.getByLabel("Required when reporting").check();
  await addRequest.getByRole("button", { name: "Add field" }).click();
  const requestRow = requests.getByRole("row").filter({ hasText: label });
  await expect(requestRow.getByTestId("def-required-report")).toHaveText("Required when reporting");
  const orders = page.getByTestId("custom-fields-work_order");
  const addOrder = orders.getByRole("form", { name: "New work-order field" });
  await addOrder.getByLabel(/^Label/).fill(label);
  await addOrder.getByLabel(/^Kind/).selectOption("number");
  await addOrder.getByRole("button", { name: "Add field" }).click();
  await expect(orders.getByRole("row").filter({ hasText: label })).toHaveCount(1);

  // A work-order category with the administrator as the responsible person.
  await page.goto("/settings/categories");
  const cats = page.getByTestId("categories-work_order");
  await cats.getByLabel("New category").fill(category);
  await cats.getByRole("button", { name: "Add" }).click();
  const pick = cats.getByLabel(`Responsible for ${category}`);
  await expect(pick).toBeVisible();
  await pick.selectOption(admin.person_id);
  await expect(pick).toHaveValue(admin.person_id);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // Anonymous /report: the required field waits, then the report goes with the kind of problem.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const anon = await context.newPage();
  let requestId = "";
  try {
    await anon.goto("/report");
    const form = anon.getByRole("form", { name: "Report a problem" });
    await form.getByLabel("What is wrong?").fill(title);
    await form.getByLabel(/^What kind of problem\?/).selectOption({ label: category });
    await form.getByRole("button", { name: "Send report" }).click();
    await expect(form.getByText("Required.")).toBeVisible();
    await form.getByLabel(label).fill("12");
    const sent = anon.waitForResponse(
      (r) => r.url().endsWith("/api/report") && r.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Send report" }).click();
    const res = await sent;
    expect(res.status()).toBe(201);
    requestId = ((await res.json()) as { request_id: string }).request_id;
    await expect(anon.getByTestId("report-sent")).toBeVisible();
  } finally {
    await context.close();
  }

  // The request shows both; Accept pre-fills the responsible person.
  await page.goto(`/requests/${requestId}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(page.getByTestId("req-category")).toHaveText(category);
  await expect(
    page
      .getByTestId("custom-fields")
      .locator(`[data-key="${key}"]`)
      .getByTestId("custom-field-value"),
  ).toHaveText("12");
  const bar = page.getByTestId("req-actions");
  await bar.getByRole("button", { name: "Accept" }).click();
  const sheet = page.getByTestId("req-accept");
  await expect(sheet.getByLabel(/^Assignee/)).toHaveValue(admin.person_id);
  await sheet.getByRole("button", { name: "Create work order" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/work-orders/"));
  const woId = new URL(page.url()).pathname.split("/").pop() ?? "";
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(
    page
      .getByTestId("custom-fields")
      .locator(`[data-key="${key}"]`)
      .getByTestId("custom-field-value"),
  ).toHaveText("12");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // The server holds the same: the category, the assignee and the value on the work order.
  const json = await page.request.get("/api/export/work-orders.json", {
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  const rows = (
    (await json.json()) as {
      rows: Array<{
        id: string;
        assignee_id?: string | null;
        category_id?: string | null;
        custom?: Record<string, unknown>;
      }>;
    }
  ).rows;
  const wo = rows.find((r) => r.id === woId);
  // JSON rows are the raw records: ids, not names
  expect(wo?.assignee_id).toBe(admin.person_id);
  expect(wo?.category_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(wo?.custom?.[key]).toBe(12);

  // Clean up: both fields go (a required request field would hold every later report).
  await page.goto("/settings/custom-fields");
  for (const list of ["custom-fields-request", "custom-fields-work_order"]) {
    await page
      .getByTestId(list)
      .getByRole("row")
      .filter({ hasText: label })
      .getByRole("button", { name: "Delete" })
      .click();
    await page.getByTestId("custom-field-delete").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByTestId(list).getByRole("row").filter({ hasText: label })).toHaveCount(0);
  }
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
});
