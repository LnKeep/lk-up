// Contracts §187: a pull down from the top of Work orders on a touch screen runs Sync now. A
// technician in a phone-sized Chromium with touch (390 × 844, `hasTouch`, `isMobile`) against the
// real server. Playwright's `page.touchscreen` only taps, so the swipe is sent through the DevTools
// protocol (`Input.dispatchTouchEvent`: one touchStart, eight touchMoves of 15 px, a touchEnd) —
// real touch events, as the app's passive `document` listeners see them.
//
// What the app asks the server is not a proof here: the smoke server has other writers, so the page
// pulls by itself (live hints) and on its 30 s timer, at the transport's `/sync/pull`. A pull after
// the release shows the release did something; that the gesture did NOT start a sync is read from
// the row itself — its phases are recorded (`recordRow`), and a sync can only begin through them.

import { readFileSync } from "node:fs";
import { type APIRequestContext, type CDPSession, expect, type Page, test } from "@playwright/test";
import { serverOnly } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, openBrowserAs, waitForConfirmed } from "./sync/browser.ts";
import type { SavedNode } from "./sync/stand.ts";

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const RUN = Date.now().toString(36).toUpperCase();
const STEP_PX = 15;
const STEPS = 8;

test.beforeEach(() => {
  serverOnly();
});

const admin = () => JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;

/** A technician with a membership on the smoke site, and a one-time invite for them. */
async function technicianInvite(request: APIRequestContext, name: string): Promise<string> {
  const headers = { Authorization: `Bearer ${admin().token}` };
  const created = await request.post("/api/admin/people", {
    headers,
    data: { name, role: "technician" },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invited = await request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invited.status(), "POST /api/admin/invites").toBe(201);
  return ((await invited.json()) as { code: string }).code;
}

interface Point {
  x: number;
  y: number;
}

/** The middle of the page's title: a plain text, never a field, below the rail. */
async function titlePoint(page: Page): Promise<Point> {
  const box = await page.getByRole("heading", { level: 1 }).boundingBox();
  if (!box) throw new Error("the page has no title to start a pull on");
  return { x: Math.round(box.x + 24), y: Math.round(box.y + box.height / 2) };
}

/** A finger lands on `from` and goes `steps` × 15 px down; it stays down. */
async function fingerDown(cdp: CDPSession, from: Point, steps = STEPS): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: from.x, y: from.y }],
  });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: from.x, y: from.y + i * STEP_PX }],
    });
  }
}

const fingerUp = (cdp: CDPSession) =>
  cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

/** Remembers every `phase: words` the pull row shows, so a result on screen for a second is not missed. */
async function recordRow(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __pullSeen: string[]; __pullWatch?: MutationObserver };
    w.__pullWatch?.disconnect();
    const seen: string[] = [];
    w.__pullSeen = seen;
    const row = document.querySelector('[data-testid="pull-to-sync"]');
    if (!row) throw new Error("no pull row on this page");
    const note = () => {
      const entry = `${row.getAttribute("data-phase")}: ${row.querySelector('[role="status"]')?.textContent ?? ""}`;
      if (seen[seen.length - 1] !== entry) seen.push(entry);
    };
    w.__pullWatch = new MutationObserver(note);
    w.__pullWatch.observe(row, {
      attributes: true,
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
}

const rowSeen = (page: Page) =>
  page.evaluate(() => (window as unknown as { __pullSeen?: string[] }).__pullSeen ?? []);

/**
 * A finger down to past the line: «Release to sync» is on the row, the finger still down. A touch
 * that lands while a round of the page's own is running is no pull (§187.2), so the attempt is
 * lifted and made again.
 */
async function pullToLine(page: Page, cdp: CDPSession, from: Point): Promise<void> {
  await expect(async () => {
    await fingerDown(cdp, from);
    try {
      await expect(page.getByTestId("pull-to-sync")).toContainText("Release to sync", {
        timeout: 1_000,
      });
    } catch (e) {
      await fingerUp(cdp);
      throw e;
    }
  }).toPass({ timeout: 15_000 });
}

/** The page is signed in, its first rounds are over and nothing is syncing (a pull never starts over one). */
async function settle(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () => ((await hooks(page).state()) as { syncing?: boolean }).syncing, {
      timeout: 20_000,
    })
    .toBe(false);
  await waitForConfirmed(page);
}

