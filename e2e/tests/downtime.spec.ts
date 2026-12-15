// Downtime and the asset history (plan 3.3 item 9, 4.2; contracts §28, §29) against the real server.
//
// 1. As the smoke admin: a category from Settings on a new asset; a request with the machine
//    stopped records the stop (the asset page shows it down), Accept gives the stop the new work
//    order, Done with "Machine is running again" ends it and names its reason (a report leaves the
//    stop "Not specified", contracts §144), and the asset's History shows the stop with its duration
//    and the reason — also after a reload, from what the server confirmed.
// 2. An operator ends a stop a mechanic recorded (task K.1, contracts §173), in the smoke project with
//    people of its own: a manager Mia, a technician Tom and an operator Olga. Tom's phone records the
//    stop and does not end it; Olga scans the machine, finds the stop on its Downtime block, presses
//    Machine running again and is not asked why; the server holds the end with Tom's reason and
//    recorder untouched, and Mia's History of the stop shows Tom's line and Olga's line.

import { expect, type Page, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { scanByCode, waitForConfirmed, waitForRecord } from "./sync/browser.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);
/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("DTE", SMOKE_URL, SMOKE_ADMIN_FILE);

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test("stop a machine from a request, accept, Done → the history shows the stop and its duration", async ({
  page,
}) => {
  test.setTimeout(120_000);
  serverOnly();
  await signIn(page);

  // An asset category from Settings, and an asset that carries it.
  const category = `E2E ${RUN} Packaging`;
  await page.goto("/settings/categories");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Categories", {
    timeout: 20_000,
  });
  const assets = page.getByTestId("categories-asset");
  await assets.getByLabel("New category").fill(category);
  await assets.getByRole("button", { name: "Add" }).click();
  await expect(assets.getByRole("table")).toContainText(category);

  const name = `E2E ${RUN} Filler`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel(/^Category/).selectOption({ label: category });
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByTestId("asset-category")).toHaveText(category);
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "false");

  // Report a problem with the machine stopped.
  const title = `E2E ${RUN} filler jammed`;
  await page.goto(`/requests/new?asset=${assetId}`);
  const report = page.getByRole("form", { name: "Report a problem" });
  await expect(report.getByLabel(/^Asset/)).toHaveValue(assetId);
  await report.getByLabel("What is wrong?").fill(title);
  await report.getByLabel("Is the machine stopped?").check();
  await report.getByRole("button", { name: "Send report" }).click();
  await page.waitForURL(ULID_PATH("requests"));
  await expect(page.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 15_000 });

  // The asset page shows it down.
  await page.goto(`/assets/${assetId}`);
  const block = page.getByTestId("downtime");
  await expect(block).toHaveAttribute("data-down", "true", { timeout: 15_000 });
  await expect(block.getByTestId("downtime-lamp")).toContainText("Down since");
  // Nobody said why it stopped: the stop reads "Not specified", not "Breakdown" (contracts §144).
  await expect(block.getByTestId("downtime-last")).toContainText("Not specified");
  await expect(block.getByTestId("downtime-last")).not.toContainText("Breakdown");

  // Accept it into a work order; then Start and Done with the machine running again.
  await page.goto("/requests");
  const row = page.getByRole("tabpanel").getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  await row.getByRole("link", { name: title }).click();
  const bar = page.getByTestId("req-actions");
  await bar.getByRole("button", { name: "Accept" }).click();
  await bar.getByRole("button", { name: "Create work order" }).click();
  await page.waitForURL(ULID_PATH("work-orders"));
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  const actions = page.getByTestId("wo-actions");
  await actions.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await actions.getByRole("button", { name: "Done" }).click();
  const sheet = actions.getByTestId("wo-done");
  await expect(sheet.getByLabel("Machine is running again")).toBeChecked();
  // The stop has no reason yet, so the sheet asks (Not specified preselected); pick Breakdown.
  const why = sheet.getByTestId("wo-done-reason");
  await expect(why).toHaveValue("unspecified");
  await why.selectOption({ label: "Breakdown" });
  await sheet.getByLabel(/^Cause\s*(optional)?$/).fill("Cap chute blocked");
  await sheet.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // The asset runs again; its history has the stop with its duration, after a reload too.
  await page.goto(`/assets/${assetId}`);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name, { timeout: 20_000 });
  await expect(page.getByTestId("downtime")).toHaveAttribute("data-down", "false");
  const history = page.getByTestId("asset-history");
  await history.getByRole("button", { name: /^Downtime/ }).click();
  const items = history.getByTestId("history-items").getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute("data-kind", "downtime_ended");
  await expect(items.nth(0)).toContainText("Machine running again");
  await expect(items.nth(0)).toContainText(/< 1 min|\d+ min/);
  await expect(items.nth(1)).toContainText("Machine stopped");
  await expect(items.nth(1)).toContainText("Breakdown");
  // the work order and the request are in the history too
  await history.getByRole("button", { name: /^All/ }).click();
  await expect(history.locator('[data-kind="wo_done"]')).toContainText("Cap chute blocked");
  await expect(history.locator('[data-kind="request_accepted"]')).toContainText(title);
});

