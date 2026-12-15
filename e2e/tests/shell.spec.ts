import { expect, type Page, test } from "@playwright/test";
import { chooseLanguage, isPreview, signIn } from "./helpers.ts";

/** The desktop rail at `width`: the full brand whole and clear of the actions, nothing off-screen. */
async function expectRailFits(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  const m = await page.evaluate(() => {
    const shown = (el: Element) => getComputedStyle(el).display !== "none";
    const brand = document.querySelector(".ui-shell__brand");
    const shownActions = [...(document.querySelector(".ui-shell__actions")?.children ?? [])].filter(
      shown,
    );
    const actions = shownActions.map((el) => el.getBoundingClientRect());
    // an action squeezed below its content (the language switch at 1280 before the fix)
    const squeezed = shownActions
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className);
    return {
      brandRight: brand?.getBoundingClientRect().right ?? 0,
      brandCut: brand ? brand.scrollWidth > brand.clientWidth : true,
      squeezed,
      actionsLeft: Math.min(...actions.map((r) => r.left)),
      actionsRight: Math.max(...actions.map((r) => r.right)),
      search: document.querySelector(".header-search")?.getBoundingClientRect().width ?? 0,
      viewport: document.documentElement.clientWidth,
    };
  });
  const at = `at ${width}px`;
  expect(m.brandCut, `the brand is cut ${at}`).toBe(false);
  expect(m.brandRight, `the brand runs into the actions ${at}`).toBeLessThanOrEqual(m.actionsLeft);
  expect(m.actionsRight, `the actions leave the screen ${at}`).toBeLessThanOrEqual(m.viewport);
  expect(m.squeezed, `actions squeezed ${at}`).toEqual([]);
  expect(m.search, `the search field is squeezed ${at}`).toBeGreaterThanOrEqual(120);
}

// The shell needs a session (plan 5.8): without one every screen shows /sign-in.
test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("shell renders with the app title", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("LineKeeper Up");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dashboard");
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  await expect(page.getByRole("contentinfo")).toBeVisible();
});

test("navigation to /assets shows its header", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Assets" })
    .click();
  await expect(page).toHaveURL(/\/assets$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assets");

  // Deep link works too (SPA fallback on the server / preview).
  await page.goto("/assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assets", { timeout: 20_000 });
});

test("unknown address shows the 404 page", async ({ page }) => {
  await page.goto("/no-such-page");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found", {
    timeout: 20_000,
  });
});

test("desktop: sidebar carries primary and secondary links, no tab bar", async ({ page }) => {
  await page.goto("/");
  const primary = page.getByRole("navigation", { name: "Main navigation" });
  await expect(primary).toBeVisible();
  // docs/DESIGN_NAV.md (decided 2026-09-26): every screen for every role, in the role's order —
  // the administrator's bar (Home, Work orders, Scan, Requests) with the Calendar right after
  // Work orders (contracts §63), then Assets, Documents, Parts, Tools (contracts §106), Procedures
  // (contracts §53), PM, Reports (contracts §42), People, Report a problem.
  await expect(primary.getByRole("link")).toHaveText([
    "Home",
    "Work orders",
    "Calendar",
    "Scan",
    "Requests",
    "Assets",
    "Documents",
    "Parts",
    "Tools",
    "Procedures",
    "PM",
    "Reports",
    "People",
    "Report a problem",
  ]);
  // The desktop header carries the search field (contracts §42).
  await expect(page.getByRole("searchbox", { name: "Find anything" })).toBeVisible();
  const secondary = page.getByRole("navigation", { name: "More options" });
  await expect(secondary).toBeVisible();
  await expect(secondary.getByRole("link", { name: "Settings" })).toBeVisible();
  // Contracts §182.5: the bell is in the rail (not in the sidebar), the person's menu at its end.
  await expect(secondary.getByRole("link", { name: /Notifications/ })).toHaveCount(0);
  await expect(page.getByTestId("rail-bell")).toBeVisible();
  await expect(page.getByTestId("avatar-menu")).toBeVisible();
  await expect(page.getByTestId("rail-search")).toBeHidden();
  await expect(page.getByRole("button", { name: "More" })).toHaveCount(0);
});

