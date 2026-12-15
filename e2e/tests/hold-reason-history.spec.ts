// The hold reason of our own on the transition row (contracts §112) against the real server, on the
// smoke server (ports 9360–9364 of track HR): a manager adds a hold reason in Settings → Hold
// reasons, the technician on a phone-sized screen holds a work order for it and starts it again,
// and the Timeline still says «On hold · {reason}» — on the phone and on the desktop — after the work
// order has left the hold and cleared its own reason; the server's row carries `reason_def_id`;
// deleting the reason afterwards leaves the name, marked as removed; the work order's PDF answers.

import { expect, test } from "@playwright/test";
import {
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  sessionToken,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("HR", SMOKE_URL, SMOKE_ADMIN_FILE);

test("a hold for a reason of our own stays named in the Timeline after Resume, shows (removed) after a delete, and the PDF answers", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const title = `Pump swap ${p.tag}`;
  const reason = `Waiting for the crane ${p.tag}`;

  const admin = await nodeFor(p, adminId, `Admin ${p.tag} phone`);
  const t = now();
  const wo = await admin.write({
    entity: "work_order",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: p.site_id,
      title,
      assignee_id: techId,
    },
  });
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? [], "the seed was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    // The manager adds a hold reason for the site.
    await desk.page.goto("/settings/hold-reasons");
    await desk.page.getByTestId("hold-reason-label").fill(reason);
    await desk.page.getByTestId("hold-reason-scope").selectOption(p.site_id);
    await desk.page.getByTestId("hold-reason-add").click();
    await expect(
      desk.page
        .getByTestId("hold-reasons")
        .getByTestId("hold-reason-row")
        .filter({ hasText: reason }),
    ).toHaveCount(1);
    await waitForConfirmed(desk.page);

    // The technician starts the work order, holds it for that reason, then starts it again.
    await tech.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(tech.page, "work_order", wo.entity_id);
    const bar = tech.page.getByTestId("wo-actions");
    await bar.locator('[data-action="in_progress"]').click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");
    await bar.getByRole("button", { name: "Hold" }).click();
    const select = tech.page.getByTestId("wo-hold-reason-select");
    await expect(select.locator("option", { hasText: reason })).toHaveCount(1, {
      timeout: 30_000,
    });
    await select.selectOption({ label: reason });
    await tech.page.getByRole("button", { name: "Confirm hold" }).click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-hold-reason")).toHaveText(reason);
    await expect(tech.page.getByTestId("wo-timeline")).toContainText(
      `In progress → On hold · ${reason}`,
    );
    await bar.locator('[data-action="in_progress"]').click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");

    // The work order has forgotten the reason; the history has not (the phone, then the desk).
    await expect(tech.page.getByTestId("wo-hold-reason")).toHaveCount(0);
    await expect(tech.page.getByTestId("wo-timeline")).toContainText(
      `In progress → On hold · ${reason}`,
    );
    await expect(tech.page.getByTestId("wo-timeline")).not.toContainText("On hold · Other");
    await desk.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(desk.page, "work_order", wo.entity_id);
    await expect(desk.page.getByTestId("wo-timeline")).toContainText(
      `In progress → On hold · ${reason}`,
      { timeout: 30_000 },
    );

    // The server's row carries the reason.
    const rows = (await statesOf(admin)).filter(
      (s) => s.entity === "wo_status_transition" && s.fields.work_order_id === wo.entity_id,
    );
    const hold = rows.find((s) => s.fields.to_status === "on_hold");
    expect(hold?.fields.reason).toBe("other");
    const defId = hold?.fields.reason_def_id;
    expect(typeof defId).toBe("string");
    expect(
      rows
        .filter((s) => s.fields.to_status !== "on_hold")
        .every((s) => s.fields.reason_def_id === undefined || s.fields.reason_def_id === null),
    ).toBe(true);

    // The sheet of paper answers (the text itself is the server test's).
    const token = await sessionToken(desk.page);
    const pdf = await desk.page.request.get(`/api/work-orders/${wo.entity_id}/pdf?lang=en`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");

    // The manager deletes the reason: the Timeline keeps its name, marked as removed.
    await desk.page.goto("/settings/hold-reasons");
    const row = desk.page.getByTestId("hold-reasons").getByRole("row").filter({ hasText: reason });
    await row.getByRole("button", { name: "Delete" }).click();
    await desk.page
      .getByTestId("hold-reason-delete")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await waitForConfirmed(desk.page);
    await desk.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(desk.page, "work_order", wo.entity_id);
    await expect(desk.page.getByTestId("wo-timeline")).toContainText(
      `In progress → On hold · ${reason} (removed)`,
      { timeout: 30_000 },
    );
  } finally {
    await desk.context.close();
    await tech.context.close();
  }
});