test("a mechanic's stop is ended by an operator on the scan; the manager's History of the stop shows both (contracts §173)", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = p.tag;
  const miaId = await createPerson(p, `Mia ${tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const olgaId = await createPerson(p, `Olga ${tag}`, "operator");
  const manager = await nodeFor(p, miaId, `Mia ${tag} node`);
  const code = `${tag}-CAP`;
  const machine = `Capper ${tag}`;
  const capper = await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, code),
  });
  expect((await manager.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  // Tom's phone records the stop as himself, 40 minutes ago, and never ends it.
  const tomNode = await nodeFor(p, tomId, `Tom ${tag} node`);
  const stop = await tomNode.write({
    entity: "downtime_event",
    kind: "create",
    payload: {
      site_id: p.site_id,
      asset_id: capper.entity_id,
      started_at: Date.now() - 40 * 60_000,
      reason: "breakdown",
      reported_by: tomId,
    },
  });
  expect((await tomNode.syncOnce()).push?.rejected ?? [], "the stop was refused").toEqual([]);

  // Olga scans the machine: the stop is on its Downtime block with the button, and no Reason is asked.
  const olga = await browserFor(browser, p, olgaId, PHONE);
  try {
    await waitForRecord(olga.page, "asset", capper.entity_id);
    await waitForRecord(olga.page, "downtime_event", stop.entity_id);
    await scanByCode(olga.page, code.toLowerCase());
    await expect(olga.page).toHaveURL(new RegExp(`/assets/${capper.entity_id}\\?from=scan$`));
    await expect(olga.page.getByTestId("scan-landing")).toHaveAttribute("data-role", "operator", {
      timeout: 30_000,
    });
    // contracts §183.2: the operator's Downtime row opens by itself while the machine is stopped
    await openRow(olga.page, "downtime");
    const block = olga.page.getByTestId("downtime");
    await expect(block).toHaveAttribute("data-down", "true", { timeout: 30_000 });
    await expect(block.getByTestId("downtime-end-reason")).toHaveCount(0);
    await block.getByTestId("downtime-running").click();
    await expect(block).toHaveAttribute("data-down", "false", { timeout: 20_000 });
    await expect(block.getByTestId("downtime-running")).toHaveCount(0);
    await waitForConfirmed(olga.page);
  } finally {
    await olga.context.close();
  }

  // The server: the stop is ended; Tom's reason and recorder are as he left them.
  await manager.syncOnce();
  const ended = (await statesOf(manager)).find(
    (s) => s.entity === "downtime_event" && s.entity_id === stop.entity_id,
  );
  expect(typeof ended?.fields.ended_at).toBe("number");
  expect(ended?.fields).toMatchObject({ reason: "breakdown", reported_by: tomId });
  expect(ended?.fields.work_order_id ?? null).toBeNull();

  // Mia's History of the stop: Tom's line and Olga's line, the end among Olga's fields.
  const mia = await browserFor(browser, p, miaId, PHONE);
  try {
    await waitForRecord(mia.page, "downtime_event", stop.entity_id);
    await mia.page.goto(`/assets/${capper.entity_id}`);
    await openRow(mia.page, "downtime");
    const mine = mia.page.getByTestId("downtime");
    await expect(mine).toHaveAttribute("data-down", "false", { timeout: 30_000 });
    await mine.getByTestId("downtime-last").getByTestId("downtime-history").click();
    const sheet = mia.page.getByTestId("history-sheet");
    await expect(sheet.getByTestId("history-line")).toHaveCount(2, { timeout: 20_000 });
    const lines = sheet.getByTestId("history-line");
    await expect(lines.filter({ hasText: `Tom ${tag}` })).toHaveCount(1);
    const olgas = lines.filter({ hasText: `Olga ${tag}` });
    await expect(olgas).toHaveCount(1);
    await expect(olgas.locator('[data-field="ended_at"]')).toHaveCount(1);
  } finally {
    await mia.context.close();
  }
});
