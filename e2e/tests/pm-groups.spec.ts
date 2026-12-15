// Nested PM (contracts §98), against the real server as the smoke admin: on one asset a weekly
// schedule (first due in five days, its window not open yet) and a monthly one (first due in three
// days, its window open now) that **Absorbs** the weekly. The server's generator makes one work
// order — the monthly, the weekly's checklist appended under a «Weekly lube» heading — and skips
// the weekly's date as if done (its next due a week on, no work order of its own). The PM list
// says «absorbed by Monthly service»; the calendar's forecast leaves out the weekly's date that the
// monthly's next date will take, and keeps the others.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

/** `YYYY-MM-DD` of today + `days` (+ `months`) on this machine's calendar (the site's zone). */
function day(days: number, months = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  if (months !== 0) {
    const want = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + months);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(want, last));
  }
  return d.toLocaleDateString("en-CA");
}

/** Whole days from `a` to `b` (both `YYYY-MM-DD`). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

async function createAsset(page: Page, name: string): Promise<string> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  return page.url().split("/").pop() ?? "";
}

async function createSchedule(
  page: Page,
  opts: {
    title: string;
    assetId: string;
    unit: "week" | "month";
    start: string;
    items: string[];
    absorbs?: string;
  },
): Promise<string> {
  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(opts.title);
  await form.getByLabel(/^Asset/).selectOption(opts.assetId);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption(opts.unit);
  await form.getByLabel("First due date").fill(opts.start);
  await expect(form.getByLabel("Lead time, days")).toHaveValue("3");
  const editor = form.getByTestId("pm-checklist-editor");
  for (const [i, label] of opts.items.entries()) {
    await editor.getByRole("button", { name: "Add pass/fail item" }).click();
    await editor.getByLabel(`Item ${i + 1}`, { exact: true }).fill(label);
  }
  const absorbs = form.getByTestId("pm-absorbs");
  if (opts.absorbs) {
    await expect(absorbs.getByTestId("pm-absorbs-option")).toHaveText([opts.absorbs]);
    await absorbs.getByLabel(opts.absorbs).check();
  } else {
    await expect(absorbs.getByTestId("pm-absorbs-none")).toBeVisible();
  }
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(opts.title);
  const match = /\/pm\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(page.url());
  expect(match, `the page of the new schedule, got ${page.url()}`).not.toBeNull();
  return match?.[1] ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("a monthly schedule absorbs the weekly one: one work order with both checklists, the weekly's date skipped, the forecast without it", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  const weeklyTitle = `Weekly lube ${run}`;
  const monthlyTitle = `Monthly service ${run}`;
  const assetId = await createAsset(page, `Conveyor ${run}`);

  // the weekly first: due in five days, lead 3 — nothing yet
  const weekly = await createSchedule(page, {
    title: weeklyTitle,
    assetId,
    unit: "week",
    start: day(5),
    items: ["Grease the chain"],
  });
  await expect(page.getByText(/None yet/)).toBeVisible();

  // the monthly: due in three days (its window is open), absorbing the weekly
  const monthly = await createSchedule(page, {
    title: monthlyTitle,
    assetId,
    unit: "month",
    start: day(3),
    items: ["Check the gearbox"],
    absorbs: weeklyTitle,
  });
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(monthlyTitle);
  const checklist = page.getByTestId("wo-checklist");
  await expect(checklist.getByTestId("wo-checklist-section")).toHaveText([weeklyTitle]);
  await expect(checklist.getByTestId("wo-checklist-item")).toHaveCount(2);
  await expect(checklist.getByTestId("wo-checklist-item").nth(0)).toContainText(
    "Check the gearbox",
  );
  await expect(checklist.getByTestId("wo-checklist-item").nth(1)).toContainText("Grease the chain");

  // the weekly's date is skipped as if done: no work order, its next due a week on
  await page.goto(`/pm/${weekly}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(weeklyTitle, {
    timeout: 20_000,
  });
  await expect(page.getByTestId("pm-next-due")).toHaveAttribute("data-date", day(12), {
    timeout: 15_000,
  });
  await expect(page.getByText(/None yet/)).toBeVisible();

  // the list: «absorbed by» on the weekly's row only
  await page.goto(`/pm?asset=${assetId}`);
  const rows = page.getByRole("row");
  await expect(rows.filter({ hasText: weeklyTitle }).getByTestId("pm-absorbed-by")).toHaveText(
    `absorbed by ${monthlyTitle}`,
  );
  const monthlyRow = rows.filter({
    has: page.getByRole("link", { name: monthlyTitle, exact: true }),
  });
  await expect(monthlyRow).toHaveCount(1);
  await expect(monthlyRow.getByTestId("pm-absorbed-by")).toHaveCount(0);

  // the forecast: the weekly date within three days of the monthly's next date is left out
  const monthlyNext = day(3, 1);
  const weeklyDates = Array.from({ length: 8 }, (_, k) => day(12 + 7 * k));
  const taken = weeklyDates.filter((d) => Math.abs(daysBetween(monthlyNext, d)) <= 3);
  const kept = weeklyDates.filter((d) => Math.abs(daysBetween(monthlyNext, d)) > 3);
  expect(taken.length).toBeGreaterThan(0);
  const pm = (scheduleId: string, d: string) =>
    page.locator(
      `[data-testid="cal-day"][data-day="${d}"] [data-testid="cal-pm"][data-id="${scheduleId}"]`,
    );
  await page.goto(`/calendar?day=${monthlyNext}`);
  await expect(pm(monthly, monthlyNext)).toHaveCount(1, { timeout: 15_000 });
  for (const d of taken) {
    await page.goto(`/calendar?day=${d}`);
    await expect(page.getByTestId("cal-week")).toBeVisible({ timeout: 20_000 });
    await expect(pm(weekly, d)).toHaveCount(0);
  }
  const shown = kept[0] ?? "";
  await page.goto(`/calendar?day=${shown}`);
  await expect(pm(weekly, shown)).toHaveCount(1, { timeout: 15_000 });
});
