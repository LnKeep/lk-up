// Scenario 9 (plan 6, phase 1; plan 5.11 "two stores"): a person signs out with an unsent change
// and keeps it — the queue stays sealed on the device; the next person on the same browser
// profile (same OPFS database, same node key) sees neither the record nor the pending op; when
// the first person signs in again the op is pushed and confirmed. The phone version of the same
// rule (photo + inventory movement) is scenario 10, on the owner's devices; here the queued
// change is a work order update made offline through the app's test hook.

import { expect, test } from "@playwright/test";
import { signInWith, signOutRow } from "../helpers.ts";
import { hooks, openBrowserAs, unsyncedBadge, waitForConfirmed, waitForRecord } from "./browser.ts";
import { fieldOf, newWorkOrder, useWorld } from "./world.ts";

const world = useWorld("s09");

test("(9) sign-out keeps the queue; the next person cannot see it; it leaves when the person returns", async ({
  browser,
}) => {
  const w = world();
  // A: a technician on the browser; B: an operator with no work order of their own
  const a = await w.admin.createPerson("Technician s09 browser", "technician", w.site_id);
  const b = await w.admin.createPerson("Operator s09 browser", "operator", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: a, title: "before sign-out" });

  const { context, page } = await openBrowserAs(browser, await w.admin.createInvite(a));
  const h = hooks(page);
  expect(await h.personId()).toBe(a);
  await waitForRecord(page, "work_order", wo);

  // 1. Offline, A queues a change: the badge shows it, nothing reaches the server.
  await context.setOffline(true);
  const op = await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { title: "A wrote this offline" },
  });
  await expect(unsyncedBadge(page)).toHaveText("1 unsynced");
  expect(await h.pending()).toHaveLength(1);
  await w.manager.syncOnce();
  expect(fieldOf(w.manager.client.replica.get("work_order", wo), "title")).toBe("before sign-out");

  // 2. Sign out with "Keep for later": the replica is wiped, the queue is sealed on the device.
  await (await signOutRow(page)).click();
  const dialog = page.getByRole("dialog", { name: "You have 1 unsynced change" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Keep for later" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(await h.activeActor()).toBeNull();
  expect(await h.sealed()).toEqual([{ actor_id: a, pending: 1 }]);
  expect(await h.get("work_order", wo)).toBeNull();

  // 3. B signs in on the same browser (a page load: the node comes back from OPFS): no record,
  //    no pending op, no badge — A's queue is still there, sealed.
  await context.setOffline(false);
  await signInWith(page, await w.admin.createInvite(b));
  expect(await h.personId()).toBe(b);
  await expect
    .poll(async () => (await h.state()).lastSyncAt !== null, { timeout: 15_000 })
    .toBe(true);
  expect(await h.get("work_order", wo)).toBeNull();
  expect(await h.pending()).toEqual([]);
  expect(await h.attention()).toEqual([]);
  await expect(unsyncedBadge(page)).toHaveCount(0);
  expect(await h.sealed()).toEqual([{ actor_id: a, pending: 1 }]);

  // 4. B signs out (nothing queued: no dialog); A returns with a new invite and the queue goes.
  await (await signOutRow(page)).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await signInWith(page, await w.admin.createInvite(a));
  expect(await h.personId()).toBe(a);
  await waitForConfirmed(page);
  await expect(unsyncedBadge(page)).toHaveCount(0);
  expect(await h.sealed()).toEqual([]);
  await waitForRecord(page, "work_order", wo);
  await expect
    .poll(async () => fieldOf((await h.get("work_order", wo)) ?? undefined, "title"))
    .toBe("A wrote this offline");
  await w.manager.syncOnce();
  const final = w.manager.client.replica.get("work_order", wo);
  expect(fieldOf(final, "title")).toBe("A wrote this offline");
  expect(final?.cls === "editable" ? final._clocks.title?.op_id : null).toBe(op.op_id);
  await context.close();
});
