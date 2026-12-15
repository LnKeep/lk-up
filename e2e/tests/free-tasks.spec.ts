// Free tasks and Take it (contracts §168), against the real server, in the smoke project with
// people of its own: a manager Mia and two technicians, Tom and Tess, each in a phone-sized browser
// profile. The smoke site is shared with the other specs, which leave remarks and requests of their
// own in the same pool, so the Free tile is asserted as a number and every row by its own title; My
// work, which counts only what is assigned to a person, is exact.
//
// 1. Mia makes a work order with nobody on it. Tom's Home has a Free tile and My work · 0; his Free
//    page lists the work order, and so does Tess's. Tom taps Take it: the page says it is his, the
//    row leaves his list, the server holds him as the assignee with the work order otherwise as Mia
//    made it, and his Home reads My work · 1. Tess's list drops the row without her touching it.
// 2. Mia reports a plain request. Tom takes it from the same page: the request is accepted into a
//    work order of his own (its title, priority and source), and it is in his My work.

import { expect, type Locator, type Page, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, statesOf, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed } from "./sync/browser.ts";
import { request, workOrder } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("FRE", SMOKE_URL, SMOKE_ADMIN_FILE);

/** The Home tiles of a technician. */
const tiles = (page: Page): Locator => page.getByRole("navigation", { name: "Quick actions" });

/** A row of the Free page by the words in it. */
const rowOf = (page: Page, words: string): Locator =>
  page.getByTestId("free-row").filter({ hasText: words });

test("a technician takes a work order nobody holds: both mechanics see it in Free, it becomes his, My work counts it, the other list drops it", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = `${p.tag}A`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const tessId = await createPerson(p, `Tess ${tag}`, "technician");
  const mia = await nodeFor(p, miaId, `Mia ${tag} node`);
  const title = `Free pump ${tag}`;
  const made = await mia.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: p.site_id, title, priority: "high", assignee_id: null }),
  });
  expect((await mia.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const tom = await browserFor(browser, p, tomId, PHONE);
  const tess = await browserFor(browser, p, tessId, PHONE);
  try {
    // Tom's Home: a Free tile beside My work · 0, which opens the page with the work order in it.
    await tom.page.goto("/");
    await expect(tiles(tom.page).getByRole("link", { name: "My work · 0" })).toBeVisible({
      timeout: 30_000,
    });
    const free = tiles(tom.page).getByRole("link", { name: /^Free · \d+$/ });
    await expect(free).toBeVisible({ timeout: 30_000 });
    await free.click();
    await expect(tom.page).toHaveURL(/\/free$/);
    const row = rowOf(tom.page, title);
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row.getByTestId("free-take")).toHaveText("Take it");
    // Tess sees the same one.
    await tess.page.goto("/free");
    await expect(rowOf(tess.page, title)).toHaveCount(1, { timeout: 30_000 });

    // Tom takes it.
    await row.getByTestId("free-take").click();
    await expect(tom.page.getByTestId("free-taken")).toBeVisible({ timeout: 20_000 });
    await expect(row).toHaveCount(0);
    await waitForConfirmed(tom.page);
    const state = (await statesOf(mia)).find(
      (s) => s.entity === "work_order" && s.entity_id === made.entity_id,
    );
    expect(state?.fields).toMatchObject({
      assignee_id: tomId,
      status: "open",
      priority: "high",
      title,
    });
    await tom.page.goto("/");
    await expect(tiles(tom.page).getByRole("link", { name: "My work · 1" })).toBeVisible({
      timeout: 30_000,
    });
    await tom.page.goto(`/work-orders/${made.entity_id}`);
    await expect(tom.page.getByTestId("work-order")).toContainText(`Tom ${tag}`);
    await expect(tom.page.getByTestId("wo-take")).toHaveCount(0);

    // Tess's list loses the row without her asking (the feed, else a reload asks again).
    await expect(async () => {
      await tess.page.goto("/free");
      await expect(rowOf(tess.page, title)).toHaveCount(0, { timeout: 8_000 });
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    await tess.page.goto("/");
    await expect(tiles(tess.page).getByRole("link", { name: "My work · 0" })).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    await tom.context.close();
    await tess.context.close();
  }
});

test("a technician takes a request from Free: it becomes a work order of his own and the request is accepted", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = `${p.tag}B`;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const mia = await nodeFor(p, miaId, `Mia ${tag} node`);
  const title = `Caps jam ${tag}`;
  const reported = await mia.write({
    entity: "request",
    kind: "create",
    payload: request(mia, p.site_id, title, { priority: "high" }),
  });
  expect((await mia.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    await tom.page.goto("/free");
    const row = rowOf(tom.page, title);
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row).toHaveAttribute("data-kind", "request");
    await row.getByTestId("free-take").click();
    const taken = tom.page.getByTestId("free-taken");
    await expect(taken).toBeVisible({ timeout: 20_000 });
    await expect(row).toHaveCount(0);
    await waitForConfirmed(tom.page);

    const states = await statesOf(mia);
    const req = states.find((s) => s.entity === "request" && s.entity_id === reported.entity_id);
    expect(req?.fields).toMatchObject({ status: "accepted", triaged_by: tomId });
    const woId = String(req?.fields.work_order_id);
    const wo = states.find((s) => s.entity === "work_order" && s.entity_id === woId);
    expect(wo?.fields).toMatchObject({
      title,
      priority: "high",
      type: "corrective",
      status: "open",
      assignee_id: tomId,
      source_request_id: reported.entity_id,
    });
    // the link on the page opens the work order, and it is Tom's
    await taken.getByRole("link").click();
    await expect(tom.page).toHaveURL(new RegExp(`/work-orders/${woId}$`));
    await expect(tom.page.getByTestId("work-order")).toContainText(title);
  } finally {
    await tom.context.close();
  }
});
