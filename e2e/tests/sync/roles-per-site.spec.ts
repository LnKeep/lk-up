// Contracts §68 end to end on the sync stand: the `viewer` role and per-site roles. A person who is
// a manager on site A and an operator on site B edits a PM schedule on A, reads only their own
// work order of B and no part of B — through the server's pull and in the browser — and cannot
// create a work order on B. A viewer opens a work order in the browser and finds no Start, Edit
// or comment, sees «View only», and the server refuses every write of theirs.

import { expect, test } from "@playwright/test";
import { hooks, openBrowserAs, waitForRecord } from "./browser.ts";
import type { EmulatedNode } from "./node.ts";
import {
  comment,
  idsOf,
  membership,
  newWorkOrder,
  patch,
  site,
  syncAll,
  useWorld,
  workOrder,
} from "./world.ts";

const world = useWorld("rps");

const TAG = "rps";

test("(68.2) manager on A, operator on B: A's PM is theirs to edit; on B only their own work order and no parts", async ({
  browser,
}) => {
  const w = world();
  const a = w.site_id;
  // site B; the admin joins it to write there
  const siteB = await w.admin.node.write({
    entity: "site",
    kind: "create",
    payload: site(w.org_id, `Site B ${TAG}`, "RB"),
  });
  const b = siteB.entity_id;
  await w.admin.node.write({
    entity: "membership",
    kind: "create",
    payload: membership(w.admin.node.person_id, b, "admin"),
  });
  // Mo: a manager on A (the person's first membership), an operator on B
  const moId = await w.admin.createPerson(`Mo ${TAG}`, "manager", a);
  await w.admin.node.write({
    entity: "membership",
    kind: "create",
    payload: membership(moId, b, "operator"),
  });
  const seeded = await w.admin.node.syncOnce();
  expect(seeded.push?.rejected ?? []).toEqual([]);

  // the records: a PM schedule and a part on A, a part and two work orders on B
  const stamp = (siteId: string) => ({
    created_at: Date.now(),
    updated_at: Date.now(),
    site_id: siteId,
  });
  const schedule = await w.manager.write({
    entity: "pm_schedule",
    kind: "create",
    payload: {
      ...stamp(a),
      title: `Lubrication ${TAG}`,
      interval_count: 1,
      interval_unit: "month",
      start_at: Date.now() + 30 * 86_400_000,
    },
  });
  const partA = await w.manager.write({
    entity: "part",
    kind: "create",
    payload: { ...stamp(a), code: `${TAG}-A1`, name: `Bearing A ${TAG}`, unit: "pc" },
  });
  await w.manager.syncOnce();
  const partB = await w.admin.node.write({
    entity: "part",
    kind: "create",
    payload: { ...stamp(b), code: `${TAG}-B1`, name: `Seal B ${TAG}`, unit: "pc" },
  });
  const othersOnB = await w.admin.node.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: b, title: `B someone's ${TAG}`, assignee_id: null }),
  });
  const mineOnB = await w.admin.node.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: b, title: `B Mo's ${TAG}`, assignee_id: moId }),
  });
  const onA = await newWorkOrder(w, w.manager, { title: `A open ${TAG}`, assignee_id: null });
  const written = await w.admin.node.syncOnce();
  expect(written.push?.rejected ?? []).toEqual([]);

  const mo = await w.admin.pairNodeFor(moId, { label: `Mo ${TAG} phone` });
  await syncAll([mo, w.manager, w.admin.node]);

  // what the server hands Mo: A's schedule and part and every work order of A; on B only theirs
  const boot = await mo.bootstrap();
  expect(idsOf(boot.states, "pm_schedule")).toContain(schedule.entity_id);
  const parts = idsOf(boot.states, "part");
  expect(parts).toContain(partA.entity_id);
  expect(parts).not.toContain(partB.entity_id);
  const workOrders = idsOf(boot.states, "work_order");
  expect(workOrders).toContain(onA);
  expect(workOrders).toContain(mineOnB.entity_id);
  expect(workOrders).not.toContain(othersOnB.entity_id);

  // on A Mo edits the PM schedule; on B a work order of their own making is refused
  await mo.write({
    entity: "pm_schedule",
    entity_id: schedule.entity_id,
    kind: "update",
    payload: patch({ title: `Lubrication ${TAG} (monthly)` }),
  });
  await mo.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: b, title: `Mo on B ${TAG}`, assignee_id: null }),
  });
  await mo.syncOnce();
  expect(mo.client.attention().map((i) => i.reason)).toEqual([
    expect.stringMatching(/operator may not create work orders/),
  ]);
  const accepted = await w.admin.states();
  expect(
    accepted.find((s) => s.entity === "pm_schedule" && s.entity_id === schedule.entity_id)?.fields
      .title,
  ).toBe(`Lubrication ${TAG} (monthly)`);

  // the browser says the same: Parts has A's part and not B's; B's other work order never shows
  const { context, page } = await openBrowserAs(browser, await w.admin.createInvite(moId));
  await waitForRecord(page, "work_order", mineOnB.entity_id);
  await waitForRecord(page, "part", partA.entity_id);
  expect(await hooks(page).get("part", partB.entity_id)).toBeNull();
  expect(await hooks(page).get("work_order", othersOnB.entity_id)).toBeNull();
  await page.goto("/parts");
  await expect(page.getByText(`Bearing A ${TAG}`)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(`Seal B ${TAG}`)).toHaveCount(0);
  // B's own work order: the operator's Start, no Edit
  await page.goto(`/work-orders/${mineOnB.entity_id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`B Mo's ${TAG}`, {
    timeout: 20_000,
  });
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Edit" })).toHaveCount(0);
  // A's work order: every manager's action
  await page.goto(`/work-orders/${onA}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`A open ${TAG}`, {
    timeout: 20_000,
  });
  await expect(page.getByRole("link", { name: "Edit" })).toBeVisible();
  await context.close();
});

test("(68.1) a viewer opens a work order and finds no Start, Edit or comment; the server refuses their writes", async ({
  browser,
}) => {
  const w = world();
  const viewerId = await w.admin.createPerson(`Val ${TAG}`, "viewer", w.site_id);
  const wo = await newWorkOrder(w, w.manager, {
    title: `Guard check ${TAG}`,
    assignee_id: viewerId,
  });
  const { context, page } = await openBrowserAs(browser, await w.admin.createInvite(viewerId));
  await waitForRecord(page, "work_order", wo);
  await page.goto(`/work-orders/${wo}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Guard check ${TAG}`, {
    timeout: 20_000,
  });
  await expect(page.getByTestId("view-only").first()).toBeVisible();
  // the PDF is a read: a row of the page's ⋯ menu (contracts §184.1)
  await page.getByTestId("page-menu").click();
  await expect(page.getByRole("menuitem", { name: "PDF", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Edit" })).toHaveCount(0);
  await expect(page.getByTestId("wo-composer")).toHaveCount(0);
  expect(await hooks(page).pending()).toEqual([]);
  await context.close();

  // the server: a viewer's comment and Start through a phone are refused, nothing left queued
  const phone: EmulatedNode = await w.admin.pairNodeFor(viewerId, { label: `Val ${TAG} phone` });
  await phone.write({ entity: "comment", kind: "append", payload: comment(phone, wo, "seen") });
  await phone.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: patch({ status: "in_progress" }),
  });
  await phone.syncOnce();
  const reasons = phone.client.attention().map((i) => i.reason);
  expect(reasons).toHaveLength(2);
  expect(reasons.some((r) => /viewer may not append comment/.test(r))).toBe(true);
  expect(reasons.some((r) => /viewer may not update work_order/.test(r))).toBe(true);
  expect(phone.client.pendingOps()).toEqual([]);
  await syncAll(w.all);
});
