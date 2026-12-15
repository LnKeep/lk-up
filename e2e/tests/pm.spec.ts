// Simple calendar PM (plan 3.3 items 6–7, 4.2; contracts §24), against the real server as the smoke
// admin: a weekly schedule with three days of lead whose first date is two days away → the server's
// generator commits the work order right after the schedule reaches it, with the checklist; the
// answers written on the work order page reach the server (a reload reads them back). A floating
// schedule moves its next due date to the day its work order was done plus the interval.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

async function createSchedule(
  page: Page,
  opts: { title: string; start: string; mode: "fixed" | "floating"; items: string[] },
): Promise<string> {
  await page.goto("/pm");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Preventive maintenance", {
    timeout: 20_000,
  });
  await page.getByRole("link", { name: "New schedule" }).first().click();
  await expect(page).toHaveURL(/\/pm\/new$/);
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(opts.title);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("Schedule type").selectOption(opts.mode);
  await form.getByLabel("First due date").fill(opts.start);
  await expect(form.getByLabel("Lead time, days")).toHaveValue("3");
  const editor = form.getByTestId("pm-checklist-editor");
  for (const [i, label] of opts.items.entries()) {
    const kind = i === opts.items.length - 1 && opts.items.length > 1 ? "text" : "pass/fail";
    await editor.getByRole("button", { name: `Add ${kind} item` }).click();
    await editor.getByLabel(`Item ${i + 1}`, { exact: true }).fill(label);
  }
  await expect(form.getByTestId("pm-preview").getByRole("listitem")).toHaveCount(5);
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(opts.title);
  const match = /\/pm\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(page.url());
  expect(match, `the page of the new schedule, got ${page.url()}`).not.toBeNull();
  return match?.[1] ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("a weekly schedule with lead 3 days: the work order appears with the checklist; answers sync", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const title = `Guard check ${Date.now().toString(36)}`;
  const start = day(2);
  await createSchedule(page, {
    title,
    start,
    mode: "fixed",
    items: ["Guard interlock stops the line", "Chain slack, mm"],
  });

  // the server generates the work order at once (its window opened a day ago) and moves the
  // calendar a week on; the page follows through the sync channel
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await expect(history.locator("[data-date]")).toHaveAttribute("data-date", start);
  await expect(page.getByTestId("pm-next-due")).toHaveAttribute("data-date", day(9));

  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(page.getByText("Preventive", { exact: true })).toBeVisible();
  await expect(page.getByTestId("wo-schedule").getByRole("link")).toHaveText(title);
  const checklist = page.getByTestId("wo-checklist");
  await expect(checklist.getByTestId("wo-checklist-item")).toHaveCount(2);
  await expect(checklist.getByTestId("wo-checklist-progress")).toHaveText("0 of 2 answered");

  const first = checklist.getByTestId("wo-checklist-item").nth(0);
  await first.getByRole("button", { name: "Pass" }).click();
  await expect(first).toHaveAttribute("data-answer", "pass");
  const second = checklist.getByTestId("wo-checklist-item").nth(1);
  await second.getByLabel("Answer to Chain slack, mm").fill("12");
  await second.getByRole("button", { name: "Save" }).click();
  await expect(second).toHaveAttribute("data-answer", "text");
  await expect(checklist.getByTestId("wo-checklist-progress")).toHaveText("2 of 2 answered");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // what the server holds: a fresh load reads the confirmed replica
  await page.reload();
  await expect(page.getByTestId("wo-checklist-progress")).toHaveText("2 of 2 answered", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("wo-checklist-item").nth(0)).toHaveAttribute("data-answer", "pass");
  await expect(page.getByLabel("Answer to Chain slack, mm")).toHaveValue("12");
});

test("a floating schedule moves to the day its work order was done plus a week", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const title = `Belt tension ${Date.now().toString(36)}`;
  const start = day(1);
  const id = await createSchedule(page, {
    title,
    start,
    mode: "floating",
    items: ["Belt tension within the marks"],
  });
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  // floating: the next date waits for the work order
  await expect(page.getByTestId("pm-next-due")).toHaveAttribute("data-date", start);

  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const bar = page.getByTestId("wo-actions");
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await bar.getByRole("button", { name: "Done" }).click();
  // Done warns about the unanswered item but does not block
  await expect(bar.getByTestId("wo-done-unanswered")).toHaveText(
    "1 checklist item has no answer. You can still finish the work order.",
  );
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  await page.goto(`/pm/${id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(page.getByTestId("pm-next-due")).toHaveAttribute("data-date", day(7), {
    timeout: 30_000,
  });
  // no second work order: the next one's window opens in four days
  await expect(page.getByTestId("pm-history").getByRole("link")).toHaveCount(1);
});
