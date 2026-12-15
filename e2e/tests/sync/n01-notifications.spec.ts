// Notifications in the app (plan 3.3 item 11; contracts §25), on the sync stand: the manager's
// phone assigns a work order to the technician; the technician's page shows the unread count
// without a reload (the server's instance-signed notification reaches the recipient through the
// sync channel); opening it goes to the work order and sets `read_at`; nobody else ever sees it.
// The count sits on the bell in the top rail, on a phone too (contracts §182.5); the More sheet no
// longer holds Search or Notifications.
// Contracts §47: a comment that mentions the technician (`@[Name](id)`) rings their bell and
// shows as a chip on the work order; the technician's composer offers the manager after `@` and
// the manager is told in turn; the operator, who cannot read the work order, never is.

import { mentionMarkup } from "@lkup/schema";
import { expect, test } from "@playwright/test";
import { openBrowserAs } from "./browser.ts";
import { comment, useWorld, workOrder } from "./world.ts";

const world = useWorld("n01");

function notificationsOf(
  node: ReturnType<typeof world>["technician"],
  workOrderId: string,
): Array<Record<string, unknown>> {
  return [...node.client.replica.scan("notification")]
    .filter((s) => s.fields.entity_id === workOrderId)
    .map((s) => s.fields);
}

async function assignToTechnician(w: ReturnType<typeof world>, title: string): Promise<string> {
  const op = await w.manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, title, assignee_id: w.technician.person_id }),
  });
  await w.manager.syncOnce();
  return op.entity_id;
}

