// A corrective work order on a failed pass/fail item (contracts §48), against the real server as
// the smoke admin: a weekly schedule with two pass/fail items, one of them asking for a work order
// on Fail → the generator's work order → Fail on that item: the row says a corrective work order
// will be created, the server writes it (titled "Failed: <item> — <asset>", linked by
// `source_work_order_id`) and a comment on the PM work order, and the row links it; a Fail on the
// other item and a Pass afterwards change nothing.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

async function createAsset(page: Page, name: string): Promise<string> {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await expect(page).toHaveURL(/\/assets\/[0-9A-Z]{26}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  return page.url().split("/").pop() ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("a Fail on a pass/fail item with the flag: the server writes the corrective work order, the row links it; the other item and a Pass change nothing", async ({
  page,
}) => {
  test.slow();
  await signIn(page);
  const run = Date.now().toString(36);
  const title = `Guards check ${run}`;
  const assetName = `Sealer ${run}`;
  const assetId = await createAsset(page, assetName);

  // the schedule: two pass/fail items, the first with the switch on
  await page.goto("/pm/new");
  const form = page.getByRole("form", { name: "PM schedule" });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel(/^Asset/).selectOption(assetId);
  await form.getByLabel("Every").fill("1");
  await form.getByLabel("Unit").selectOption("week");
  await form.getByLabel("First due date").fill(day(2));
  const editor = form.getByTestId("pm-checklist-editor");
  await editor.getByRole("button", { name: "Add pass/fail item" }).click();
  await editor.getByLabel("Item 1", { exact: true }).fill("Guards closed");
  await editor.getByLabel("Item 1 creates a work order when it fails").check();
  await editor.getByRole("button", { name: "Add pass/fail item" }).click();
  await editor.getByLabel("Item 2", { exact: true }).fill("Cables undamaged");
  await expect(editor.getByLabel("Item 2 creates a work order when it fails")).not.toBeChecked();
  await form.getByRole("button", { name: "Create schedule" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  // the editor reads the flag back from the saved schedule
  await expect(
    page.getByTestId("pm-checklist-editor").getByLabel("Item 1 creates a work order when it fails"),
  ).toBeChecked();

  // the generator's work order
  const history = page.getByTestId("pm-history");
  await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
  await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  const pmNumber = (await history.getByRole("link").textContent()) ?? "";
  await history.getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const checklist = page.getByTestId("wo-checklist");
  await expect(checklist.getByTestId("wo-checklist-item")).toHaveCount(2);
  const guards = checklist.getByTestId("wo-checklist-item").nth(0);
  const cables = checklist.getByTestId("wo-checklist-item").nth(1);

  // a Fail on the item without the switch: nothing follows
  await cables.getByRole("button", { name: "Fail" }).click();
  await expect(cables).toHaveAttribute("data-answer", "fail");
  await expect(cables.getByTestId("wo-checklist-corrective")).toHaveCount(0);

  // the Fail: the note under the row, then the link once the server's corrective has synced back
  await guards.getByRole("button", { name: "Fail" }).click();
  await expect(guards).toHaveAttribute("data-answer", "fail");
  const note = guards.getByTestId("wo-checklist-corrective");
  await expect(note).toHaveCount(1);
  await expect(note).toHaveAttribute("data-state", "created", { timeout: 30_000 });
  await expect(note).toHaveText(/^Corrective work order WO-\d+$/);
  const correctiveNumber = /WO-\d+/.exec((await note.textContent()) ?? "")?.[0] ?? "";
  expect(correctiveNumber).not.toBe("");
  expect(correctiveNumber).not.toBe(pmNumber);
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.locator("[data-kind=comment]")).toHaveCount(1);
  await expect(timeline.locator("[data-kind=comment]").first()).toContainText(
    `Failed → ${correctiveNumber} (Guards closed)`,
  );
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // the corrective: its title names the item and the asset, it links back to the PM work order
  await note.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Failed: Guards closed — ${assetName}`,
  );
  await expect(page.getByTestId("wo-source").getByRole("link")).toHaveText(pmNumber);
  await page.getByTestId("wo-source").getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);

  // a Pass afterwards: the note goes, nothing else is created
  const guardsAgain = page.getByTestId("wo-checklist").getByTestId("wo-checklist-item").nth(0);
  await expect(guardsAgain.getByTestId("wo-checklist-corrective")).toHaveAttribute(
    "data-state",
    "created",
  );
  await guardsAgain.getByRole("button", { name: "Pass" }).click();
  await expect(guardsAgain).toHaveAttribute("data-answer", "pass");
  await expect(guardsAgain.getByTestId("wo-checklist-corrective")).toHaveCount(0);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("wo-timeline").locator("[data-kind=comment]")).toHaveCount(1);
});
