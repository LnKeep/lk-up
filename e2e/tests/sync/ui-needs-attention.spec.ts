// UI parts of scenarios 2 and 3 (plan 6, phase 1; plan 5.2 "rejected ops are never lost"): the
// Needs attention cards on `/sync` show what the server refused in words (contracts §60.3),
// Details opens the raw op, Retry sends a fixed payload, Discard drops it after a confirmation. Two browser
// contexts, one per person, on the sync stand; the writes go through the app's test hook (phase
// 1 has no work order form).

import { transitionError } from "@lkup/schema";
import { expect, test } from "@playwright/test";
import {
  attentionCards,
  attentionSection,
  diagnostics,
  goToSyncPage,
  hooks,
  openBrowserAs,
  unsyncedBadge,
  waitForConfirmed,
  waitForRecord,
} from "./browser.ts";
import { deletion, fieldOf, newWorkOrder, patch, sleep, useWorld } from "./world.ts";

const world = useWorld("ui");

test("(3, UI) a stale transition appears under Needs attention with its reason; Retry with a fix clears it", async ({
  browser,
}) => {
  const w = world();
  const wo = await newWorkOrder(w, w.manager); // assigned to the technician
  const { context, page } = await openBrowserAs(
    browser,
    await w.admin.createInvite(w.technician.person_id),
  );
  const h = hooks(page);
  await waitForRecord(page, "work_order", wo);

  // the browser goes offline; the manager starts the work order and syncs; the browser, whose
  // view still says open, starts it too (a later stamp, so the status machine is what refuses it)
  await context.setOffline(true);
  await w.manager.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await w.manager.syncOnce();
  await sleep(5);
  expect(fieldOf((await h.get("work_order", wo)) ?? undefined, "status")).toBe("open");
  await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { status: "in_progress" },
  });
  await expect(unsyncedBadge(page)).toHaveText("1 unsynced");

  // back online, "Sync now" on /sync: the row appears with the server's reason
  await goToSyncPage(page);
  await expect(page.getByTestId("sync-status")).toContainText("1 change to send");
  await context.setOffline(false);
  await page.getByRole("button", { name: "Sync now" }).click();
  const reason = transitionError("in_progress", "in_progress") ?? "";
  const table = attentionSection(page);
  const row = attentionCards(page);
  await expect(row).toHaveCount(1);
  // in words: the work order, Start, and where it is now (the manager wrote no history row)
  await expect(row.getByTestId("attention-record")).toHaveText(/^WO-\d+ · /);
  await expect(row.getByTestId("attention-change")).toHaveText("Start");
  await expect(row.getByTestId("attention-reason")).toHaveText(
    "Not saved: The work order is already In progress.",
  );
  await expect(unsyncedBadge(page)).toHaveCount(0);
  expect(await h.pending()).toEqual([]);
  // the replica shows the server's truth
  expect(fieldOf((await h.get("work_order", wo)) ?? undefined, "status")).toBe("in_progress");

  // Details: the raw op with the server's reason
  await row.getByRole("button", { name: "Details" }).click();
  const detail = page.getByTestId("attention-detail");
  await expect(detail).toContainText(reason);
  await expect(detail).toContainText(`work_order / ${wo}`);
  await detail.getByRole("button", { name: "Close" }).click();
  await expect(detail).toHaveCount(0);

  // Retry opens the form (contracts §20); "Edit as JSON" keeps the phase-1 editor. on_hold with
  // its reason is a valid next step
  await row.getByRole("button", { name: "Retry" }).click();
  await page.getByTestId("retry-form").getByRole("button", { name: "Edit as JSON" }).click();
  const editor = page.getByTestId("retry-editor");
  const textarea = editor.getByLabel("Payload (JSON)");
  expect(JSON.parse(await textarea.inputValue())).toEqual({ status: "in_progress" });
  await textarea.fill(JSON.stringify({ status: "on_hold", hold_reason: "waiting_parts" }));
  await editor.getByRole("button", { name: "Send again" }).click();
  await expect(editor).toHaveCount(0);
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

test("(2, UI) a forgotten record disappears and its queued edit shows under Needs attention; Discard", async ({
  browser,
}) => {
  const w = world();
  // a technician of their own, whose membership the admin deletes
  const personId = await w.admin.createPerson("Technician ui revoked", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: personId });
  const { context, page } = await openBrowserAs(browser, await w.admin.createInvite(personId));
  const h = hooks(page);
  await waitForRecord(page, "work_order", wo);

  // offline, they queue an edit
  await context.setOffline(true);
  await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { priority: "high" },
  });
  await expect(unsyncedBadge(page)).toHaveText("1 unsynced");

  // meanwhile the admin deletes their membership
  const membership = await w.admin.membershipOf(personId, w.site_id);
  expect(membership).toBeDefined();
  await w.admin.node.write({
    entity: "membership",
    entity_id: membership?.entity_id ?? "",
    kind: "delete",
    payload: deletion(),
  });
  const adminSync = await w.admin.node.syncOnce();
  expect(adminSync.push?.rejected ?? []).toEqual([]);

  // online again, a page load of /sync: the queue survived in OPFS, the loop pushes it on start,
  // the server refuses it and forgets the record for this person
  await context.setOffline(false);
  await page.goto("/sync");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync", { timeout: 20_000 });
  await expect
    .poll(async () => (await h.attention()).length, {
      timeout: 15_000,
      message: `the refused edit never reached Needs attention: ${await diagnostics(page)}`,
    })
    .toBe(1);
  const table = attentionSection(page);
  const row = attentionCards(page);
  await expect(row).toHaveCount(1);
  // the record is forgotten here: the card names the kind of record; the reason in words, the
  // server's own behind Details
  await expect(row.getByTestId("attention-record")).toHaveText("Work order");
  await expect(row.getByTestId("attention-reason")).toHaveText(
    "Not saved: You are not allowed to make this change. Discard it, or ask a manager to make it.",
  );
  await expect.poll(async () => await h.get("work_order", wo)).toBeNull(); // forget
  expect(await h.pending()).toEqual([]);
  await expect(unsyncedBadge(page)).toHaveCount(0);

  // Discard asks once, then the item is gone
  await row.getByRole("button", { name: "Discard" }).click();
  const confirm = page.getByRole("region", { name: "Discard change" });
  await confirm.getByRole("button", { name: "Discard change" }).click();
  await expect(table).toContainText("Nothing needs attention.");
  expect(await h.attention()).toEqual([]);
  await context.close();
});
