// Shifts (contracts §88) against the real server: a manager adds a shift of 06:00–14:00 Monday to
// Thursday in Settings → Shifts and puts a technician on the roster from this week's Monday; the
// calendar's Team week shows the technician at «0 h of 32 h» with Friday to Sunday greyed as days
// off, and «Group by shift» puts the row under the shift; a round-the-clock shift with the
// manager on it puts the manager under «Who is on now» on Home.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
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

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** A shift through the form: name, start, end and the days it starts on. */
async function addShift(
  page: Page,
  name: string,
  starts: string,
  ends: string,
  days: number[],
): Promise<void> {
  await page.getByTestId("shift-new").click();
  const form = page.getByTestId("shift-form");
  await form.getByTestId("shift-name").fill(name);
  await form.getByTestId("shift-starts").fill(starts);
  await form.getByTestId("shift-ends").fill(ends);
  for (const d of [1, 2, 3, 4, 5, 6, 7]) {
    await form.getByTestId(`shift-day-${d}`).setChecked(days.includes(d));
  }
  await form.getByTestId("shift-save").click();
  await expect(page.getByTestId("shift-form")).toHaveCount(0);
  await expect(page.getByTestId("shift-name-cell").filter({ hasText: name })).toBeVisible();
}

/** A roster line through the form. */
async function addToRoster(
  page: Page,
  shiftLabel: string,
  personId: string,
  from: string,
): Promise<void> {
  await page.getByTestId("roster-add").click();
  const form = page.getByTestId("roster-form");
  await form.getByTestId("roster-shift-pick").selectOption({ label: shiftLabel });
  await form.getByTestId("roster-person-pick").selectOption(personId);
  await form.getByTestId("roster-from").fill(from);
  await form.getByTestId("roster-save").click();
  await expect(page.getByTestId("roster-form")).toHaveCount(0);
}

test.beforeEach(() => {
  serverOnly();
});

test("a shift and a roster line: Team week at the shift's hours with days off, grouped by shift; Who is on now", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  // A name that sorts first, so the row stands near the top of Team week on any smoke server.
  const tom = await personWithInvite(page, `0 Tom ${RUN} shf`, "technician");
  const mia = await personWithInvite(page, `0 Mia ${RUN} shf`, "manager");

  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const manager = await context.newPage();
  await signInWith(manager, mia.code);
  await manager.setViewportSize({ width: 1440, height: 1000 });

  // This week's Monday, as the calendar's Team week shows it.
  await manager.goto("/calendar?view=team");
  await expect(manager.getByTestId("cal-team")).toBeVisible({ timeout: 20_000 });
  const days = await manager
    .locator(`[data-testid="cal-team-cell"][data-person="${tom.person_id}"]`)
    .evaluateAll((cells) => cells.map((c) => c.getAttribute("data-day") ?? ""));
  expect(days).toHaveLength(7);
  const monday = days[0] ?? "";

  // Settings → Shifts: Early 06:00–14:00 Monday to Thursday; a round-the-clock one every day.
  await manager.goto("/settings/shifts");
  await expect(manager.getByTestId("shifts")).toBeVisible({ timeout: 20_000 });
  const early = `Early ${RUN}`;
  const clock = `Clock ${RUN}`;
  await addShift(manager, early, "06:00", "14:00", [1, 2, 3, 4]);
  await addShift(manager, clock, "00:00", "00:00", [1, 2, 3, 4, 5, 6, 7]);
  await expect(
    manager.getByRole("row").filter({ hasText: clock }).getByTestId("shift-hours"),
  ).toHaveText("00:00–00:00 (next day)");
  await addToRoster(manager, `${early} · 06:00–14:00`, tom.person_id, monday);
  await addToRoster(manager, `${clock} · 00:00–00:00`, mia.person_id, addDays(monday, -1));
  await expect(
    manager.getByTestId("roster-person").filter({ hasText: `0 Tom ${RUN}` }),
  ).toHaveCount(1);
  await synced(manager);

  // Team week: 4 × 8 h, Friday to Sunday days off.
  await manager.goto("/calendar?view=team");
  const row = manager.locator(`[data-testid="cal-team-row"][data-person="${tom.person_id}"]`);
  await expect(row.getByTestId("cal-load-text")).toHaveText("0 h of 32 h", { timeout: 20_000 });
  const off = await row
    .getByTestId("cal-team-cell")
    .evaluateAll((cells) => cells.map((c) => c.getAttribute("data-off")));
  expect(off).toEqual([null, null, null, null, "true", "true", "true"]);

  // Group by shift: Tom under Early.
  await manager.getByTestId("cal-by-shift").check();
  await expect(manager).toHaveURL(/by=shift/);
  const group = manager
    .getByTestId("cal-team-group")
    .filter({ has: manager.getByTestId("cal-team-group-name").filter({ hasText: early }) });
  await expect(
    group.locator(`[data-testid="cal-team-row"][data-person="${tom.person_id}"]`),
  ).toBeVisible();

  // Home: Mia is on the round-the-clock shift now.
  await manager.goto("/");
  const onNow = manager.getByTestId("home-on-shift");
  await expect(onNow).toBeVisible({ timeout: 20_000 });
  await expect(onNow.getByRole("listitem").filter({ hasText: `0 Mia ${RUN}` })).toContainText(
    clock,
  );
  await context.close();
});
