// Bulk edits and bulk PM (contracts §79) against the real server as the smoke admin: 32 work
// orders of this run; two of them are started, done and closed with bulk status changes; then all
// 32 are picked with «Select all» — Assignee to a technician and Team to a new team are two Applies
// of 30 rows each (the two closed ones skipped as closed), all accepted (the server holds the
// assignee, the list shows the team, Needs attention stays empty); a bulk Start skips the closed
// ones with the reason. Bulk PM: five new assets picked on the Assets list get one schedule each
// from one form, and the server's generator makes a work order for each.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { expectNoAttentionCards, serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

interface AdminWo {
  work_order_id: string;
  title: string;
  status: string;
  assignee_id: string | null;
}

async function adminWorkOrders(page: Page): Promise<AdminWo[]> {
  const res = await page.request.get("/api/admin/work-orders", { headers: auth() });
  expect(res.status(), "GET /api/admin/work-orders").toBe(200);
  return ((await res.json()) as { work_orders: AdminWo[] }).work_orders;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
}

/** `YYYY-MM-DD` of today on this machine's calendar (the smoke site's timezone). */
function today(): string {
  return new Date().toLocaleDateString("en-CA");
}

/** Change… on the picked rows: one field, one value, Apply; returns the toast's text. */
async function bulkChange(
  page: Page,
  field: string,
  value: string,
  expected: { changes: number; skips: number },
): Promise<void> {
  await page.getByTestId("bulk-change").click();
  const dialog = page.getByTestId("bulk-wo-dialog");
  await dialog.getByTestId("bulk-field").selectOption(field);
  await dialog.getByTestId("bulk-value").selectOption(value);
  await expect(dialog.getByTestId("bulk-changes")).toHaveAttribute(
    "data-count",
    String(expected.changes),
  );
  await expect(dialog.getByTestId("bulk-skips")).toHaveAttribute(
    "data-count",
    String(expected.skips),
  );
  await dialog.getByTestId("bulk-apply").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("toast")).toHaveText(
    `Changed ${expected.changes}, skipped ${expected.skips}`,
  );
}

test.beforeEach(() => {
  serverOnly();
});

test("a manager picks 32 work orders: two closed by bulk status, 30 assigned to a person and a team, a bulk Start skips the closed", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const techName = `Tia ${RUN} bulk`;
  const teamName = `E2E ${RUN} Bulk crew`;
  const prefix = `E2E ${RUN} bulk`;

  // A technician of the main site and 32 open work orders of this run.
  const created = await page.request.post("/api/admin/people", {
    headers: auth(),
    data: { name: techName, role: "technician" },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id: techId } = (await created.json()) as { person_id: string };
  const ids: string[] = [];
  for (let i = 1; i <= 32; i++) {
    const res = await page.request.post("/api/admin/work-orders", {
      headers: auth(),
      data: { title: `${prefix} ${String(i).padStart(2, "0")}` },
    });
    expect(res.status(), "POST /api/admin/work-orders").toBe(201);
    ids.push(((await res.json()) as { work_order_id: string }).work_order_id);
  }
  const [first, second] = ids as [string, string];

  await signIn(page);

  // Settings → Teams: a team of the whole organization.
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^Teams/ })
    .click();
  await page.getByTestId("team-new").click();
  const form = page.getByTestId("team-form");
  await form.getByTestId("team-name").fill(teamName);
  const member = form.getByTestId("team-members").getByLabel(techName);
  await expect(member).toBeVisible({ timeout: 20_000 });
  await member.check();
  await form.getByTestId("team-save").click();
  await expect(
    page.getByTestId("teams").getByRole("row").filter({ hasText: teamName }),
  ).toHaveCount(1);
  await synced(page);

  // The list of this run's work orders, everyone's.
  await page.goto(`/work-orders?q=${encodeURIComponent(prefix)}`);
  await page.getByTestId("wo-scope").getByRole("button", { name: "All" }).click();
  await expect(page.getByTestId("wo-count")).toHaveText("32 work orders", { timeout: 30_000 });

  // Select: two rows, Start → Done → Close by bulk status.
  await page.getByTestId("select-toggle").click();
  const box = (id: string) => page.locator(`[data-testid="row-select"][data-id="${id}"]`);
  await box(first).check();
  await box(second).check();
  await expect(page.getByTestId("selection-count")).toHaveText("2 selected");
  await bulkChange(page, "status", "in_progress", { changes: 2, skips: 0 });
  await bulkChange(page, "status", "done", { changes: 2, skips: 0 });
  await bulkChange(page, "status", "closed", { changes: 2, skips: 0 });
  // the rows stay selected after an Apply
  await expect(page.getByTestId("selection-count")).toHaveText("2 selected");
  await synced(page);
  await expect
    .poll(async () =>
      (await adminWorkOrders(page))
        .filter((w) => w.work_order_id === first || w.work_order_id === second)
        .map((w) => w.status),
    )
    .toEqual(["closed", "closed"]);

  // All 32 shown: Assignee, then Team — 30 rows each, the closed two skipped.
  await page.getByTestId("select-all").click();
  await expect(page.getByTestId("selection-count")).toHaveText("32 selected");
  await bulkChange(page, "assignee", techId, { changes: 30, skips: 2 });
  await synced(page);
  const teamValue = await (async () => {
    await page.getByTestId("bulk-change").click();
    const dialog = page.getByTestId("bulk-wo-dialog");
    await dialog.getByTestId("bulk-field").selectOption("team");
    const option = dialog.getByTestId("bulk-value").locator("option", { hasText: teamName });
    const value = (await option.getAttribute("value")) ?? "";
    await dialog.getByRole("button", { name: "Cancel" }).click();
    return value;
  })();
  expect(teamValue).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  await bulkChange(page, "team", teamValue, { changes: 30, skips: 2 });
  await synced(page);

  // Accepted: the server holds the 30 assignees, the list the 30 teams, nothing needs attention.
  await expect
    .poll(
      async () =>
        (await adminWorkOrders(page)).filter(
          (w) => w.title.startsWith(prefix) && w.assignee_id === techId,
        ).length,
      { timeout: 30_000 },
    )
    .toBe(30);
  await expect(page.getByTestId("wo-list-team")).toHaveCount(30);
  await expect(page.getByTestId("wo-list-team").first()).toHaveText(teamName);

  // A bulk Start: the closed ones are skipped, with the reason.
  await page.getByTestId("bulk-change").click();
  const dialog = page.getByTestId("bulk-wo-dialog");
  await dialog.getByTestId("bulk-field").selectOption("status");
  await dialog.getByTestId("bulk-value").selectOption("in_progress");
  await expect(dialog.getByTestId("bulk-changes")).toHaveAttribute("data-count", "30");
  const reason = dialog.locator('[data-testid="bulk-skip-reason"][data-reason="closed"]');
  await expect(reason).toContainText("2 — the work order is closed");
  await dialog.getByTestId("bulk-apply").click();
  await expect(page.getByTestId("toast")).toHaveText("Changed 30, skipped 2");
  await synced(page);
  await expect
    .poll(
      async () =>
        (await adminWorkOrders(page)).filter(
          (w) => w.title.startsWith(prefix) && w.status === "in_progress",
        ).length,
      { timeout: 30_000 },
    )
    .toBe(30);

  // A filter change clears the selection and says so.
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(`${prefix} 0`);
  await expect(page.getByTestId("selection-count")).toHaveText("0 selected");
  await expect(page.getByTestId("selection-cleared")).toBeVisible();

  await expectNoAttentionCards(page);
});

