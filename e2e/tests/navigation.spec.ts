// Contracts §182 on the demo plant (the pilot server, `LKUP_DEMO=1`; the `navigation` project of
// playwright.config.ts): a long, filtered Work orders list; a row opens at its top; the phone's
// «‹ Work orders» (a desktop: the browser's Back) brings the list back with its filter and where it
// was scrolled; a desktop's breadcrumb line leads up the tree — a meter's crumbs link to its machine
// and its place. The run brings its own machine, place and 40 orders, tagged, to the demo plant.

import { expect, type Page, test } from "@playwright/test";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  type Pilot,
  usePilot,
} from "./pilot/pilot.ts";
import { now, workOrder } from "./sync/world.ts";

const pilot = usePilot("NAV");
const LIST = "/work-orders?status=open";
const DESKTOP = { viewport: { width: 1280, height: 800 } };

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

/** A long Open list of the run's own: 40 orders, so a 1 500 px scroll never runs out of rows. */
async function seedOpenOrders(p: Pilot, managerId: string): Promise<void> {
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} seeder`);
  for (let i = 0; i < 40; i += 1) {
    await seeder.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: p.site_id, title: `Navigation row ${i} ${p.tag}` }),
    });
  }
  const pushed = await seeder.syncOnce();
  expect(pushed.push?.rejected ?? [], "the seeded orders were refused").toEqual([]);
}

/** Scrolls the list down by about 1 500 px and returns where it stands. */
async function scrollListDown(page: Page): Promise<number> {
  const titles = page.locator(".wo-list__title");
  await expect(titles.nth(20)).toBeAttached({ timeout: 30_000 });
  await page.evaluate(() => window.scrollTo(0, 1500));
  await expect.poll(() => scrollY(page)).toBeGreaterThan(1000);
  return scrollY(page);
}

/** Opens the first row that stands wholly in view, below the rail; returns its link. */
async function openVisibleRow(page: Page): Promise<void> {
  const index = await page.evaluate(() => {
    const links = [...document.querySelectorAll<HTMLElement>(".wo-list__title")];
    return links.findIndex((el) => {
      const r = el.getBoundingClientRect();
      return r.top > 140 && r.bottom < window.innerHeight - 120;
    });
  });
  expect(index, "a work order in view").toBeGreaterThanOrEqual(0);
  await page.locator(".wo-list__title").nth(index).click();
  await expect(page).toHaveURL(/\/work-orders\/[^/?]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

test("phone: a row opens at its top, ‹ Work orders brings the list back with its filter, where it was", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  await seedOpenOrders(p, managerId);
  const { page } = await browserFor(browser, p, managerId, PHONE);
  await page.goto(LIST);
  const before = await scrollListDown(page);

  await openVisibleRow(page);
  await expect
    .poll(() => scrollY(page), { message: "the record opens at its top" })
    .toBeLessThan(100);

  // The page's «⋯» is in the phone's rail, as a bottom sheet above the tab bar (contracts §182.7).
  await page.getByTestId("rail-menu").click();
  const sheet = page.getByTestId("rail-menu-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("record-history")).toBeVisible();
  const box = await sheet.boundingBox();
  expect((box?.y ?? 0) + (box?.height ?? 0), "the sheet stands at the bottom").toBeGreaterThan(800);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  const back = page.getByTestId("rail-back");
  await expect(back).toBeVisible();
  await expect(back).toContainText("Work orders");
  await back.click();
  await expect(page).toHaveURL(new RegExp(`${LIST.replace("?", "\\?")}$`));
  await expect
    .poll(async () => Math.abs((await scrollY(page)) - before), { message: "the list's place" })
    .toBeLessThan(50);
});

test("phone: a screen of the More sheet says ‹ More, and a record's parent is its list", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const p = pilot();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const { page } = await browserFor(browser, p, managerId, PHONE);
  await page.goto("/");
  await expect(page.getByTestId("rail-back")).toHaveCount(0);
  await page.goto("/documents");
  const back = page.getByTestId("rail-back");
  await expect(back).toHaveText("More");
  await back.click();
  await expect(page.getByRole("dialog", { name: "More" })).toBeVisible();
});

test("phone: the pages draw no ← link of their own; an edit form's ‹ is its record, a settings screen's ‹ is Settings (contracts §182.8)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const p = pilot();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} editor`);
  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Edit press ${p.tag}`, `${p.tag}-EDIT`, { kind: "machine" }),
  });
  const pushed = await seeder.syncOnce();
  expect(pushed.push?.rejected ?? [], "the scenario's ops were refused").toEqual([]);

  const { page } = await browserFor(browser, p, managerId, PHONE);
  await page.goto(`/assets/${press.entity_id}/edit`);
  const back = page.getByTestId("rail-back");
  await expect(back).toContainText(`Edit press ${p.tag}`, { timeout: 20_000 });
  await expect(page.getByRole("link", { name: /^← / })).toHaveCount(0);
  await back.click();
  await expect(page).toHaveURL(new RegExp(`/assets/${press.entity_id}$`));

  // (People is a screen of the More sheet, so its ‹ says More; Shifts is only a settings page.)
  await page.goto("/settings/shifts");
  await expect(page.getByTestId("rail-back")).toHaveText("Settings", { timeout: 20_000 });
  await expect(page.getByRole("link", { name: /^← / })).toHaveCount(0);
});

test("desktop: the same list comes back with the browser's Back; a record's crumbs lead up the tree", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const hall = await seeder.write({
    entity: "location",
    kind: "create",
    payload: { site_id: p.site_id, name: `Hall ${p.tag}` },
  });
  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Press ${p.tag}`, `${p.tag}-PRESS`, {
      kind: "machine",
      location_id: hall.entity_id,
    }),
  });
  const stamp = { created_at: now(), updated_at: now(), site_id: p.site_id };
  const meter = await seeder.write({
    entity: "meter",
    kind: "create",
    payload: {
      ...stamp,
      asset_id: press.entity_id,
      name: `Run hours ${p.tag}`,
      unit: "h",
      kind: "counter",
    },
  });
  const pushed = await seeder.syncOnce();
  expect(pushed.push?.rejected ?? [], "the scenario's ops were refused").toEqual([]);
  await seedOpenOrders(p, managerId);

  const { page } = await browserFor(browser, p, managerId, DESKTOP);
  await page.goto(LIST);
  const before = await scrollListDown(page);
  await openVisibleRow(page);
  await expect.poll(() => scrollY(page)).toBeLessThan(100);
  // No ‹ Parent on a desktop: the crumb line above the title carries the way up.
  await expect(page.getByTestId("rail-back")).toBeHidden();
  const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(crumbs.getByRole("link", { name: "Work orders" })).toBeVisible();
  // …and the header's own «⋯» is a popover under its button, inside the window.
  await page.getByTestId("page-menu").click();
  const popover = page.getByTestId("page-menu-sheet");
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId("record-history")).toBeVisible();
  const at = await popover.boundingBox();
  expect(at?.y ?? 9999, "the popover is under the header").toBeLessThan(400);
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${LIST.replace("?", "\\?")}$`));
  await expect
    .poll(async () => Math.abs((await scrollY(page)) - before), { message: "the list's place" })
    .toBeLessThan(50);

  // A machine's meter: Assets › the place › the machine; the place is a link, and the place's own
  // crumbs go up to Assets. (The machine's own page gives the same chain, §183.)
  await page.goto(`/meters/${meter.entity_id}`);
  const meterCrumbs = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(meterCrumbs.getByRole("link", { name: "Assets" })).toBeVisible({ timeout: 20_000 });
  await expect(meterCrumbs.getByRole("link", { name: `Press ${p.tag}` })).toHaveAttribute(
    "href",
    `/assets/${press.entity_id}`,
  );
  await meterCrumbs.getByRole("link", { name: `Hall ${p.tag}` }).click();
  await expect(page).toHaveURL(new RegExp(`/locations/${hall.entity_id}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Hall ${p.tag}`);
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Assets" }),
  ).toHaveAttribute("href", "/assets");
});
