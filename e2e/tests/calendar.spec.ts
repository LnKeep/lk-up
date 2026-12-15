// The calendar (contracts §63) against the real server: a technician drags a work order from the
// Unscheduled tray to Tuesday and on to Thursday of next week — its page shows the new due date —
// then moves it with Move… on a 390 px phone (the agenda); a manager in Team week drops a work order
// on another person's row and the authority has the new assignee; an operator has no Calendar in
// the menu and the route says so.

import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

// The file's tests share one server and its Unscheduled tray: a manager's tray lists the work order the
// technician's test has just made, and a work order made in one test arrives in the tray of the other
// while it is being dragged. They run one after the other, never side by side.
test.describe.configure({ mode: "serial" });

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

function auth() {
  return { Authorization: `Bearer ${smokeAdmin().token}` };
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

/** An open work order with no due date (it waits in the Unscheduled tray). */
async function workOrder(page: Page, title: string, assigneeId: string): Promise<string> {
  const created = await page.request.post("/api/admin/work-orders", {
    headers: auth(),
    data: { title, assignee_id: assigneeId },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  return ((await created.json()) as { work_order_id: string }).work_order_id;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });
}

const CAL_ITEM = '[data-testid="cal-item"]';

/** The work order ids of the calendar items inside a scope, in the order they stand. */
function itemIds(scope: Locator): Promise<string[]> {
  return scope
    .locator(CAL_ITEM)
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-id") ?? ""));
}

/**
 * A mouse drag with the pointer events the calendar listens to (no HTML5 drag-and-drop) of the item
 * `source` (one calendar item, `data-id` = a work order) onto `target`.
 *
 * The pointer goes down by coordinates, so the list must not move between reading the item's place and
 * the press: a tray fills up as work orders arrive from other people (another spec on the same server
 * makes one), and the press then lands on a neighbour. Nothing here retries silently — the position is
 * read immediately before the press, the element under the pointer is checked to be the item meant, the
 * ghost that follows the pointer must carry its title, and after the drop the target must hold that
 * work order; whatever fails says which work order was meant and which one was met.
 */
async function dragTo(page: Page, source: Locator, target: Locator, title: string): Promise<void> {
  await source.scrollIntoViewIfNeeded();
  const meant = await source.getAttribute("data-id");
  if (!meant) throw new Error(`drag: "${title}" has no calendar item to grab`);
  const before = await itemIds(target);
  const to = await target.boundingBox();
  // Read the place of the item last, right before the press.
  const from = await source.boundingBox();
  if (!from || !to) throw new Error(`drag: "${title}" or its target is not on the screen`);
  const x = from.x + Math.min(30, from.width / 2);
  const y = from.y + 10;
  const met = await page.evaluate(
    ([px, py]) =>
      document
        .elementFromPoint(px as number, py as number)
        ?.closest('[data-testid="cal-item"]')
        ?.getAttribute("data-id") ?? null,
    [x, y],
  );
  if (met !== meant) {
    throw new Error(
      `drag: the pointer at (${Math.round(x)}, ${Math.round(y)}) is over ${met === null ? "no work order" : `work order ${met}`}, ` +
        `not "${title}" (${meant}) — the list moved under it`,
    );
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 2 });
  const ghost = page.locator(".cal-ghost");
  await expect(ghost).toBeVisible();
  const carried = (await ghost.textContent()) ?? "";
  if (!carried.includes(title)) {
    // Let go over the place it was lifted from (no change), then say what was lifted.
    await page.mouse.move(x, y, { steps: 2 });
    await page.mouse.up();
    throw new Error(`drag: the pointer lifted "${carried}", not "${title}" (${meant})`);
  }
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 60), { steps: 8 });
  await page.mouse.up();
  // The item that moved must be the one meant.
  const arrived = target.locator(`${CAL_ITEM}[data-id="${meant}"]`);
  try {
    await expect(arrived).toBeVisible({ timeout: 10_000 });
  } catch {
    const now = await itemIds(target);
    const others = now.filter((id) => !before.includes(id));
    throw new Error(
      `drag: "${title}" (${meant}) did not arrive in the target; ` +
        (others.length > 0 ? `work orders ${others.join(", ")} did` : "no work order did"),
    );
  }
}

function enDate(day: string): string {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(
    new Date(`${day}T12:00:00Z`),
  );
}

test.beforeEach(() => {
  serverOnly();
});

