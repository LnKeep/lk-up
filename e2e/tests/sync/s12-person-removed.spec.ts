// Scenario 12 (contracts §127): a removed person and a person without a site, on the real server and the
// real web app.
//
// (a) The administrator removes a technician on his page in a browser; the dialog lists the technician's
//     phone with the change it had not sent. The phone's next round ends on /sign-in with the removed
//     notice, signed out, its copy of the plant gone and its queue discarded; the server holds no live
//     session of his, his node is neither revoked nor forgotten, and the audit says what ended.
// (b) An old-style op — only the person's delete, from the administrator's emulated node: the person's
//     emulated node meets `401 person_removed` and their browser ends in the removed state.
// (c) A technician loses her only membership: her browser shows «No access to any site», holds only her
//     person row, and the change she makes meanwhile waits in Needs attention; the administrator adds her
//     to the same site and after her next sync the screen is gone and her work order is back.
// (d) Remove person and Revoke on the same phone, with a change it had not sent (review H1): the server
//     answers person_removed before node_revoked, so the phone ends signed out with the notice and an
//     empty replica instead of staying on the whole plant.

import { expect, test } from "@playwright/test";
import { hooks, openBrowserAs, waitForConfirmed, waitForRecord } from "./browser.ts";
import { deletion, newWorkOrder, useWorld } from "./world.ts";

const world = useWorld("s12");

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

interface AuditBody {
  events: Array<{ what: string; who: string | null; node: string | null; detail: unknown }>;
}
interface SessionsBody {
  sessions: Array<{ id: string }>;
}

test("(12a) Remove person on the page: the phone signs out and discards, the server ends the rest", async ({
  browser,
}) => {
  const w = world();
  const tom = await w.admin.createPerson("Technician s12 removed", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tom, title: "Tom's pump" });

  // Tom's phone: a browser at a phone's size, synced.
  const phone = await openBrowserAs(browser, await w.admin.createInvite(tom), { context: PHONE });
  const h = hooks(phone.page);
  expect(await h.personId()).toBe(tom);
  await waitForRecord(phone.page, "work_order", wo);

  // One change he makes does not reach the server: the push is cut after the server has seen the
  // device's queue (the request carries `X-Lkup-Unsynced: 1`; it goes through empty).
  await phone.page.route("**/sync/push", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
    await route.fetch({ postData: JSON.stringify({ ...body, ops: [] }) }).catch(() => undefined);
    // `unroute` below may come while this push waits for its answer: Playwright then lets the
    // request go on by itself, and an abort of it throws «Route is already handled!».
    await route.abort().catch(() => undefined);
  });
  await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { title: "Tom's change, never sent" },
  });
  await expect
    .poll(
      async () =>
        (await w.admin.nodes()).nodes.find((n) => n.person_id === tom && n.kind === "browser")
          ?.last_unsynced,
      { timeout: 20_000, message: "the server never learned of the device's unsent change" },
    )
    .toBe(1);
  const nodesBefore = (await w.admin.nodes()).nodes.filter((n) => n.person_id === tom);
  expect(nodesBefore).toHaveLength(1);

  // The administrator, in a browser, removes Tom on his page.
  const office = await openBrowserAs(browser, await w.admin.createInvite(w.admin.node.person_id));
  await office.page.goto(`/settings/people/${tom}`);
  await office.page.getByRole("button", { name: "Remove person" }).click();
  const dialog = office.page.getByRole("dialog", { name: "Remove Technician s12 removed?" });
  await expect(dialog).toContainText("is signed out on all their devices");
  await expect(dialog).toContainText("A removed person cannot be added back");
  const unsent = dialog.getByTestId("remove-unsent");
  await expect(unsent).toContainText("Changes not sent yet from their devices will be lost");
  await expect(unsent.getByRole("listitem")).toHaveCount(1);
  await expect(unsent.getByRole("listitem").first()).toContainText("— up to 1 change, last seen");
  await dialog.getByRole("button", { name: "Remove person" }).click();
  await expect(office.page.getByRole("heading", { level: 1, name: "People" })).toBeVisible();
  await expect
    .poll(
      async () =>
        (await w.admin.states()).some(
          (s) =>
            s.entity === "person" &&
            s.entity_id === tom &&
            s.cls === "editable" &&
            s.fields.deleted_at,
        ),
      { timeout: 20_000 },
    )
    .toBe(true);

  // Tom's phone, online again: its next round ends on /sign-in with the notice.
  await phone.page.unroute("**/sync/push");
  await h.syncNow().catch(() => undefined);
  await expect(phone.page).toHaveURL(/\/sign-in$/);
  const notice = phone.page.getByTestId("forgotten-notice");
  await expect(notice).toContainText("An administrator removed you from this plant.");
  await expect(notice).toContainText(
    "1 change made here had not reached the server and was discarded.",
  );
  expect(await h.personId()).toBeNull();
  expect(await h.activeActor()).toBeNull();
  expect(await h.get("work_order", wo)).toBeNull();
  expect(await h.pending()).toEqual([]);
  expect(await h.sealed()).toEqual([]);
  expect(await h.replicaKeys()).toEqual([]);

  // The server: no live session of his, his node is neither revoked nor forgotten, the audit says what ended.
  const sessions = await w.stand.expect<SessionsBody>(
    "GET",
    `/api/admin/sessions?person_id=${tom}`,
    { token: w.admin.node.token },
  );
  expect(sessions.sessions).toEqual([]);
  const nodesAfter = (await w.admin.nodes()).nodes.filter((n) => n.person_id === tom);
  expect(nodesAfter.map((n) => n.node_id)).toEqual(nodesBefore.map((n) => n.node_id));
  expect(nodesAfter[0]).toMatchObject({ revoked_at: null, forgotten_at: null });
  const audit = await w.stand.expect<AuditBody>("GET", "/api/admin/audit?limit=200", {
    token: w.admin.node.token,
  });
  const removed = audit.events.filter(
    (e) => e.what === "person_removed" && (e.detail as { person_id?: string }).person_id === tom,
  );
  expect(removed).toHaveLength(1);
  expect(removed[0]?.who).toBe(w.admin.node.person_id);
  expect(removed[0]?.detail).toMatchObject({ sessions_ended: 1, tokens_revoked: 0 });
  await phone.context.close();
  await office.context.close();
});

