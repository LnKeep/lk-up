// The Sync page on a phone (contracts §60.3; the owner's phone check of 0.13.1 on 0.13.2):
//
// 1. A refused transition is a card in people's words at 375 px — «WO-n · title», «Start», «Not
//    saved: … already marked it Done at …» — with Open work order; the raw op (JSON) only behind
//    Details, nothing scrolls sideways, and the board's «WebSocket» never breaks mid-word. Two
//    browsers of the smoke admin: one marks the work order Done while the other, offline, presses
//    Start on it.
// 2. Sync now against a server that accepts the connection and never answers (the phone on
//    cellular with the server on the plant's Wi-Fi): every request ends at its 10 s timeout, the
//    quiet retries end with their 15 s window, and a line says the server at its address could
//    not be reached. A tiny TCP server in the spec plays the silent server.

import { createServer, type Server, type Socket } from "node:net";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

test.beforeEach(() => {
  serverOnly();
});

async function createWorkOrder(page: Page, title: string): Promise<{ id: string; number: string }> {
  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });
  await page.getByRole("link", { name: "New work order" }).click();
  const form = page.getByRole("form", { name: "Work order" });
  await form.getByLabel("Title").fill(title);
  await form.getByRole("button", { name: "Create work order" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const match = /\/work-orders\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(page.url());
  expect(match, `the page of the new work order, got ${page.url()}`).not.toBeNull();
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  return {
    id: match?.[1] ?? "",
    number: (await page.getByTestId("wo-number").textContent()) ?? "",
  };
}

/** A second browser of the smoke admin (a node of its own). */
async function secondBrowser(browser: Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, locale: "en-US" });
  const page = await context.newPage();
  await signIn(page);
  return { context, page };
}