test("a technician drags a work order from the tray to Tuesday, then to Thursday; Move… at 390 px", async ({
  page,
  browser,
}) => {
  test.slow();
  const tom = await personWithInvite(page, `Tom ${RUN} cal`, "technician");
  const title = `E2E ${RUN} gearbox oil`;
  const id = await workOrder(page, title, tom.person_id);

  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const tech = await context.newPage();
  await signInWith(tech, tom.code);
  await tech.setViewportSize({ width: 1440, height: 1000 });
  await tech.goto("/calendar");
  await expect(tech.getByRole("heading", { level: 1 })).toHaveText("Calendar", { timeout: 20_000 });
  // Next week: nothing there is overdue, so every item shows once.
  await tech.getByTestId("cal-next").click();
  const days = await tech
    .getByTestId("cal-day")
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-day") ?? ""));
  expect(days).toHaveLength(7);
  const [, tue, , thu, fri] = days as [string, string, string, string, string];
  const column = (day: string) => tech.locator(`[data-testid="cal-day"][data-day="${day}"]`);
  const item = (scope: Locator) => scope.locator(`[data-testid="cal-item"][data-id="${id}"]`);

  const tray = tech.getByTestId("cal-tray");
  await expect(item(tray)).toBeVisible({ timeout: 20_000 });
  await dragTo(tech, item(tray), column(tue), title);
  await expect(item(column(tue))).toBeVisible();
  await expect(item(tray)).toHaveCount(0);
  await dragTo(tech, item(column(tue)), column(thu), title);
  await expect(item(column(thu))).toBeVisible();
  await expect(item(column(tue))).toHaveCount(0);
  await expect(tech.getByTestId("cal-note")).toContainText("is now due");
  await synced(tech);

  // Its card shows the new due date.
  await item(column(thu)).getByRole("link").click();
  await expect(tech.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(tech.getByTestId("wo-due")).toHaveText(enDate(thu));

  // The phone: the agenda from Thursday, Move… to Friday.
  await tech.setViewportSize({ width: 390, height: 844 });
  await tech.goto(`/calendar?day=${thu}`);
  await expect(tech.getByTestId("cal-agenda")).toBeVisible({ timeout: 20_000 });
  await expect(tech.getByTestId("cal-views")).toHaveCount(0);
  const section = (day: string) => tech.locator(`section[data-day="${day}"]`);
  await expect(item(section(thu))).toBeVisible({ timeout: 20_000 });
  await item(section(thu))
    .getByRole("button", { name: `Move ${title}…` })
    .click();
  const dialog = tech.getByRole("dialog", { name: `Move ${title}` });
  await dialog.getByLabel("Due date").fill(fri);
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(item(section(fri))).toBeVisible();
  await expect(item(section(thu))).toHaveCount(0);
  // the page fits the phone: nothing scrolls sideways
  const overflow = await tech.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await synced(tech);
  await context.close();
});

test("a manager in Team week drops a work order on another person's row", async ({
  page,
  browser,
}) => {
  test.slow();
  // Names that sort first, so both rows stand at the top of the table on any smoke server.
  const ann = await personWithInvite(page, `0 Ann ${RUN}`, "technician");
  const bob = await personWithInvite(page, `0 Bob ${RUN}`, "technician");
  const mia = await personWithInvite(page, `Mia ${RUN} cal`, "manager");
  const title = `E2E ${RUN} conveyor belt`;
  const id = await workOrder(page, title, ann.person_id);

  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const manager = await context.newPage();
  await signInWith(manager, mia.code);
  await manager.setViewportSize({ width: 1440, height: 1000 });
  await manager.goto("/calendar?view=team");
  await expect(manager.getByTestId("cal-team")).toBeVisible({ timeout: 20_000 });
  await manager.getByTestId("cal-next").click();
  const cell = (person: string, day: string) =>
    manager.locator(`[data-testid="cal-team-cell"][data-person="${person}"][data-day="${day}"]`);
  const item = (scope: Locator) => scope.locator(`[data-testid="cal-item"][data-id="${id}"]`);
  const days = await manager
    .locator(
      `[data-testid="cal-team-row"][data-person="${ann.person_id}"] [data-testid="cal-team-cell"]`,
    )
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-day") ?? ""));
  const wed = days[2] as string;

  // From the tray onto Ann's Wednesday: the due date only (she has it already).
  const tray = manager.getByTestId("cal-tray");
  await expect(item(tray)).toBeVisible({ timeout: 20_000 });
  await dragTo(manager, item(tray), cell(ann.person_id, wed), title);
  await expect(item(cell(ann.person_id, wed))).toBeVisible();
  // Ann's row → Bob's row on the same day: the assignee changes.
  await dragTo(manager, item(cell(ann.person_id, wed)), cell(bob.person_id, wed), title);
  await expect(item(cell(bob.person_id, wed))).toBeVisible();
  await expect(item(cell(ann.person_id, wed))).toHaveCount(0);
  await synced(manager);

  const listed = await page.request.get(`/api/admin/work-orders?assignee_id=${bob.person_id}`, {
    headers: auth(),
  });
  expect(listed.status()).toBe(200);
  expect(JSON.stringify(await listed.json())).toContain(id);
  await context.close();
});

test("an operator has no Calendar in the menu and the route is refused", async ({
  page,
  browser,
}) => {
  const olga = await personWithInvite(page, `Olga ${RUN} cal`, "operator");
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const operator = await context.newPage();
  await signInWith(operator, olga.code);
  await operator.setViewportSize({ width: 1440, height: 900 });
  const nav = operator.getByRole("navigation", { name: "Main navigation" });
  await expect(nav.getByRole("link", { name: "Home" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Report a problem" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Calendar" })).toHaveCount(0);
  await operator.goto("/calendar");
  await expect(operator.getByText("Technicians and up use the calendar")).toBeVisible({
    timeout: 20_000,
  });
  await expect(operator.getByTestId("cal-week")).toHaveCount(0);
  await context.close();
});
