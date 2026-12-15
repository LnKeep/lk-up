// Technician load (contracts §81) against the real server: a manager sets 10 hours per week for a
// technician on the person page; three work orders of 4 h each due this week, assigned to that
// technician, put the technician's Team week row at «12 h of 10 h» (over); dragging one of them to
// another person's row brings it to «8 h of 10 h» at once; the Reports block Technician load has
// the technician's rows.

import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(
  page: Page,
  name: string,
  role: string,
): Promise<{ person_id: string; code: string }> {
  const created = await page.request.post("/api/admin/people", {
    headers: auth(),
    data: { name, role },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", {
    headers: auth(),
    data: { person_id },
  });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return { person_id, code: ((await invite.json()) as { code: string }).code };
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });
}

/** A mouse drag with the pointer events the calendar listens to (no HTML5 drag-and-drop). */
async function dragTo(page: Page, source: Locator, target: Locator): Promise<void> {
  await source.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("drag: an element is not on the screen");
  const x = from.x + Math.min(30, from.width / 2);
  const y = from.y + 10;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 2 });
  await expect(page.locator(".cal-ghost")).toBeVisible();
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 60), { steps: 8 });
  await page.mouse.up();
}

test.beforeEach(() => {
  serverOnly();
});

test("10 h for a technician, three 4 h work orders: 12 h of 10 h; a drag to another person: 8 h", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  // Names that sort first, so both rows stand near the top of Team week on any smoke server.
  const tom = await personWithInvite(page, `0 Tom ${RUN} cap`, "technician");
  const bob = await personWithInvite(page, `0 Bob ${RUN} cap`, "technician");
  const mia = await personWithInvite(page, `Mia ${RUN} cap`, "manager");

  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const manager = await context.newPage();
  await signInWith(manager, mia.code);
  await manager.setViewportSize({ width: 1440, height: 1000 });

  // The person page: Hours per week = 10.
  await manager.goto(`/settings/people/${tom.person_id}`);
  const capacity = manager.getByTestId("person-capacity");
  await expect(capacity).toBeVisible({ timeout: 20_000 });
  await capacity.getByLabel(/^Hours per week/).fill("10");
  await capacity.getByTestId("person-capacity-save").click();
  await synced(manager);
  await expect(capacity.getByLabel(/^Hours per week/)).toHaveValue("10");

  // Today, as the calendar's Team week marks it.
  await manager.goto("/calendar?view=team");
  await expect(manager.getByTestId("cal-team")).toBeVisible({ timeout: 20_000 });
  const today =
    (await manager
      .locator(`[data-testid="cal-team-cell"][data-person="${tom.person_id}"][data-today="true"]`)
      .getAttribute("data-day")) ?? "";
  expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  // Three work orders of 4 h each, due today, for Tom.
  const ids: string[] = [];
  for (const n of [1, 2, 3]) {
    await manager.goto("/work-orders/new");
    const form = manager.getByRole("form", { name: "Work order" });
    await form.getByLabel("Title").fill(`E2E ${RUN} load ${n}`);
    await form.getByLabel(/^Assignee/).selectOption(tom.person_id);
    await form.getByLabel(/^Due date/).fill(today);
    await form.getByLabel(/^Estimate/).fill("4:00");
    await form.getByRole("button", { name: "Create work order" }).click();
    await expect(manager).toHaveURL(/\/work-orders\/[0-9A-Z]{26}$/);
    ids.push(manager.url().split("/").pop() ?? "");
  }
  await synced(manager);

  await manager.goto("/calendar?view=team");
  const row = (person: string) =>
    manager.locator(`[data-testid="cal-team-row"][data-person="${person}"]`);
  const load = (person: string) => row(person).getByTestId("cal-load");
  await expect(load(tom.person_id).getByTestId("cal-load-text")).toHaveText("12 h of 10 h", {
    timeout: 20_000,
  });
  await expect(load(tom.person_id)).toHaveAttribute("data-level", "over");
  const cell = (person: string) =>
    manager.locator(`[data-testid="cal-team-cell"][data-person="${person}"][data-day="${today}"]`);
  await expect(cell(tom.person_id)).toHaveAttribute("data-overload", "true");
  await expect(cell(tom.person_id).getByTestId("cal-day-hours")).toHaveText("12.0 h");
  await expect(load(bob.person_id).getByTestId("cal-load-text")).toHaveText("0 h of 40 h");

  // One of them to Bob's row on the same day: Tom's numbers follow at once.
  const item = cell(tom.person_id).locator(`[data-testid="cal-item"][data-id="${ids[0]}"]`);
  await dragTo(manager, item, cell(bob.person_id));
  await expect(
    cell(bob.person_id).locator(`[data-testid="cal-item"][data-id="${ids[0]}"]`),
  ).toBeVisible();
  await expect(load(tom.person_id).getByTestId("cal-load-text")).toHaveText("8 h of 10 h");
  await expect(load(bob.person_id).getByTestId("cal-load-text")).toHaveText("4 h of 40 h");
  await synced(manager);

  // Reports → Technician load: Tom's week with 8 of 10 hours.
  await manager.goto("/reports");
  const block = manager.getByTestId("report-technician-load");
  await expect(block).toBeVisible({ timeout: 20_000 });
  const tomRows = block.getByRole("row").filter({ hasText: `0 Tom ${RUN} cap` });
  await expect(tomRows).toHaveCount(4);
  await expect(tomRows.first()).toContainText("8");
  await expect(tomRows.first()).toContainText("10");
  await context.close();
});