test("(12b) an old-style op deletes only the person: the emulated node meets 401 person_removed, the browser signs out", async ({
  browser,
}) => {
  const w = world();
  const node = await w.admin.pairPerson("Technician s12 direct", "technician", w.site_id);
  const tom2 = node.person_id;
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tom2, title: "Tom2's pump" });
  await node.syncOnce();
  const phone = await openBrowserAs(browser, await w.admin.createInvite(tom2), { context: PHONE });
  const h = hooks(phone.page);
  await waitForRecord(phone.page, "work_order", wo);

  // The administrator's emulated node pushes the person's delete and nothing else (the memberships stay live).
  await w.admin.node.write({
    entity: "person",
    entity_id: tom2,
    kind: "delete",
    payload: deletion(),
  });
  const pushed = await w.admin.node.syncOnce();
  expect(pushed.push?.rejected ?? []).toEqual([]);
  expect(await w.admin.membershipOf(tom2, w.site_id)).toBeDefined();

  // The emulated node's pull is 401 with the reason; so is its session.
  const pull = await node.pullRaw(node.client.confirmed_seq, node.client.cursor);
  expect(pull.status).toBe(401);
  expect(pull.body).toMatchObject({ error: "unauthorized", reason: "person_removed" });
  expect((await node.sessionRaw()).status).toBe(401);

  // The browser ends in the removed state with an empty replica.
  await h.syncNow().catch(() => undefined);
  await expect(phone.page).toHaveURL(/\/sign-in$/);
  await expect(phone.page.getByTestId("forgotten-notice")).toContainText(
    "An administrator removed you from this plant.",
  );
  expect(await h.get("work_order", wo)).toBeNull();
  expect(await h.replicaKeys()).toEqual([]);
  expect(await h.pending()).toEqual([]);
  await phone.context.close();
});