test("bulk PM: five assets picked on the Assets list get one schedule each, and each generates its work order", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const prefix = `E2E ${RUN} pm`;
  const title = `Bulk grease ${RUN}`;
  await signIn(page);

  for (let i = 1; i <= 5; i++) {
    await page.goto("/assets/new");
    const form = page.getByTestId("asset-form");
    await form.getByLabel(/^Name/).fill(`${prefix} ${i}`);
    await form.getByRole("button", { name: "Add asset" }).click();
    await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  }
  await synced(page);

  await page.goto(`/assets?q=${encodeURIComponent(prefix)}`);
  await expect(page.getByTestId("asset-count")).toHaveText("5 assets", { timeout: 20_000 });
  await page.getByTestId("select-toggle").click();
  await page.getByTestId("select-all").click();
  await expect(page.getByTestId("selection-count")).toHaveText("5 selected");
  await page.getByTestId("bulk-pm-create").click();

  const panel = page.getByTestId("bulk-pm");
  await expect(panel.getByRole("heading", { level: 1 })).toHaveText("PM for 5 assets");
  const form = panel.getByRole("form", { name: "PM schedule" });
  await expect(form.getByLabel("Asset", { exact: true })).toHaveCount(0);
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("First due date").fill(today());
  await form.getByRole("button", { name: "Review 5 schedules" }).click();

  const dialog = page.getByTestId("bulk-pm-create-dialog");
  await expect(dialog.getByTestId("bulk-changes")).toHaveAttribute("data-count", "5");
  await expect(dialog.getByTestId("bulk-skips")).toHaveAttribute("data-count", "0");
  await dialog.getByTestId("bulk-apply").click();
  await expect(page.getByTestId("toast")).toHaveText("Changed 5, skipped 0");
  // back on the assets, still picked
  await expect(page.getByTestId("selection-count")).toHaveText("5 selected");
  await synced(page);

  // The server's generator: one work order per schedule.
  await expect
    .poll(async () => (await adminWorkOrders(page)).filter((w) => w.title === title).length, {
      timeout: 60_000,
    })
    .toBe(5);
  await page.goto("/pm");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(5, {
    timeout: 20_000,
  });
});
