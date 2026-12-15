// Contracts §56 on the demo plant (the pilot server, `LKUP_DEMO=1`; the `list-filters` project of
// playwright.config.ts): a manager filters the work orders — Open + High priority + a machine
// with the part under it — and sorts them by due date; the URL carries it and a reload keeps
// it; they save the view "Line 2 urgent"; a second browser signed in as the same manager sees the
// view after its sync and applies it; Export CSV holds exactly the filtered rows; a technician
// never receives the manager's view. The run brings its own machine and work orders (tagged), so
// the demo plant's hundreds of work orders around them never change the counts.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, usePilot } from "./pilot/pilot.ts";
import { hooks, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now, patch, workOrder } from "./sync/world.ts";

const pilot = usePilot("LS");
const DAY = 86_400_000;

function titles(page: Page) {
  return page
    .getByRole("table", { name: "Work orders" })
    .locator("tbody tr")
    .locator(".wo-list__title");
}

test("a manager's filtered, sorted list lives in the URL and a saved view follows them, never a technician", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const technicianId = await createPerson(p, `Technician ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);

  // A machine on the demo plant's site with its filler head, and five work orders around them.
  const filler = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Line 2 filler ${p.tag}`, `${p.tag}-F`, { kind: "machine" }),
  });
  const head = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Filler head ${p.tag}`, `${p.tag}-FH`, {
      kind: "sub_assembly",
      parent_id: filler.entity_id,
    }),
  });
  const t = now();
  const wo = (title: string, extra: Parameters<typeof workOrder>[0]) =>
    seeder.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ ...extra, title: `${title} ${p.tag}` }),
    });
  const onHead = await wo("Head seal leaks", {
    site_id: p.site_id,
    priority: "high",
    asset_id: head.entity_id,
    due_at: t + 3 * DAY,
  });
  await wo("Filler guard loose", {
    site_id: p.site_id,
    priority: "high",
    asset_id: filler.entity_id,
    due_at: t + DAY,
  });
  await wo("Head nozzle worn", { site_id: p.site_id, priority: "low", asset_id: head.entity_id });
  const started = await wo("Filler motor hot", {
    site_id: p.site_id,
    priority: "high",
    asset_id: filler.entity_id,
  });
  await seeder.write({
    entity: "work_order",
    entity_id: started.entity_id,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await wo("Elsewhere", { site_id: p.site_id, priority: "high" });
  const pushed = await seeder.syncOnce();
  expect(pushed.push?.rejected ?? [], "the scenario's ops were refused").toEqual([]);

  // ----- the manager's desktop browser: filter, sort, the URL, a reload -----
  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  await page.goto("/work-orders");
  await waitForRecord(page, "work_order", onHead.entity_id);
  await page.getByTestId("filter-button").click();
  const filters = page.getByRole("dialog", { name: "Filters" });
  await filters.getByRole("checkbox", { name: "Open", exact: true }).check();
  await filters.getByRole("checkbox", { name: "High", exact: true }).check();
  await filters.getByLabel("Asset").selectOption(filler.entity_id);
  await filters.getByRole("button", { name: "Done" }).click();
  await page.getByRole("columnheader", { name: /^Due/ }).getByRole("button").click();
  const expectedSearch = `?status=open&priority=high&asset=${filler.entity_id}&sort=due`;
  await expect(page).toHaveURL(`/work-orders${expectedSearch}`);
  const expected = [`Filler guard loose ${p.tag}`, `Head seal leaks ${p.tag}`];
  await expect(titles(page)).toHaveText(expected);
  await expect(page.getByTestId("wo-count")).toHaveText("2 work orders");
  await expect(page.getByRole("columnheader", { name: /^Due/ })).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  await page.reload();
  await expect(page).toHaveURL(`/work-orders${expectedSearch}`, { timeout: 20_000 });
  await expect(titles(page)).toHaveText(expected, { timeout: 20_000 });
  await expect(page.getByTestId("asset-filter")).toContainText(`${p.tag}-F · Line 2 filler`);

  // ----- Export CSV: the filtered rows, all of them -----
  const download = page.waitForEvent("download");
  await page.getByTestId("export-csv").click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^lkup-work-orders-\d{4}-\d\d-\d\d\.csv$/);
  const bytes = readFileSync(await file.path());
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const lines = bytes.toString("utf8").slice(1).split("\r\n").filter(Boolean);
  const count = Number((await page.getByTestId("wo-count").textContent())?.split(" ")[0]);
  expect(lines.length - 1).toBe(count);
  expect(lines[0]?.startsWith("Number,Title,Status,Priority")).toBe(true);
  expect(lines.slice(1).map((l) => l.split(",")[1])).toEqual(expected);

  // ----- save the view -----
  await page.getByRole("button", { name: "Views" }).click();
  await page.getByRole("button", { name: "Save view…" }).click();
  const dialog = page.getByTestId("view-dialog");
  await dialog.getByLabel("Name", { exact: true }).fill("Line 2 urgent");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("active-view")).toHaveText("Line 2 urgent");
  await waitForConfirmed(page);

  // ----- a second browser of the same manager sees it after its sync -----
  const laptop = await browserFor(browser, p, managerId);
  await laptop.page.goto("/work-orders");
  await waitForRecord(laptop.page, "work_order", onHead.entity_id);
  await expect
    .poll(
      async () => {
        await hooks(laptop.page).syncNow();
        await laptop.page.getByRole("button", { name: "Views" }).click();
        const found = await laptop.page
          .getByTestId("saved-views")
          .getByRole("button", { name: "Line 2 urgent", exact: true })
          .count();
        if (found === 0) await laptop.page.keyboard.press("Escape");
        return found;
      },
      { timeout: 30_000, message: "the saved view never reached the second browser" },
    )
    .toBe(1);
  await laptop.page
    .getByTestId("saved-views")
    .getByRole("button", { name: "Line 2 urgent", exact: true })
    .click();
  await expect(laptop.page).toHaveURL(`/work-orders${expectedSearch}`);
  await expect(titles(laptop.page)).toHaveText(expected);

  // ----- a technician never receives it -----
  const views = (await seeder.bootstrap()).states.filter((s) => s.entity === "saved_view");
  expect(views.map((v) => (v.cls === "editable" ? v.fields.name : null))).toEqual([
    "Line 2 urgent",
  ]);
  const viewId = views[0]?.entity_id ?? "";
  const techNode = await nodeFor(p, technicianId, `Technician ${p.tag} phone`);
  expect((await techNode.bootstrap()).states.filter((s) => s.entity === "saved_view")).toEqual([]);
  const tech = await browserFor(browser, p, technicianId);
  await tech.page.goto("/work-orders");
  await waitForRecord(tech.page, "work_order", onHead.entity_id);
  expect(await hooks(tech.page).get("saved_view", viewId)).toBeNull();
  await tech.page.getByRole("button", { name: "Views" }).click();
  const techViews = tech.page.getByRole("dialog", { name: "Views" });
  await expect(techViews.getByText("Save the filters you use often")).toBeVisible();
  await expect(techViews.getByRole("button", { name: "Line 2 urgent", exact: true })).toHaveCount(
    0,
  );

  for (const b of [desk, laptop, tech]) await b.context.close();
});