test("(12c) a technician loses her only membership: «No access to any site», only her own row, a change in Needs attention; added back to the same site, everything returns", async ({
  browser,
}) => {
  const w = world();
  const vera = await w.admin.createPerson("Technician s12 vera", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: vera, title: "Vera's pump" });
  const session = await openBrowserAs(browser, await w.admin.createInvite(vera), {
    context: PHONE,
  });
  const v = session.page;
  const h = hooks(v);
  await waitForRecord(v, "work_order", wo);
  await waitForConfirmed(v);

  // The administrator removes her only membership (a plain op, her person stays).
  const membership = await w.admin.membershipOf(vera, w.site_id);
  expect(membership, "her membership is in the admin's projection").toBeDefined();
  await w.admin.node.write({
    entity: "membership",
    entity_id: membership?.entity_id ?? "",
    kind: "delete",
    payload: deletion(),
  });
  expect((await w.admin.node.syncOnce()).push?.rejected ?? []).toEqual([]);

  // Her browser's next sync: the screen, and a replica of her own row alone.
  await h.syncNow();
  await expect(v.getByTestId("no-site-access")).toBeVisible();
  await expect(v.getByRole("heading", { level: 1, name: "No access to any site" })).toBeVisible();
  expect(await h.replicaKeys()).toEqual([`person/${vera}`]);
  expect(await h.get("work_order", wo)).toBeNull();
  // Still signed in: the session is hers, only the plant is gone.
  expect(await h.personId()).toBe(vera);

  // A change she makes meanwhile is refused by the server and waits in Needs attention.
  const refused = await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { title: "Vera writes without a site" },
  });
  await h.syncNow().catch(() => undefined);
  await expect
    .poll(async () => (await h.attention()).map((i) => i.op.op_id))
    .toEqual([refused.op_id]);
  expect(await h.pending()).toEqual([]);
  await expect(v.getByTestId("no-site-refused")).toContainText(
    "1 change made on this device was refused",
  );

  // The administrator adds her to the same site (a new membership row for the same pair).
  await w.admin.node.write({
    entity: "membership",
    kind: "create",
    payload: { person_id: vera, site_id: w.site_id, role: "technician" },
  });
  const added = await w.admin.node.syncOnce();
  expect(added.push?.rejected ?? []).toEqual([]);

  // After her sync the screen is gone and her work order is back. (The live channel may have told her
  // device already; the explicit sync is what a person presses.)
  await h.syncNow();
  await expect(v.getByTestId("no-site-access")).toHaveCount(0);
  await waitForRecord(v, "work_order", wo);
  expect((await h.replicaKeys()).length).toBeGreaterThan(1);
  await session.context.close();
});

test("(12d) Remove person and Revoke on the same phone, with a change not sent: it ends signed out, with the notice, the replica gone", async ({
  browser,
}) => {
  const w = world();
  const tom = await w.admin.createPerson("Technician s12 revoked", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, { assignee_id: tom, title: "Tom's second pump" });
  const phone = await openBrowserAs(browser, await w.admin.createInvite(tom), { context: PHONE });
  const h = hooks(phone.page);
  await waitForRecord(phone.page, "work_order", wo);

  // A change that never reaches the server (the push is cut after the server has seen the queue).
  await phone.page.route("**/sync/push", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
    await route.fetch({ postData: JSON.stringify({ ...body, ops: [] }) }).catch(() => undefined);
    // `unroute` below may come while this push waits for its answer: Playwright then lets the
    // request go on by itself, and an abort of it throws «Route is already handled!».
    await route.abort().catch(() => undefined);
  });
  await h.write({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { title: "Tom's change, never sent" },
  });
  await expect
    .poll(
      async () =>
        (await w.admin.nodes()).nodes.find((n) => n.person_id === tom && n.kind === "browser")
          ?.last_unsynced,
      { timeout: 20_000, message: "the server never learned of the device's unsent change" },
    )
    .toBe(1);
  const node = (await w.admin.nodes()).nodes.find((n) => n.person_id === tom);
  expect(node).toBeDefined();

  // The administrator removes Tom (the page's ops: his memberships, then the person) and revokes his phone.
  const membership = await w.admin.membershipOf(tom, w.site_id);
  expect(membership).toBeDefined();
  await w.admin.node.write({
    entity: "membership",
    entity_id: membership?.entity_id ?? "",
    kind: "delete",
    payload: deletion(),
  });
  await w.admin.node.write({
    entity: "person",
    entity_id: tom,
    kind: "delete",
    payload: deletion(),
  });
  expect((await w.admin.node.syncOnce()).push?.rejected ?? []).toEqual([]);
  await w.admin.revokeNode(node?.node_id ?? "");

  // The phone, online again: the server tells it it was removed (not that it was revoked).
  await phone.page.unroute("**/sync/push");
  await h.syncNow().catch(() => undefined);
  await expect(phone.page).toHaveURL(/\/sign-in$/);
  const notice = phone.page.getByTestId("forgotten-notice");
  await expect(notice).toContainText("An administrator removed you from this plant.");
  await expect(notice).toContainText(
    "1 change made here had not reached the server and was discarded.",
  );
  expect(await h.personId()).toBeNull();
  expect(await h.get("work_order", wo)).toBeNull();
  expect(await h.pending()).toEqual([]);
  expect(await h.replicaKeys()).toEqual([]);
  await phone.context.close();
});
