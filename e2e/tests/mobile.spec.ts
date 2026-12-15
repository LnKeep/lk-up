import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import { isPreview, serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { EmulatedNode } from "./sync/node.ts";
import { type SavedNode, Stand } from "./sync/stand.ts";

/**
 * The top rail at `width` (phone test 0.13.0, finding 7): the brand whole and clear of the actions,
 * every action inside the viewport, nothing scrolls sideways.
 */
async function expectRailFits(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 844 });
  const m = await page.evaluate(() => {
    const shown = (el: Element) => getComputedStyle(el).display !== "none";
    const brand = document.querySelector(".ui-shell__brand");
    const name = [...document.querySelectorAll(".brand__name")].find(shown);
    const shownActions = [...(document.querySelector(".ui-shell__actions")?.children ?? [])].filter(
      shown,
    );
    const actions = shownActions.map((el) => el.getBoundingClientRect());
    // «‹ Parent» takes the brand's place below 900 px (contracts §182.3): it keeps clear of the actions
    const back = document.querySelector(".rail-back")?.getBoundingClientRect();
    // an action squeezed below its content (the language switch at 1280 before the fix)
    const squeezed = shownActions
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className);
    return {
      name: name?.textContent ?? "",
      nameRight: name?.getBoundingClientRect().right ?? 0,
      brandCut: brand ? brand.scrollWidth > brand.clientWidth : true,
      squeezed,
      actionsLeft: Math.min(...actions.map((r) => r.left)),
      actionsRight: Math.max(...actions.map((r) => r.right)),
      backRight: back?.right ?? 0,
      viewport: document.documentElement.clientWidth,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  const at = `at ${width}px`;
  expect(m.brandCut, `the brand is cut ${at}`).toBe(false);
  expect(m.nameRight, `the brand runs into the actions ${at}`).toBeLessThanOrEqual(m.actionsLeft);
  expect(m.backRight, `‹ Parent runs into the actions ${at}`).toBeLessThanOrEqual(m.actionsLeft);
  expect(m.actionsRight, `the actions leave the screen ${at}`).toBeLessThanOrEqual(m.viewport);
  expect(m.squeezed, `actions squeezed ${at}`).toEqual([]);
  expect(m.overflow, `the page scrolls sideways ${at}`).toBeLessThanOrEqual(0);
  // Contracts §188.2: the short brand on every phone (below 600), the whole name from there.
  expect(m.name).toBe(width < 600 ? "LK Up" : "LineKeeper Up");
}

/**
 * Contracts §137.5: on a phone the language switch is a row of the More sheet. Opens the sheet,
 * picks the language and closes the sheet with Escape (the sheet's own key).
 */
async function switchLanguage(page: Page, name: "Español" | "English"): Promise<void> {
  await page.locator(".ui-shell__tab-more").click();
  const row = page.getByTestId("sheet-language");
  await expect(row).toBeVisible();
  await row.getByRole("button", { name }).click();
  await expect(row.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  // The sheet's last row says Sign out in the chosen language (contracts §182.6).
  await expect(page.getByTestId("sheet-sign-out")).toHaveText(
    name === "Español" ? "Cerrar sesión" : "Sign out",
  );
  await page.keyboard.press("Escape");
  await expect(row).toBeHidden();
}

test.use({ viewport: { width: 390, height: 844 } });

// The shell needs a session (plan 5.8): without one every screen shows /sign-in.
test.beforeEach(async ({ page }) => {
  await signIn(page);
});

for (const path of ["/", "/work-orders"]) {
  test(`no horizontal overflow at 390px on ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 20_000 });
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.documentElement.clientWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(0);
    expect(overflow.body).toBeLessThanOrEqual(0);
  });
}

// Contracts §124.3: the four figures of the Reliability block wrap to two columns on a phone — four
// across were 25 px wider than the screen (check run 0.17.0, BUG-3) — on the asset card, where a
// stop gives it figures, and on Reports.
async function expectReliabilityFits(page: Page, where: string): Promise<void> {
  const board = page.getByTestId("reliability-figures");
  await expect(board).toBeVisible({ timeout: 20_000 });
  const m = await board.evaluate((el) => ({
    columns: getComputedStyle(el).gridTemplateColumns.split(" ").length,
    cut: [...el.querySelectorAll(".ui-cell")].filter((c) => c.scrollWidth > c.clientWidth).length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  expect(m.columns, `the four figures are in two columns ${where}`).toBe(2);
  expect(m.cut, `a figure is cut ${where}`).toBe(0);
  expect(m.overflow, `the page scrolls sideways ${where}`).toBeLessThanOrEqual(0);
}

test("no horizontal overflow at 390px on an asset page with Reliability figures and on Reports", async ({
  page,
}) => {
  test.skip(isPreview, "needs the real server (/api/*) to make an asset and a stop");
  const name = `E2E ${Date.now().toString(36)} Mobile capper`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(/\/assets\/[0-9A-HJKMNP-TV-Z]{26}$/);
  // A breakdown is a failure: the board has figures, not only «no failures». The sheet preselects
  // «Not specified», which counts nowhere in the figures (contracts §144), so the reason is chosen.
  await openRow(page, "downtime");
  const downtime = page.getByTestId("downtime");
  await downtime.getByRole("button", { name: "Machine stopped" }).click();
  const sheet = page.getByTestId("downtime-sheet");
  await sheet.getByTestId("downtime-reason-select").selectOption({ label: "Breakdown" });
  await sheet.getByRole("button", { name: "Record the stop" }).click();
  await expect(downtime).toHaveAttribute("data-down", "true");
  const reliability = page.getByTestId("asset-reliability");
  await expect(reliability.getByTestId("reliability-failures")).toHaveText("1");
  await expectReliabilityFits(page, "on the asset page");

  await page.goto("/reports");
  await expect(page.getByTestId("report-reliability")).toBeVisible({ timeout: 20_000 });
  await expectReliabilityFits(page, "on Reports");
});

test("phone: the role's tabs with Scan in the middle, and More; the sheet reaches PM", async ({
  page,
}) => {
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "Main navigation" });
  await expect(tabs).toBeVisible();
  // docs/DESIGN_NAV.md (decided 2026-09-26): the administrator's bar.
  await expect(tabs.getByRole("link")).toHaveText(["Home", "Work orders", "Scan", "Requests"]);
  // The raised Scan button stands above the bar, centred on the phone.
  const disc = await tabs
    .getByRole("link", { name: "Scan" })
    .locator(".ui-shell__scan-disc")
    .boundingBox();
  const bar = await tabs.boundingBox();
  expect(disc).not.toBeNull();
  expect(disc?.y ?? 0).toBeLessThan(bar?.y ?? 0);
  expect(Math.abs((disc?.x ?? 0) + (disc?.width ?? 0) / 2 - 195)).toBeLessThan(40);
  // The tab bar sits at the bottom of the viewport.
  const box = await tabs.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThanOrEqual(844 - 2);

  await tabs.getByRole("button", { name: "More" }).click();
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("link", { name: "PM", exact: true }).click();
  await expect(page).toHaveURL(/\/pm$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/PM|Preventive/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("phone: Scan opens the scanner page with the code field", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Scan" })
    .click();
  await expect(page).toHaveURL(/\/scan$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Scan");
  // Where the browser has a barcode detector, the camera dialog opens by itself; a headless
  // browser has no camera, so it says so. Close it and type a code instead.
  const detector = await page.evaluate(
    () => "BarcodeDetector" in window && typeof navigator.mediaDevices?.getUserMedia === "function",
  );
  if (detector) {
    const camera = page.getByTestId("asset-scan-camera");
    await expect(camera).toBeVisible();
    await camera.getByRole("button", { name: "Cancel" }).click();
  }
  const code = page.getByPlaceholder("Code, e.g. A-0042");
  await code.fill("NO-SUCH-CODE");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("NO-SUCH-CODE");
});

test("phone: the unsynced badge is a link to Sync beside the bell; LK Up stays whole at 320–430", async ({
  page,
  context,
}) => {
  test.skip(isPreview, "needs the real server (/api/*) to queue and send a change");
  // Spanish is loaded on first use: once now, while online, so the switch works offline below.
  // Contracts §137.5: on a phone the language switch lives in the More sheet, not in the rail.
  await expect(page.getByRole("button", { name: "Español" })).toBeHidden();
  await switchLanguage(page, "Español");
  await switchLanguage(page, "English");
  // Sign out is a row of the sheet now, not a button of the rail (contracts §182.6).
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("rail-bell")).toBeVisible();
  await expect(page.getByTestId("rail-search")).toBeVisible();
  // A report written offline waits on the device: the badge shows.
  await page.goto("/requests/new");
  const report = page.getByRole("form", { name: "Report a problem" });
  await expect(report.getByLabel("What is wrong?")).toBeEnabled();
  await context.setOffline(true);
  try {
    await report.getByLabel("What is wrong?").fill(`E2E ${Date.now().toString(36)} header check`);
    await report.getByRole("button", { name: "Send report" }).click();
    await page.waitForURL(/\/requests\/[0-9A-HJKMNP-TV-Z]{26}$/);
    const badge = page.getByTestId("unsynced-badge");
    await expect(badge).toBeVisible();
    await expect(page.getByRole("link", { name: /^\d+ changes? waiting to sync$/ })).toBeVisible();
    // The badge stays in the rail on every width (contracts §182.5), beside search and the bell.
    await expect(page.getByTestId("rail-bell")).toBeVisible();
    await expect(badge.locator("xpath=ancestor::*[contains(@class,'ui-shell__rail')]")).toHaveCount(
      1,
    );

    for (const width of [320, 375, 390, 430]) await expectRailFits(page, width);
    await switchLanguage(page, "Español");
    for (const width of [320, 375, 390, 430]) await expectRailFits(page, width);
    await switchLanguage(page, "English");
    await page.setViewportSize({ width: 390, height: 844 });

    // A tap on the badge opens Sync (in-app, so it works offline), not the sign-out dialog.
    await badge.click();
    await expect(page).toHaveURL(/\/sync$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
  // Back online the queue goes out by itself and the badge leaves; the rail still fits.
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
  for (const width of [320, 390]) await expectRailFits(page, width);
});

/**
 * Work orders (one overdue) and an asset, created and synced as the smoke admin's emulated node:
 * the lists below have rows and a bar. Returns the stand to close.
 */
async function seedLists(baseURL: string | undefined, tag: string): Promise<Stand> {
  const saved = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const stand = await Stand.open(baseURL);
  const node = await EmulatedNode.resume(stand, saved, "e2e smoke admin");
  await node.syncOnce();
  const siteId =
    saved.site_ids[0] ??
    node.client.replica
      .states()
      .find((s) => s.entity === "site" && s.cls === "editable" && s.fields.deleted_at == null)
      ?.entity_id;
  if (!siteId) throw new Error("the smoke admin has no site");
  const day = 86_400_000;
  for (const [title, due] of [
    [`Belt slipping ${tag}`, Date.now() - 2 * day],
    [`Oil leak ${tag}`, Date.now() + 3 * day],
    [`Guard loose ${tag}`, null],
  ] as const) {
    await node.write({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: siteId,
        title,
        status: "open",
        priority: "high",
        assignee_id: saved.person_id,
        ...(due === null ? {} : { due_at: due }),
      },
    });
  }
  await node.write({
    entity: "asset",
    kind: "create",
    payload: { site_id: siteId, name: `Press ${tag}`, code: `P-${tag}` },
  });
  const out = await node.syncOnce();
  expect(out.push?.rejected ?? [], "the lists' seed accepted").toEqual([]);
  return stand;
}

// Contracts §186: below 900 px a list is one main button beside the title, search, Filter and ⋯ on
// one line, one row of chips that scrolls sideways, the count as a caption — the first row near
// the top, not under three stacked bars.
test("phone: lists — one button in the header, search, Filter and ⋯ on one line, chips that scroll, the first row high; Assets without Scan", async ({
  page,
  baseURL,
}) => {
  serverOnly();
  const stand = await seedLists(baseURL, Date.now().toString(36));
  try {
    await page.goto("/work-orders");
    await expect(page.getByTestId("filter-bar")).toBeVisible({ timeout: 20_000 });
    // the header: one link, named in full, reading «New»
    const primary = page.getByTestId("header-primary");
    await expect(primary.getByRole("link")).toHaveCount(1);
    await expect(primary.getByRole("link", { name: "New work order" })).toHaveText("New");
    // one line: the tops of the search, Filter and ⋯ are equal
    const search = await page.getByRole("searchbox", { name: "Search" }).boundingBox();
    const filter = await page.getByTestId("filter-button").boundingBox();
    const dots = await page.getByTestId("list-more").boundingBox();
    expect(search && filter && dots).toBeTruthy();
    expect(Math.abs((filter?.y ?? 0) - (search?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((dots?.y ?? 0) - (search?.y ?? 0))).toBeLessThanOrEqual(1);
    // the chips row scrolls sideways, the page does not
    const chips = page.getByTestId("wo-scope");
    await expect(chips.getByRole("button", { name: "Mine" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const sizes = await chips.evaluate((el) => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    expect(sizes.scroll, "the chips overflow their row").toBeGreaterThan(sizes.client);
    expect(sizes.page, "the page scrolls sideways").toBeLessThanOrEqual(0);
    // the count is a caption under the chips
    await expect(page.getByTestId("list-count")).toContainText("work order");
    // the first row sits high (it was at 401 px under the stacked bars)
    const first = await page
      .getByRole("table", { name: "Work orders" })
      .locator("tbody tr")
      .first()
      .boundingBox();
    expect(first?.y ?? 9999).toBeLessThan(340);
    // Overdue is a chip: a tap filters, the URL carries it
    await chips.getByRole("button", { name: /^Overdue/ }).click();
    await expect(page).toHaveURL(/due=overdue/);
    await expect(chips.getByRole("button", { name: /^Overdue/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // A manager's Assets: Add asset alone in the header, no Scan row, Import CSV behind the ⋯
    await page.goto("/assets");
    await expect(page.getByTestId("filter-bar")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("header-primary").getByRole("link")).toHaveCount(1);
    await expect(
      page.getByTestId("header-primary").getByRole("link", { name: "Add asset" }),
    ).toHaveText("Add");
    await expect(page.getByTestId("asset-scan")).toHaveCount(0);
    await page.getByTestId("list-more").click();
    const sheet = page.getByTestId("list-more-sheet");
    await expect(sheet.getByRole("button", { name: "Import CSV" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Add location" })).toBeVisible();
  } finally {
    await stand.close();
  }
});

// Contracts §188.3: at 768 × 1024 (an iPad upright, a phone sideways, half a Mac screen) the frame is
// the phone's — the tab bar, no sidebar — and so is the content, wider: no table header and no
// sideways scroll, every row two lines, the phone's header without its description, the compact bar.
test("tablet: 768 px is the phone's frame and the phone's content — the tab bar, two-line rows, no description, the compact bar", async ({
  page,
  baseURL,
}) => {
  serverOnly();
  const stand = await seedLists(baseURL, Date.now().toString(36));
  try {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/work-orders");
    await expect(page.getByTestId("filter-bar")).toBeVisible({ timeout: 20_000 });
    // the frame: the tab bar is there, the sidebar is not
    await expect(page.locator(".ui-shell__tabs")).toBeVisible();
    await expect(page.locator(".ui-shell__side")).toBeHidden();
    // the header: the phone's — a 24 px title, the description gives way to the «?»
    await expect(page.getByRole("heading", { level: 1 })).toHaveCSS("font-size", "24px");
    const description = page.locator(".ui-page-header__desc");
    await expect(description).toHaveCount(1);
    await expect(description).toBeHidden();
    // the compact bar: the ⋯ is there, the six export buttons are not
    await expect(page.getByTestId("list-more")).toBeVisible();
    await expect(page.getByTestId("export-csv")).toHaveCount(0);
    // the table: no header row; each row is two lines (the status sits under the title)
    const table = page.getByRole("table", { name: "Work orders" });
    await expect(table.locator("thead")).toBeHidden();
    const lines = await table
      .locator("tbody tr")
      .first()
      .evaluate((row) => ({
        title: row.querySelector("td.adm-cell--title")?.getBoundingClientRect().top ?? 0,
        status: row.querySelector("td.adm-cell--meta")?.getBoundingClientRect().top ?? 0,
      }));
    expect(lines.title, "the row has a title cell").toBeGreaterThan(0);
    expect(lines.status, "the status is on the row's second line").toBeGreaterThan(lines.title);
    // nothing scrolls sideways, the table's own box included
    const sizes = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      table: (() => {
        const box = document.querySelector(".adm-table-scroll");
        return box ? box.scrollWidth - box.clientWidth : 0;
      })(),
    }));
    expect(sizes.page, "the page scrolls sideways").toBeLessThanOrEqual(0);
    expect(sizes.table, "the table scrolls sideways").toBeLessThanOrEqual(0);
    // the rail holds the whole name, clear of the actions, from 600 to 899
    for (const width of [600, 768, 899]) await expectRailFits(page, width);
  } finally {
    await stand.close();
  }
});
