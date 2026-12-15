// Helpers, labour and cost (plan 4.2, 4.4; contracts §40) against the real server: the admin sets
// a technician's hourly rate, opens a work order assigned to themselves and names the technician a
// helper; the helper (their own browser) logs an hour and a half and finishes the work order; a
// manager (a third browser) sees the helper chip, the labour and the total on the work order's
// page, and the work-orders export carries helpers, hours and the cost.

import { readFileSync } from "node:fs";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(
  page: Page,
  name: string,
  role: string,
): Promise<{ person_id: string; code: string }> {
  const headers = { Authorization: `Bearer ${smokeAdmin().token}` };
  const created = await page.request.post("/api/admin/people", { headers, data: { name, role } });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return { person_id, code: ((await invite.json()) as { code: string }).code };
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });
}

test.beforeEach(() => {
  serverOnly();
});

test("a helper logs time and closes the work order; the total shows on the manager's desktop and in the export", async ({
  page,
  browser,
}) => {
  test.slow(); // three browser contexts
  const admin = smokeAdmin();
  const tom = await personWithInvite(page, `Tom ${RUN}`, "technician");
  const mia = await personWithInvite(page, `Mia ${RUN}`, "manager");

  // The administrator: Tom's hourly rate on his page, then a work order assigned to themselves.
  await signIn(page);
  await page.goto(`/settings/people/${tom.person_id}`);
  const profile = page.getByRole("form", { name: "Profile" });
  await expect(profile.getByLabel(/^Hourly rate/)).toBeEnabled();
  await profile.getByLabel(/^Hourly rate/).fill("36");
  await profile.getByRole("button", { name: "Save" }).click();
  await synced(page);

  const title = `E2E ${RUN} rotor bearing change`;
  const created = await page.request.post("/api/admin/work-orders", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { title, priority: "high", assignee_id: admin.person_id },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  const wo = (await created.json()) as { work_order_id: string; number: string };

  // Time & cost: the assignee names Tom a helper (one update of helper_ids).
  await page.goto(`/work-orders/${wo.work_order_id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  const section = page.getByTestId("wo-cost");
  await expect(section.getByTestId("wo-total")).toHaveText("$0.00");
  await section.getByRole("button", { name: "Edit helpers…" }).click();
  const sheet = section.getByRole("form", { name: "Helpers" });
  await sheet.getByLabel(`Tom ${RUN}`).check();
  await sheet.getByRole("button", { name: "Save helpers" }).click();
  await expect(section.getByTestId("wo-helper")).toHaveText(`Tom ${RUN}`);
  await synced(page);

  // Tom, in his own browser: the work order is his to help on — he logs 1:30 and finishes it.
  const tomContext: BrowserContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const tomPage = await tomContext.newPage();
  try {
    await signInWith(tomPage, tom.code);
    await tomPage.goto(`/work-orders/${wo.work_order_id}`);
    await expect(tomPage.getByRole("heading", { level: 1 })).toHaveText(title, {
      timeout: 20_000,
    });
    const tomSection = tomPage.getByTestId("wo-cost");
    await expect(tomSection.getByTestId("wo-helper")).toHaveText(`Tom ${RUN}`, {
      timeout: 20_000,
    });
    // a helper does not edit the helpers, and retracts nothing
    await expect(tomSection.getByRole("button", { name: "Edit helpers…" })).toHaveCount(0);
    await tomSection.getByRole("button", { name: "Log time…" }).click();
    const form = tomSection.getByRole("form", { name: "Log time" });
    await expect(form.getByLabel("Whose time")).toHaveValue(tom.person_id);
    // two number-pad fields (the phone's pad has no colon, phone test 0.13.0): 1 h 30 min
    const worked = form.getByRole("group", { name: "Time worked" });
    await worked.getByLabel("hours").fill("1");
    await worked.getByLabel("minutes").fill("30");
    await form.getByLabel(/^Note/).fill("Bearing out, new one pressed in");
    await form.getByRole("button", { name: "Save time" }).click();
    const entry = tomSection.getByTestId("wo-labor-entry");
    await expect(entry).toHaveCount(1);
    await expect(entry).toContainText(`Tom ${RUN} · 1:30`);
    await expect(entry).toContainText("$36.00/h");
    await expect(entry).toContainText("$54.00");
    await expect(tomSection.getByRole("button", { name: "Retract" })).toHaveCount(0);
    await expect(tomSection.getByTestId("wo-total-labor")).toHaveText("1:30 · $54.00");
    await expect(tomSection.getByTestId("wo-total")).toHaveText("$54.00");

    // the helper moves the work order like the assignee
    const bar = tomPage.getByTestId("wo-actions");
    await bar.getByRole("button", { name: "Start", exact: true }).click();
    await expect(tomPage.getByTestId("wo-status")).toHaveText("In progress");
    await expect(bar.getByRole("button", { name: "Done" })).toBeEnabled();
    await bar.getByRole("button", { name: "Done" }).click();
    await bar.getByLabel(/^Cause\s*(optional)?$/).fill("Worn bearing");
    await bar.getByRole("button", { name: "Confirm done" }).click();
    await expect(tomPage.getByTestId("wo-status")).toHaveText("Done");
    await synced(tomPage);
  } finally {
    await tomContext.close();
  }

  // The manager's desktop: the chip, the entry and the total, as the server holds them.
  const miaContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const miaPage = await miaContext.newPage();
  try {
    await signInWith(miaPage, mia.code);
    await miaPage.goto(`/work-orders/${wo.work_order_id}`);
    await expect(miaPage.getByRole("heading", { level: 1 })).toHaveText(title, {
      timeout: 20_000,
    });
    await expect(miaPage.getByTestId("wo-status")).toHaveText("Done");
    const miaSection = miaPage.getByTestId("wo-cost");
    await expect(miaSection.getByTestId("wo-helper")).toHaveText(`Tom ${RUN}`, {
      timeout: 20_000,
    });
    await expect(miaSection.getByTestId("wo-labor-entry")).toContainText("1:30");
    await expect(miaSection.getByTestId("wo-total-labor")).toHaveText("1:30 · $54.00");
    await expect(miaSection.getByTestId("wo-total")).toHaveText("$54.00");
    await expect(miaSection.getByTestId("wo-total-incomplete")).toHaveCount(0);
    // a manager may retract
    await expect(miaSection.getByRole("button", { name: "Retract" })).toHaveCount(1);

    // the export: helpers, hours and cost on the work order; the labour dataset has the entry
    const token = await miaPage.evaluate(() => localStorage.getItem("lkup.session_token"));
    const headers = { Authorization: `Bearer ${token}` };
    const csv = await miaPage.request.get("/api/export/work-orders.csv", { headers });
    expect(csv.status()).toBe(200);
    const line = (await csv.text()).split("\r\n").find((l) => l.includes(wo.work_order_id));
    expect(line, "the work order's CSV line").toBeDefined();
    // contracts §69.4, §77.4, §78.5, §82, §89.2, §97.3: the team, template, hold reason label,
    // external ref, reported, scan and parent columns (empty here) sit between the costs and the
    // id (§97.3's parent added one more empty cell)
    expect(line).toContain(`,Tom ${RUN},1.50,,54.00,,,54.00,,,,,,,,${wo.work_order_id}`);
    // contracts §122.13: `gl_code` follows the id (empty here: the work order has no category),
    // §169.5: `quick_fix` closes the row (empty: not a quick fix)
    expect(line?.endsWith(`,${wo.work_order_id},,`)).toBe(true);
    const labor = await miaPage.request.get("/api/export/labor.json", { headers });
    expect(labor.status()).toBe(200);
    const rows = ((await labor.json()) as { rows: Array<Record<string, unknown>> }).rows.filter(
      (r) => r.work_order_id === wo.work_order_id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ person_id: tom.person_id, minutes: 90, rate_at: 36 });
  } finally {
    await miaContext.close();
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the time form: hours and minutes on the number pad, the Day field inside the column", async ({
    page,
  }) => {
    const admin = smokeAdmin();
    const created = await page.request.post("/api/admin/work-orders", {
      headers: { Authorization: `Bearer ${admin.token}` },
      data: { title: `E2E ${RUN} phone time`, priority: "low", assignee_id: admin.person_id },
    });
    expect(created.status(), "POST /api/admin/work-orders").toBe(201);
    const wo = (await created.json()) as { work_order_id: string };
    await signIn(page);
    await page.goto(`/work-orders/${wo.work_order_id}`);
    const section = page.getByTestId("wo-cost");
    await section.getByRole("button", { name: "Log time…" }).click();
    const form = section.getByRole("form", { name: "Log time" });
    const worked = form.getByRole("group", { name: "Time worked" });
    for (const unit of ["hours", "minutes"]) {
      await expect(worked.getByLabel(unit)).toHaveAttribute("inputmode", "numeric");
    }
    await expect(form.getByText(/1:30/)).toHaveCount(0);
    // phone test 0.13.0: the Day field ran past the right edge at iPhone width
    const day = await form.getByLabel("Day", { exact: true }).boundingBox();
    const box = await form.boundingBox();
    expect(day && box).toBeTruthy();
    expect((day?.x ?? 0) + (day?.width ?? 0)).toBeLessThanOrEqual(
      (box?.x ?? 0) + (box?.width ?? 0) + 0.5,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await worked.getByLabel("minutes").fill("45");
    await form.getByRole("button", { name: "Save time" }).click();
    await expect(section.getByTestId("wo-labor-entry")).toContainText("0:45");
    await synced(page);
  });
});
