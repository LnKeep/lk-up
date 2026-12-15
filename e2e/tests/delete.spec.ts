// Contracts §46 against the real server, in the smoke project with people of its own: the manager
// deletes a work order and a request in the browser (the dialog, the list, the toast); the
// technician's replica drops them, the record opened by URL says it was deleted, and the bell
// shows no phantom notification for the work order that had been assigned to them (parity: minus
// FX #9); a location with an asset inside is refused — by the dialog in the browser, and by the
// server for a delete pushed past that check, with its reason.

import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("DEL", SMOKE_URL, SMOKE_ADMIN_FILE);

test("the manager deletes a work order and a request; the technician's replica drops them and the bell shows no phantom; a location with an asset is refused with the reason", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const hall = await manager.write({
    entity: "location",
    kind: "create",
    payload: { site_id: p.site_id, name: `Hall ${p.tag}` },
  });
  await manager.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Press ${p.tag}`, `${p.tag}-PRESS`, { location_id: hall.entity_id }),
  });
  const wo = await manager.write({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: p.site_id,
      title: `Grease the chain ${p.tag}`,
      status: "open",
      priority: "medium",
      assignee_id: techId,
    },
  });
  const req = await manager.write({
    entity: "request",
    kind: "create",
    payload: { site_id: p.site_id, title: `Leak at the pump ${p.tag}`, reporter_id: managerId },
  });
  await manager.syncOnce();

  const tech = await browserFor(browser, p, techId, PHONE);
  const desk = await browserFor(browser, p, managerId);
  try {
    // The technician has the work order, and the bell for its assignment (the server's rule).
    await waitForRecord(tech.page, "work_order", wo.entity_id);
    const bell = tech.page.getByTestId("rail-bell");
    await expect(bell.getByTestId("count-badge")).toHaveText("1", { timeout: 20_000 });

    // The manager, on the desk: Delete… the work order — the dialog names it, the list, the toast.
    await desk.page.goto(`/work-orders/${wo.entity_id}`);
    await expect(desk.page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
    const woNumber = (await desk.page.getByTestId("wo-number").textContent()) ?? "";
    await desk.page.getByTestId("delete-action").getByRole("button", { name: "Delete…" }).click();
    const dialog = desk.page.getByTestId("delete-dialog");
    await expect(dialog).toContainText(`Delete ${woNumber}?`);
    await expect(dialog.getByTestId("delete-blockers")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await desk.page.waitForURL((url) => url.pathname === "/work-orders");
    await expect(desk.page.getByTestId("toast")).toHaveText(`${woNumber} deleted`);

    // And the request.
    await desk.page.goto(`/requests/${req.entity_id}`);
    await expect(desk.page.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 15_000 });
    const reqNumber = (await desk.page.getByText(/^REQ-\d+$/).textContent()) ?? "";
    await desk.page.getByTestId("delete-action").getByRole("button", { name: "Delete…" }).click();
    await desk.page
      .getByTestId("delete-dialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await desk.page.waitForURL((url) => url.pathname === "/requests");
    await expect(desk.page.getByTestId("toast")).toHaveText(`${reqNumber} deleted`);
    await waitForConfirmed(desk.page);

    // The technician's replica drops both; the bell shows no phantom for the deleted work order.
    for (const [entity, id] of [
      ["work_order", wo.entity_id],
      ["request", req.entity_id],
    ] as const) {
      await expect
        .poll(
          async () => {
            const s = await hooks(tech.page).get(entity, id);
            return s?.cls === "editable" ? s.fields.deleted_at != null : null;
          },
          {
            timeout: 30_000,
            message: `${entity} never reached the technician's replica as deleted`,
          },
        )
        .toBe(true);
    }
    await expect(bell.getByTestId("count-badge")).toHaveCount(0, { timeout: 20_000 });
    await tech.page.goto("/notifications");
    await expect(tech.page.getByText("No notifications yet")).toBeVisible({ timeout: 15_000 });
    await tech.page.goto(`/work-orders/${wo.entity_id}`);
    const gone = tech.page.getByTestId("deleted-record");
    await expect(gone).toContainText("This record was deleted", { timeout: 15_000 });
    await expect(gone).toContainText(`Manager ${p.tag}`);
    await expect(tech.page.getByTestId("wo-actions")).toHaveCount(0);

    // A location with an asset inside: the dialog says why and offers no Delete …
    await desk.page.goto(`/locations/${hall.entity_id}`);
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(`Hall ${p.tag}`, {
      timeout: 20_000,
    });
    await desk.page.getByTestId("delete-action").getByRole("button", { name: "Delete…" }).click();
    const blocked = desk.page.getByTestId("delete-dialog");
    await expect(blocked.getByTestId("delete-blockers")).toHaveText("Assets placed here: 1");
    await expect(blocked.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await blocked.getByRole("button", { name: "Close" }).click();
    // … and the server refuses a delete pushed past that check (an offline phone), with the reason.
    await manager.write({
      entity: "location",
      entity_id: hall.entity_id,
      kind: "delete",
      payload: {},
    });
    const out = await manager.syncOnce();
    expect(out.push?.rejected.map((r) => r.reason)).toEqual(["delete_has_children: asset"]);
  } finally {
    await tech.context.close();
    await desk.context.close();
  }
});
