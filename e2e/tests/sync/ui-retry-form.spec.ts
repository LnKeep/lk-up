// Retry with fields (plan 5.10; contracts §20) on the sync stand: the technician's browser starts
// a work order offline; the manager starts it too, later, and syncs first; back online the
// server refuses the browser's write with `stale_write: status`. On `/sync` the Retry form names
// the reason in words, highlights Status with the value the server holds now, and a fixed status
// sent from the form is accepted.

import { expect, test } from "@playwright/test";
import {
  attentionCards,
  attentionSection,
  goToSyncPage,
  hooks,
  openBrowserAs,
  unsyncedBadge,
  waitForConfirmed,
  waitForRecord,
} from "./browser.ts";
import { fieldOf, newWorkOrder, patch, sleep, useWorld } from "./world.ts";

const world = useWorld("retry-form");

test("(3, form) a stale status is fixed with the Retry form and accepted", async ({ browser }) => {
  const w = world();
  const wo = await newWorkOrder(w, w.manager, { title: "Retry form: press guard" });
  const { context, page } = await openBrowserAs(
    browser,
    await w.admin.createInvite(w.technician.person_id),
  );
  const h = hooks(page);
  await waitForRecord(page, "work_order", wo);
  await page.goto(`/work-orders/${wo}`);
  const bar = page.getByTestId("wo-actions");
  await expect(bar.getByRole("button", { name: "Start", exact: true })).toBeVisible({
    timeout: 20_000,
  });

  // offline, the technician starts it from the page first (the earlier stamp)
  await context.setOffline(true);
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await expect(unsyncedBadge(page)).toHaveText("2 unsynced");
  await sleep(5);
  // the manager starts it too, later, and syncs first
  await w.manager.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  const managerSync = await w.manager.syncOnce();
  expect(managerSync.push?.rejected ?? []).toEqual([]);

  // online again: the server refuses the browser's status as stale
  await goToSyncPage(page);
  await context.setOffline(false);
  await page.getByRole("button", { name: "Sync now" }).click();
  const table = attentionSection(page);
  const row = attentionCards(page);
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  await expect(row.getByTestId("attention-reason")).toContainText(
    "Someone changed Status on the server after this change was made",
  );

  // the form: the reason in words, Status highlighted with the value the server holds now
  await row.getByRole("button", { name: "Retry" }).click();
  const form = page.getByTestId("retry-form");
  await expect(form.getByTestId("retry-reason")).toContainText(
    "Someone changed Status on the server after this change was made",
  );
  const status = form.locator('[data-field="status"]');
  await expect(status).toHaveAttribute("data-flagged", "true");
  await expect(form.getByTestId("retry-now-status")).toHaveText("Now: In progress");
  // the same status again is stopped by the status machine before anything is sent
  await form.getByRole("button", { name: "Send again" }).click();
  await expect(status).toContainText("From In progress the status can move to");
  // on hold asks for its reason, then goes through
  await status.getByLabel("Status").selectOption("on_hold");
  await form.getByRole("button", { name: "Send again" }).click();
  const hold = form.locator('[data-field="hold_reason"]');
  await expect(hold).toContainText("A hold needs a reason.");
  await hold.getByLabel("Hold reason").selectOption("waiting_parts");
  await form.getByRole("button", { name: "Send again" }).click();
  await expect(form).toHaveCount(0);
  await expect(table).toContainText("Nothing needs attention.");
  await waitForConfirmed(page);
  await expect
    .poll(async () => fieldOf((await h.get("work_order", wo)) ?? undefined, "status"))
    .toBe("on_hold");
  await w.manager.syncOnce();
  expect(w.manager.client.replica.get("work_order", wo)?.fields).toMatchObject({
    status: "on_hold",
    hold_reason: "waiting_parts",
  });
  await context.close();
});
