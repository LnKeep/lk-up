// The first checklist answer starts the work order (contracts §60.1), against the real server as
// the smoke admin: a weekly schedule with a pass/fail and a text item → the generator's work order,
// «Open» → Pass on the first item: the status reads «In progress» without pressing Start, the
// Timeline shows «Open → In progress», the action bar offers what follows a start; a second answer
// adds no transition; a reload reads the same from the server.

import { expect, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

test.beforeEach(() => {
  serverOnly();
});

test("an answer on an open work order starts it: «In progress», Timeline «Open → In progress», once", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const title = `Auto start ${Date.now().toString(36)}`;

  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("First due date").fill(day(2));
  const editor = form.getByTestId("pm-checklist-editor");
  await editor.getByRole("button", { name: "Add pass/fail item" }).click();
  await editor.getByLabel("Item 1", { exact: true }).fill("Guard intact");
  await editor.getByRole("button", { name: "Add text item" }).click();
  await editor.getByLabel("Item 2", { exact: true }).fill("Gap, mm");
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);

  // the generator's work order, still open
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(page.getByTestId("wo-status")).toHaveText("Open");
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.locator("[data-kind=transition]")).toHaveCount(0);
  const bar = page.getByTestId("wo-actions");
  await expect(bar.getByRole("button", { name: "Start", exact: true })).toBeVisible();

  // the first answer starts it
  const items = page.getByTestId("wo-checklist").getByTestId("wo-checklist-item");
  await items.nth(0).getByRole("button", { name: "Pass" }).click();
  await expect(items.nth(0)).toHaveAttribute("data-answer", "pass");
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await expect(timeline.locator("[data-kind=transition]")).toHaveCount(1);
  await expect(timeline.locator("[data-kind=transition]")).toContainText("Open → In progress");
  await expect(bar.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Done" })).toBeVisible();

  // a later answer writes only itself
  await items.nth(1).getByLabel("Answer to Gap, mm").fill("2");
  await items.nth(1).getByRole("button", { name: "Save" }).click();
  await expect(items.nth(1)).toHaveAttribute("data-answer", "text");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await expect(timeline.locator("[data-kind=transition]")).toHaveCount(1);

  // what the server holds
  await page.reload();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress", { timeout: 20_000 });
  await expect(page.getByTestId("wo-timeline").locator("[data-kind=transition]")).toHaveText([
    /Open → In progress/,
  ]);
});