test("a technician pulls Work orders down: Release to sync, a pull after the release, Up to date, then no row", async ({
  browser,
  baseURL,
  request,
}) => {
  test.setTimeout(90_000);
  const tech = await openBrowserAs(browser, await technicianInvite(request, `Tess ${RUN}`), {
    baseURL,
    context: PHONE,
  });
  try {
    const { page } = tech;
    await page.goto("/work-orders");
    await settle(page);
    // §187: the whole gesture rests on a coarse pointer; Playwright's touch emulation must report one.
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
      "(pointer: coarse) under hasTouch + isMobile",
    ).toBe(true);
    await expect(page.locator("html")).toHaveAttribute("data-pull", "on");
    const row = page.getByTestId("pull-to-sync");
    await expect(row).toBeHidden();
    await recordRow(page);

    const cdp = await page.context().newCDPSession(page);
    const from = await titlePoint(page);
    await pullToLine(page, cdp, from);
    await expect(row).toBeVisible();
    await expect(row).toContainText("Release to sync");

    const pulled = page.waitForRequest(
      (r) => r.method() === "GET" && r.url().includes("/sync/pull"),
    );
    await fingerUp(cdp);
    await pulled;
    await expect.poll(() => rowSeen(page)).toContain("done: Up to date");
    await expect(row).toBeHidden();
    expect(await rowSeen(page)).toEqual(
      expect.arrayContaining([
        "armed: Release to sync",
        expect.stringMatching(/^syncing: (Syncing…|Connecting…)$/),
        "done: Up to date",
      ]),
    );

    // The same finger, stopped short of the line (4 × 15 px = 60 < 72): the row says Pull to sync,
    // a release starts nothing.
    await recordRow(page);
    await fingerDown(cdp, from, 4);
    await expect(row).toContainText("Pull to sync");
    await fingerUp(cdp);
    await expect(row).toBeHidden();
    const seen = await rowSeen(page);
    expect(seen).toContain("pulling: Pull to sync");
    expect(
      seen.filter((entry) => /^(armed|syncing|done|failed)/.test(entry)),
      "a release above the line starts no sync",
    ).toEqual([]);
  } finally {
    await tech.context.close();
  }
});

test("scrolled down 400 px a pull shows no row; on a work order page there is no pull at all", async ({
  browser,
  baseURL,
  request,
}) => {
  test.setTimeout(90_000);
  const tech = await openBrowserAs(browser, await technicianInvite(request, `Tom ${RUN}`), {
    baseURL,
    context: PHONE,
  });
  try {
    const { page } = tech;
    await page.goto("/work-orders");
    await settle(page);
    const row = page.getByTestId("pull-to-sync");
    const cdp = await page.context().newCDPSession(page);
    const from = await titlePoint(page);

    // Tall enough to scroll, without adding a single record to the shared server.
    await page.evaluate(() => {
      document.body.style.minHeight = "3000px";
      window.scrollTo(0, 400);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(400);
    // The finger must land on plain page, not on a field, or the check proves nothing.
    const onField = await page.evaluate(
      ({ x, y }) =>
        document
          .elementFromPoint(x, y)
          ?.closest("input, textarea, select, [contenteditable], [data-no-pull]") != null,
      from,
    );
    expect(onField, "the finger lands on a field").toBe(false);
    await recordRow(page);
    await fingerDown(cdp, from);
    await fingerUp(cdp);
    await expect(row).toBeHidden();
    expect(await rowSeen(page), "the row did not move: no pull began").toEqual([]);

    // The same finger from the top of the page does pull (the page above was not just broken).
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await pullToLine(page, cdp, from);
    await expect(row).toContainText("Release to sync");
    await fingerUp(cdp);
    await expect.poll(() => rowSeen(page)).toContain("done: Up to date");

    // A work order of the technician's own: its page has no pull, no row and no overscroll switch.
    await page.goto("/work-orders/new");
    const form = page.getByRole("form", { name: "Work order" });
    await form.getByLabel("Title").fill(`Pull ${RUN}`);
    await form.getByRole("button", { name: "Create work order" }).click();
    await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
    await waitForConfirmed(page);
    await settle(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Pull ${RUN}`);
    await expect(page.locator("html")).not.toHaveAttribute("data-pull", "on");
    await expect(row).toHaveCount(0);
    await fingerDown(cdp, await titlePoint(page));
    await expect(row).toHaveCount(0);
    await fingerUp(cdp);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Pull ${RUN}`);
  } finally {
    await tech.context.close();
  }
});