test("a refused Start is a card in words at 375 px: the work order, Start, who finished it; JSON only behind Details", async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const title = `Guard gap check ${Date.now().toString(36)}`;
  const wo = await createWorkOrder(page, title);

  // the other browser finishes it while this one is offline
  const other = await secondBrowser(browser, baseURL);
  await other.page.goto(`/work-orders/${wo.id}`);
  await expect(other.page.getByTestId("wo-status")).toHaveText("Open", { timeout: 20_000 });
  await context.setOffline(true);
  const otherBar = other.page.getByTestId("wo-actions");
  await otherBar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(other.page.getByTestId("wo-status")).toHaveText("In progress");
  await otherBar.getByRole("button", { name: "Done" }).click();
  await otherBar.getByTestId("wo-done").getByRole("button", { name: "Confirm done" }).click();
  await expect(other.page.getByTestId("wo-status")).toHaveText("Done");
  await expect(other.page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await other.context.close();

  // this browser, offline and still seeing Open, presses Start: a later stamp, so the status
  // machine refuses it (the work order is Done on the server)
  const bar = page.getByTestId("wo-actions");
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await expect(page.getByTestId("unsynced-badge")).toBeVisible();

  // back online, on a phone's width
  await page.setViewportSize({ width: 375, height: 812 });
  await context.setOffline(false);
  await page.goto("/sync");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync", { timeout: 20_000 });
  const section = page.getByRole("region", { name: "Needs attention" });
  const card = section.getByTestId("attention-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(card.getByTestId("attention-record")).toHaveText(`${wo.number} · ${title}`);
  await expect(card.getByTestId("attention-change")).toHaveText("Start");
  await expect(card.getByTestId("attention-reason")).toHaveText(
    /^Not saved: .+ already marked it Done at .+\.$/,
  );
  // no JSON and no server code on the card itself
  const visible = await card.innerText();
  expect(visible).not.toMatch(/[{}]|"status"|is not allowed/);
  // nothing scrolls sideways at 375 px
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  // a board value never breaks inside a word («WebSock/et»)
  const brokenWords = await page.evaluate(() =>
    [...document.querySelectorAll(".sync-board .ui-cell__value")]
      .map((el) => {
        // the lines of the value's text itself (not of the boxes around it)
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const tops = new Set<number>();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) if (r.width > 0) tops.add(Math.round(r.top));
        }
        const text = (el.textContent ?? "").trim();
        return { text, lines: tops.size, words: text.split(/\s+/).length };
      })
      .filter((v) => v.text !== "" && v.lines > v.words),
  );
  expect(brokenWords).toEqual([]);

  // Details: the raw op for support, inside the card
  await card.getByRole("button", { name: "Details" }).click();
  const detail = card.getByTestId("attention-detail");
  await expect(detail).toContainText("transition done -> in_progress is not allowed");
  await expect(detail).toContainText('"status": "in_progress"');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);

  // Open work order
  await card.getByRole("link", { name: "Open work order" }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${wo.id}$`));
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
});

/** `REQUEST_TIMEOUT_MS` of apps/web/src/sync/transport.ts. */
const REQUEST_TIMEOUT_MS = 10_000;
/** `QUIET_RETRY_DELAYS_MS[0]` of apps/web/src/lib/quiet-retry.ts: the pause before attempt 2. */
const FIRST_PAUSE_MS = 1_000;
/** Three request timeouts and the first pause (see the derivation where it is used). */
const WORST_LINE_MS = 3 * REQUEST_TIMEOUT_MS + FIRST_PAUSE_MS;
const LINE_SLACK_MS = 4_000;

test.describe("a server that accepts the connection and never answers", () => {
  let server: Server;
  let port = 0;
  const sockets: Socket[] = [];

  test.beforeAll(async () => {
    server = createServer((socket) => {
      sockets.push(socket); // accept, read nothing back, never answer
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
  });

  test.afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("Sync now ends with the line: can't reach the server at its address", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page);
    await page.setViewportSize({ width: 375, height: 812 });
    // the app's server is now the silent one (as the phone's /connect would set it)
    await page.evaluate(
      (base) => localStorage.setItem("lkup.server_base", base),
      `https://127.0.0.1:${port}`,
    );
    await page.goto("/sync");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync", { timeout: 20_000 });

    // the loop's own round waits out its timeout first; then Sync now
    const syncNow = page.getByRole("button", { name: "Sync now" });
    await expect(syncNow).toBeEnabled({ timeout: 45_000 });
    await syncNow.click();
    // Taken after the click: a round the loop starts between "enabled" and the click disables the
    // button, and the click then waits for it (up to one request timeout). That wait is not the press.
    const pressed = Date.now();
    await expect(page.getByRole("button", { name: /^(Connecting|Syncing)…$/ })).toBeVisible();
    const why = page.getByTestId("sync-why");
    await expect(why).toHaveText(
      `No answer Can't reach the server at 127.0.0.1:${port}. Is this device on the plant's network?`,
      { timeout: 60_000 },
    );
    // The longest the line can take after the press, from the constants (apps/web/src/sync/transport.ts
    // REQUEST_TIMEOUT_MS, apps/web/src/lib/quiet-retry.ts QUIET_RETRY_DELAYS_MS[0]; the button is
    // disabled while a round runs, so the press finds the loop idle):
    //   attempt 1 is a round of its own            10 s  (the request ends at its timeout)
    //   the first pause of the quiet retry          1 s
    //   a round the loop started on its own just
    //   before attempt 2 (timer, hint)             10 s
    //   attempt 2, queued behind it                10 s  (it ends after the 15 s window: the line)
    // = three request timeouts and the pause, 31 s; a fourth timeout (41 s) is a regression.
    // Whether this device has finished its first sync here is a race: `signIn` ends on "/" without
    // waiting for it, and under the gate's load the navigation cut it short ("Last sync — Never",
    // like a phone just paired). Such a device's rounds open with an empty push, so they too end at
    // the 10 s timeout; they used to open with the bootstrap and its 60 s budget, which only
    // Chromium's own TLS timeout cut (the 41.85 s of the gate run of 04.10, contracts §126.3 as
    // built). Either kind of device has this bound.
    // `apps/web/src/sync/sync-now-worst-case.test.ts` runs the real loop on fake timers over any
    // times of the loop's own rounds, for both kinds, replays that run and pins these numbers. SLACK
    // is the test's own: the line is polled for (up to 1 s), the click, a machine under load.
    expect(Date.now() - pressed).toBeLessThan(WORST_LINE_MS + LINE_SLACK_MS);
    expect(sockets.length).toBeGreaterThan(0);
  });
});
