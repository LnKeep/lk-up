// Approvals and configurable hold reasons (contracts §78) against the real server, in a project of
// its own after the other smoke specs (it sets `approval_over` on the whole smoke org, which would
// hold their starts; it lifts it at the end): an administrator sets the threshold and the
// technician's rate; a technician on a phone-sized screen cannot start a work order whose expected
// cost is over it and asks for approval; a manager on the desktop sees it on the home board and the
// filtered list and approves; the server puts the work order back to Open and the technician
// starts it. A manager adds a hold reason in Settings → Hold reasons, the technician holds the work
// order for it, the card, the list and the export name it.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import type { EmulatedNode } from "./sync/node.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("AP", SMOKE_URL, SMOKE_ADMIN_FILE);

/** The org's settings with `approval_over` set (or removed for null), through the admin's node. */
async function setThreshold(admin: EmulatedNode, orgId: string, value: number | null) {
  await admin.syncOnce();
  const org = admin.get("org", orgId);
  const raw = org?.fields.settings;
  const settings: Record<string, unknown> =
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  delete settings.approval_over;
  if (value !== null) settings.approval_over = value;
  await admin.write({
    entity: "org",
    entity_id: orgId,
    kind: "update",
    payload: {
      settings: Object.keys(settings).length > 0 ? settings : null,
      updated_at: now(),
    },
  });
  const out = await admin.syncOnce();
  expect(out.push?.rejected ?? [], "the org settings were refused").toEqual([]);
}

test("a technician asks instead of starting, a manager approves, the server puts it back to Open; a hold reason of our own on the card, the list and the export", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const title = `Gearbox rebuild ${p.tag}`;
  const reason = `QA hold ${p.tag}`;

  // 50 hours at 2000 an hour = 100 000, over a threshold of 50 000 that no other smoke work order
  // reaches.
  const admin = await nodeFor(p, adminId, `Admin ${p.tag} phone`);
  await admin.write({
    entity: "person",
    entity_id: techId,
    kind: "update",
    payload: { hourly_rate: 2000, updated_at: now() },
  });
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
      estimate_min: 3000,
    },
  });
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? [], "the seed was refused").toEqual([]);
  await setThreshold(admin, p.org_id, 50_000);

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    // The technician's card: no Start, Ask for approval instead.
    await tech.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(tech.page, "work_order", wo.entity_id);
    await expect(tech.page.getByTestId("wo-approval-state")).toHaveText(
      /^Needs approval: expected .*100,000\.00 over .*50,000\.00$/,
      { timeout: 30_000 },
    );
    const bar = tech.page.getByTestId("wo-actions");
    await expect(bar.locator('[data-action="in_progress"]')).toHaveCount(0);
    await bar.getByTestId("wo-ask-approval").click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("On hold");
    await expect(tech.page.getByTestId("wo-approval-state")).toHaveText(/^Waiting for approval/);
    await expect(bar.getByTestId("wo-ask-approval")).toHaveCount(0);

    // The manager: the home board's line, the filtered list, Approve.
    await desk.page.goto("/");
    const line = desk.page.getByTestId("home-approvals");
    await expect(line).toContainText("Waiting for approval:", { timeout: 30_000 });
    await line.getByRole("link", { name: "Review" }).click();
    await expect(desk.page).toHaveURL(/\/work-orders\?approval=waiting$/);
    await waitForRecord(desk.page, "work_order", wo.entity_id);
    await desk.page.getByRole("link", { name: title }).click();
    await expect(desk.page.getByTestId("wo-approval-state")).toHaveText(
      /^Waiting for approval: expected .*100,000\.00$/,
    );
    await desk.page.getByTestId("wo-approve").click();
    await waitForConfirmed(desk.page);

    // The server takes it back to Open; the technician starts it.
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Open", { timeout: 30_000 });
    await expect(tech.page.getByTestId("wo-approval-state")).toHaveText(/^Approved up to /);
    await bar.locator('[data-action="in_progress"]').click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");

    // A hold reason of our own, made by the manager for the site…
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

    // … the technician holds the work order for it…
    await bar.getByRole("button", { name: "Hold" }).click();
    const select = tech.page.getByTestId("wo-hold-reason-select");
    await expect(select.locator("option", { hasText: reason })).toHaveCount(1, {
      timeout: 30_000,
    });
    await select.selectOption({ label: reason });
    await tech.page.getByRole("button", { name: "Confirm hold" }).click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-hold-reason")).toHaveText(reason);

    // … the manager's list shows it in the Hold reason column, the export by name.
    await desk.page.goto("/work-orders?status=on_hold");
    await waitForRecord(desk.page, "work_order", wo.entity_id);
    await expect(
      desk.page.getByRole("row").filter({ hasText: title }).getByTestId("wo-list-hold"),
    ).toHaveText(reason, { timeout: 30_000 });
    const token = await sessionToken(desk.page);
    const csv = await desk.page.request.get("/api/export/work-orders.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(csv.status()).toBe(200);
    const lines = (await csv.text()).replace(/^﻿/, "").split("\r\n");
    const header = lines[0]?.split(",") ?? [];
    const row = lines.find((l) => l.includes(wo.entity_id))?.split(",") ?? [];
    expect(header.indexOf("hold_reason_label")).toBe(header.indexOf("template") + 1);
    expect(row[header.indexOf("hold_reason")]).toBe("other");
    expect(row[header.indexOf("hold_reason_label")]).toBe(reason);
  } finally {
    await setThreshold(admin, p.org_id, null);
    await desk.context.close();
    await tech.context.close();
  }
});
