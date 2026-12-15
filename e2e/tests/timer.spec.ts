// The work order timer (plan 6.1 П1; contracts §64) against the real server: a technician presses
// Start on a work order assigned to him, then Start timer — the status moves and his timer runs (the ⏱ chip in the
// work order list too); Done stops it in the same batch and writes one labour line with the
// minutes rounded up. On a second work order he starts the timer alone; a manager, in her own
// browser, sees «Tom — running» and stops it: the labour line is Tom's, and Tom's page shows
// the timer stopped.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

function headers() {
  return { Authorization: `Bearer ${smokeAdmin().token}` };
}

async function personWithInvite(
  page: Page,
  name: string,
  role: string,
): Promise<{ person_id: string; code: string }> {
  const created = await page.request.post("/api/admin/people", {
    headers: headers(),
    data: { name, role },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", {
    headers: headers(),
    data: { person_id },
  });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return { person_id, code: ((await invite.json()) as { code: string }).code };
}

async function workOrder(page: Page, title: string, assignee: string): Promise<string> {
  const created = await page.request.post("/api/admin/work-orders", {
    headers: headers(),
    data: { title, priority: "medium", assignee_id: assignee },
  });
  expect(created.status(), "POST /api/admin/work-orders").toBe(201);
  return ((await created.json()) as { work_order_id: string }).work_order_id;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });
}

test.beforeEach(() => {
  serverOnly();
});

test("Start timer runs it, Done logs it; a manager stops another person's timer", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts
  const tom = await personWithInvite(page, `Tom ${RUN}`, "technician");
  const mia = await personWithInvite(page, `Mia ${RUN}`, "manager");
  const firstTitle = `E2E ${RUN} timer belt`;
  const secondTitle = `E2E ${RUN} timer guard`;
  const first = await workOrder(page, firstTitle, tom.person_id);
  const second = await workOrder(page, secondTitle, tom.person_id);

  // Tom: Start moves the status only; Start timer runs his timer (contracts §64.2 as landed).
  await signInWith(page, tom.code);
  await page.goto(`/work-orders/${first}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(firstTitle, {
    timeout: 20_000,
  });
  const section = page.getByTestId("wo-cost");
  await expect(section.getByTestId("timer-start")).toBeVisible();
  const bar = page.getByTestId("wo-actions");
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await expect(section.getByTestId("timer-running")).toHaveCount(0);
  await section.getByTestId("timer-start").click();
  const running = section.getByTestId("timer-running");
  await expect(running).toBeVisible();
  await expect(running.getByTestId("timer-elapsed")).toHaveText("0:00");
  await synced(page);

  // the ⏱ chip on its row of the list
  await page.goto("/work-orders");
  const row = page.getByRole("row").filter({ hasText: firstTitle });
  await expect(row.getByTestId("timer-chip")).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByRole("row").filter({ hasText: secondTitle }).getByTestId("timer-chip"),
  ).toHaveCount(0);

  // Done stops it and logs one line: the seconds it ran are a minute.
  await page.goto(`/work-orders/${first}`);
  await expect(section.getByTestId("timer-running")).toBeVisible({ timeout: 20_000 });
  await bar.getByRole("button", { name: "Done" }).click();
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(section.getByTestId("timer-running")).toHaveCount(0);
  const entry = section.getByTestId("wo-labor-entry");
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText(`Tom ${RUN} · 0:01`);
  await synced(page);

  // The second work order: the timer alone (the status stays open).
  await page.goto(`/work-orders/${second}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(secondTitle, {
    timeout: 20_000,
  });
  await section.getByTestId("timer-start").click();
  await expect(section.getByTestId("timer-running")).toBeVisible();
  await expect(page.getByTestId("wo-status")).toHaveText("Open");
  await synced(page);

  // Mia, the manager, in her own browser: «Tom — running», and she stops it.
  const miaContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const miaPage = await miaContext.newPage();
  try {
    await signInWith(miaPage, mia.code);
    await miaPage.goto(`/work-orders/${second}`);
    await expect(miaPage.getByRole("heading", { level: 1 })).toHaveText(secondTitle, {
      timeout: 20_000,
    });
    const miaSection = miaPage.getByTestId("wo-cost");
    const other = miaSection.getByTestId("timer-other");
    await expect(other).toContainText(`Tom ${RUN} — running`, { timeout: 20_000 });
    await other.getByTestId("timer-other-stop").click();
    await expect(other).toHaveCount(0);
    const line = miaSection.getByTestId("wo-labor-entry");
    await expect(line).toHaveCount(1);
    await expect(line).toContainText(`Tom ${RUN} · 0:01`);
    await expect(line).toContainText(`by Mia ${RUN}`);
    await synced(miaPage);
  } finally {
    await miaContext.close();
  }

  // Tom's page follows: the timer is stopped, the line is his.
  await expect(section.getByTestId("timer-running")).toHaveCount(0, { timeout: 30_000 });
  await expect(section.getByTestId("timer-start")).toBeVisible();
  await expect(section.getByTestId("wo-labor-entry")).toContainText(`Tom ${RUN} · 0:01`);
});