test("desktop: the rail carries the unsynced link, the bell and the avatar menu beside the whole brand; Sign out and the languages are in the menu", async ({
  page,
  context,
}) => {
  test.skip(isPreview, "needs the real server (/api/*) to queue and send a change");
  await page.goto("/");
  // The rail appears once the local database is open (under load that is longer than the default
  // 5 s), and a missing badge proves nothing before it: wait for the rail first.
  await expect(page.getByTestId("avatar-menu")).toBeVisible({ timeout: 20_000 });
  // Sign out and the languages left the rail (contracts §182.5): the menu holds them
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Español" })).toHaveCount(0);
  // synced: no badge
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("link", { name: "LineKeeper Up" })).toContainText("by LineKeeper");

  // Spanish is loaded on first use: once now, while online, so the switch works offline below.
  await chooseLanguage(page, "Español");
  await page.getByTestId("avatar-menu").click();
  await expect(page.getByTestId("avatar-sign-out")).toHaveText("Cerrar sesión");
  await page.keyboard.press("Escape");
  await chooseLanguage(page, "English");
  await page.getByTestId("avatar-menu").click();
  await expect(page.getByTestId("avatar-sign-out")).toHaveText("Sign out");
  await page.keyboard.press("Escape");
  await page.goto("/requests/new");
  const report = page.getByRole("form", { name: "Report a problem" });
  await expect(report.getByLabel("What is wrong?")).toBeEnabled();
  await context.setOffline(true);
  try {
    await report.getByLabel("What is wrong?").fill(`E2E ${Date.now().toString(36)} rail check`);
    await report.getByRole("button", { name: "Send report" }).click();
    await page.waitForURL(/\/requests\/[0-9A-HJKMNP-TV-Z]{26}$/);
    // phone test 0.13.0, finding 7: the badge is its own link, with its word on a wide screen
    const badge = page.getByRole("link", { name: /^\d+ changes? waiting to sync$/ });
    await expect(badge).toBeVisible();
    await expect(badge).toContainText("unsynced");
    await expect(badge).toHaveAttribute("href", "/sync");
    for (const width of [1280, 1024, 900]) await expectRailFits(page, width);
    await page.setViewportSize({ width: 1280, height: 800 });
    await chooseLanguage(page, "Español");
    await expect(page.getByTestId("unsynced-badge")).toContainText("sin sincronizar");
    for (const width of [1280, 1024, 900]) await expectRailFits(page, width);
    await chooseLanguage(page, "English");
  } finally {
    await context.setOffline(false);
  }
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
});

// Contracts §188.5: a record or a form holds to 1 100 px of text — 1 156 px with its gutters — and
// stays on the left beside the sidebar; a list takes the whole content width (1 280 px).
test("desktop: a work order is at most 1 100 px of text wide, the list is wider; both start at the sidebar", async ({
  page,
}) => {
  test.skip(isPreview, "needs the real server (/api/*) to make a work order");
  await page.setViewportSize({ width: 1600, height: 900 });
  const content = () =>
    page.locator(".ui-shell__content").evaluate((el) => {
      const box = el.getBoundingClientRect();
      const main = document.querySelector(".ui-shell__main")?.getBoundingClientRect();
      return { width: box.width, offset: box.left - (main?.left ?? 0) };
    });

  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });
  const list = await content();

  await page.goto("/work-orders/new");
  const form = page.getByRole("form", { name: "Work order" });
  await form.getByLabel("Title").fill(`E2E ${Date.now().toString(36)} page width`);
  await form.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(page.getByTestId("work-order")).toBeVisible({ timeout: 20_000 });
  const record = await content();

  expect(record.width, "the record is wider than 1 100 px of text").toBeLessThanOrEqual(1156);
  expect(list.width, "the list is not wider than the record").toBeGreaterThan(record.width);
  expect(record.offset, "the record stays at the sidebar").toBeLessThanOrEqual(1);
  expect(list.offset, "the list starts at the sidebar").toBeLessThanOrEqual(1);
});