test("assigning a work order to the technician lights the badge on their page; open → read", async ({
  browser,
}) => {
  const w = world();
  const tech = await openBrowserAs(browser, await w.admin.createInvite(w.technician.person_id));
  const page = tech.page;
  const entry = page.getByTestId("rail-bell");
  await expect(entry).toBeVisible();
  await expect(entry.getByTestId("count-badge")).toHaveCount(0);

  const title = `Guard rail loose ${Date.now().toString(36)}`;
  const woId = await assignToTechnician(w, title);

  // live: the sync hint brings the notification, no reload
  await expect(entry.getByTestId("count-badge")).toHaveText("1", { timeout: 15_000 });
  await entry.click();
  await expect(page).toHaveURL(/\/notifications$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Notifications");
  const item = page.getByTestId("notification-list").getByRole("link", { name: new RegExp(title) });
  await expect(item).toHaveAttribute("data-unread", "true");
  await expect(item).toContainText(new RegExp(`WO-\\d+ assigned to you: ${title}`));

  await item.click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${woId}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(entry.getByTestId("count-badge")).toHaveCount(0);

  // the server's truth, through the technician's phone: one notification, read, system-made
  await expect
    .poll(
      async () => {
        await w.technician.syncOnce();
        return notificationsOf(w.technician, woId).map((n) => [n.kind, typeof n.read_at]);
      },
      { timeout: 15_000 },
    )
    .toEqual([["wo_assigned", "number"]]);
  // nobody else sees it: not the manager who assigned it, not the operator
  for (const other of [w.manager, w.operator]) {
    await other.syncOnce();
    expect(notificationsOf(other, woId)).toEqual([]);
  }
  await tech.context.close();
});

test("on a phone the count sits on the bell; the More sheet holds neither Search nor Notifications", async ({
  browser,
}) => {
  const w = world();
  const tech = await openBrowserAs(browser, await w.admin.createInvite(w.technician.person_id));
  const page = tech.page;
  await page.setViewportSize({ width: 390, height: 844 });
  const tabs = page.getByRole("navigation", { name: "Main navigation" });
  const more = tabs.getByRole("button", { name: /More/ });
  const bell = page.getByTestId("rail-bell");
  await expect(more).toBeVisible();
  await expect(bell).toBeVisible();

  const title = `Hydraulic leak ${Date.now().toString(36)}`;
  await assignToTechnician(w, title);
  await expect(bell.getByTestId("count-badge")).toHaveText("1", { timeout: 15_000 });
  await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
  await expect(more.getByTestId("count-badge")).toHaveCount(0);

  await more.click();
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet.getByRole("link", { name: /Notifications|Search/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await bell.click();
  await expect(page).toHaveURL(/\/notifications$/);
  await page.getByRole("button", { name: "Mark all read" }).click();
  await expect(bell.getByTestId("count-badge")).toHaveCount(0);
  await expect(
    page.getByTestId("notification-list").getByRole("link", { name: new RegExp(title) }),
  ).toHaveAttribute("data-unread", "false");
  await tech.context.close();
});

test("a mention in a comment rings the bell of the person named; the picker offers the site's people; the operator never hears of it (contracts §47)", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const w = world();
  const tech = await openBrowserAs(browser, await w.admin.createInvite(w.technician.person_id));
  const page = tech.page;
  const entry = page.getByTestId("rail-bell");
  await expect(entry).toBeVisible();

  // a work order the technician does not own: the manager's comment mentions them
  const title = `Conveyor belt frayed ${Date.now().toString(36)}`;
  const op = await w.manager.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: w.site_id, title }),
  });
  await w.manager.syncOnce();
  const woId = op.entity_id;
  const body = `${mentionMarkup({ name: `Technician n01`, person_id: w.technician.person_id })} can you look at the splice?`;
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(w.manager, woId, body),
  });
  await w.manager.syncOnce();

  // live: the bell, the line with the excerpt, the tap opens the work order with the chip
  await expect(entry.getByTestId("count-badge")).toHaveText("1", { timeout: 15_000 });
  await entry.click();
  const item = page.getByTestId("notification-list").getByRole("link", {
    name: /Manager n01 mentioned you in WO-\d+: @Technician n01 can you look/,
  });
  await expect(item).toHaveAttribute("data-unread", "true");
  await item.click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${woId}$`));
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.getByTestId("mention-chip")).toHaveText("@Technician n01");
  await expect(entry.getByTestId("count-badge")).toHaveCount(0);

  // the technician answers through the composer: `@Man` offers the manager, the pick is stored
  // as markup, and the manager is told
  const box = page.getByTestId("wo-composer").getByLabel("Add a comment");
  await box.fill("Sure, @Man");
  await page.getByRole("option", { name: "@Manager n01" }).click();
  await expect(box).toHaveValue("Sure, @Manager n01 ");
  await page.getByTestId("wo-composer").getByRole("button", { name: "Add comment" }).click();
  await expect(timeline.getByTestId("mention-chip")).toHaveCount(2);
  await expect
    .poll(
      async () => {
        await w.manager.syncOnce();
        return notificationsOf(w.manager, woId).map((n) => [n.kind, n.params]);
      },
      { timeout: 15_000 },
    )
    .toEqual([
      ["mention", expect.objectContaining({ by: "Technician n01", excerpt: "Sure, @Manager n01" })],
    ]);
  const stored = [...w.manager.client.replica.scan("comment")]
    .map((s) => String(s.fields.body))
    .filter((b) => b.startsWith("Sure, "));
  expect(stored).toEqual([
    `Sure, ${mentionMarkup({ name: "Manager n01", person_id: w.manager.person_id })}`,
  ]);

  // the operator: mentioned on a work order they cannot read — nothing, ever
  await w.manager.write({
    entity: "comment",
    kind: "append",
    payload: comment(
      w.manager,
      woId,
      `${mentionMarkup({ name: "Operator n01", person_id: w.operator.person_id })} fyi`,
    ),
  });
  await w.manager.syncOnce();
  await expect
    .poll(async () => {
      await w.technician.syncOnce();
      return notificationsOf(w.technician, woId).length;
    })
    .toBe(1);
  await w.operator.syncOnce();
  expect(notificationsOf(w.operator, woId)).toEqual([]);
  await tech.context.close();
});
