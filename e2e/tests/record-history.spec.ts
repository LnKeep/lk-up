// The history of a record (plan 6.1 П4; contracts §117) against the real server, on the smoke
// server with people of its own: a manager creates a work order and then changes its priority and
// its assignee; the technician starts it, logs an hour with a rate and finishes it. The manager's
// browser opens History on the work order page: the priority line, the assignee line, the status
// lines, the time entry with its rate. The operator who helps on the work order opens the same
// sheet and finds no rate on the time entry. Offline the sheet says "History needs the server". A
// part's unit cost change shows on the part page's history for the manager.

import { expect, type Page, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("HIS", SMOKE_URL, SMOKE_ADMIN_FILE);

/**
 * Opens the History sheet of the record on the page the browser is on. The work order's History is
 * a row of the page's ⋯ menu (contracts §184.1); the other pages keep the button in their header.
 */
async function openHistory(page: Page, inMenu = false) {
  if (inMenu) await page.getByTestId("page-menu").click();
  await page.getByTestId("record-history").click();
  const sheet = page.getByTestId("history-sheet");
  await expect(sheet).toBeVisible();
  return sheet;
}

test("a work order's history: who changed what and when, the hour with its rate for a manager and without it for an operator; offline it needs the server; a part's cost change", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager");
  const tomId = await createPerson(p, `Tom ${p.tag}`, "technician");
  const anaId = await createPerson(p, `Ana ${p.tag}`, "technician");
  const oliveId = await createPerson(p, `Olive ${p.tag}`, "operator");
  const mia = await nodeFor(p, miaId, `Mia ${p.tag} phone`);
  const tom = await nodeFor(p, tomId, `Tom ${p.tag} phone`);
  const t = now();
  const stamps = { created_at: t, updated_at: t };
  const title = `Press seal ${p.tag}`;

  // The manager creates the work order (Ana's, Olive helping), then changes its priority and its
  // assignee.
  const created = await mia.write({
    entity: "work_order",
    kind: "create",
    payload: {
      ...stamps,
      site_id: p.site_id,
      title,
      type: "corrective",
      status: "open",
      priority: "medium",
      assignee_id: anaId,
      helper_ids: [oliveId],
    },
  });
  const woId = created.entity_id;
  expect((await mia.syncOnce()).push?.rejected ?? []).toEqual([]);
  await mia.write({
    entity: "work_order",
    entity_id: woId,
    kind: "update",
    payload: { priority: "high", assignee_id: tomId },
  });
  expect((await mia.syncOnce()).push?.rejected ?? []).toEqual([]);

  // Tom starts it, logs an hour and a half at 36 an hour, and finishes it.
  await tom.syncOnce();
  const step = async (from: string, to: string, extra: Record<string, unknown> = {}) => {
    await tom.write({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: to, ...extra },
    });
    await tom.write({
      entity: "wo_status_transition",
      kind: "append",
      payload: { work_order_id: woId, from_status: from, to_status: to },
    });
    const out = await tom.syncOnce();
    expect(out.push?.rejected ?? [], `${from} → ${to}`).toEqual([]);
  };
  await step("open", "in_progress");
  await tom.write({
    entity: "labor_entry",
    kind: "append",
    payload: {
      site_id: p.site_id,
      work_order_id: woId,
      person_id: tomId,
      minutes: 90,
      rate_at: 36,
      worked_on: now(),
    },
  });
  expect((await tom.syncOnce()).push?.rejected ?? []).toEqual([]);
  await step("in_progress", "done", { cause: "Worn seal" });
  await mia.syncOnce();

  // The manager's browser: the work order, History, the lines newest first.
  const desk = await browserFor(browser, p, miaId);
  const helper = await browserFor(browser, p, oliveId);
  try {
    await desk.page.goto(`/work-orders/${woId}`);
    await waitForRecord(desk.page, "work_order", woId);
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title, {
      timeout: 30_000,
    });
    const sheet = await openHistory(desk.page, true);
    const lines = sheet.getByTestId("history-line");
    // Created, the manager's edit, Start, the hour, the cause, Done — the status update that only
    // moved the status is the transition line's to say.
    await expect(lines).toHaveCount(6, { timeout: 30_000 });
    const text = (await lines.allTextContents()).join("\n");
    expect(text).toContain("Priority: Medium → High");
    expect(text).toContain(`Assignee: Ana ${p.tag} → Tom ${p.tag}`);
    expect(text).toContain("Status: Open → In progress");
    expect(text).toContain("Status: In progress → Done");
    expect(text).toContain("Time entry added");
    expect(text).toContain("Hourly rate at the time: 36");
    expect(text).toContain("Minutes: 90");
    // Newest first: the last line is the work order's own creation, by the manager's phone.
    const first = lines.last();
    await expect(first.getByTestId("history-what")).toContainText("Created");
    await expect(first.getByTestId("history-who")).toContainText(`Mia ${p.tag}`);
    await expect(first.getByTestId("history-who")).toContainText("Phone");
    await expect(lines.first().getByTestId("history-what")).toContainText(
      "Status: In progress → Done",
    );

    // Offline the sheet needs the server: it says so and shows no line.
    await desk.page.getByTestId("history-close").click();
    await desk.context.setOffline(true);
    await desk.page.getByTestId("page-menu").click();
    await desk.page.getByTestId("record-history").click();
    await expect(desk.page.getByTestId("history-state")).toHaveAttribute("data-state", "offline");
    await expect(desk.page.getByTestId("history-state")).toHaveText(
      "History needs the server. Connect and try again.",
    );
    await expect(desk.page.getByTestId("history-line")).toHaveCount(0);
    await desk.page.getByTestId("history-close").click();
    await desk.context.setOffline(false);

    // The operator who helps on it: the same lines, the hour without its rate.
    await helper.page.goto(`/work-orders/${woId}`);
    await waitForRecord(helper.page, "work_order", woId);
    await expect(helper.page.getByRole("heading", { level: 1 })).toHaveText(title, {
      timeout: 30_000,
    });
    const operatorSheet = await openHistory(helper.page, true);
    const operatorLines = operatorSheet.getByTestId("history-line");
    await expect(operatorLines.filter({ hasText: "Time entry added" })).toHaveCount(1, {
      timeout: 30_000,
    });
    const operatorText = (await operatorLines.allTextContents()).join("\n");
    expect(operatorText).toContain("Minutes: 90");
    expect(operatorText).not.toContain("Hourly rate");
    // no value of 36 under any label (a bare «36» also sits in times, numbers and the run's tag)
    expect(operatorText).not.toMatch(/: 36\b/);
    expect(operatorText).toContain("Priority: Medium → High");
    await expect(operatorSheet.locator('[data-field="rate_at"]')).toHaveCount(0);
    await helper.page.getByTestId("history-close").click();

    // A part's unit cost changes; the manager's history of the part says so.
    const part = await mia.write({
      entity: "part",
      kind: "create",
      payload: {
        ...stamps,
        site_id: p.site_id,
        name: `Seal kit ${p.tag}`,
        unit: "pc",
        unit_cost: 4.5,
      },
    });
    expect((await mia.syncOnce()).push?.rejected ?? []).toEqual([]);
    await mia.write({
      entity: "part",
      entity_id: part.entity_id,
      kind: "update",
      payload: { unit_cost: 5 },
    });
    expect((await mia.syncOnce()).push?.rejected ?? []).toEqual([]);
    await desk.page.goto(`/parts/${part.entity_id}`);
    await waitForRecord(desk.page, "part", part.entity_id);
    await expect(desk.page.getByTestId("part-code")).toBeVisible({ timeout: 30_000 });
    await waitForConfirmed(desk.page);
    const partSheet = await openHistory(desk.page);
    await expect(partSheet.getByTestId("history-line").first()).toContainText(
      "Unit cost: 4.5 → 5",
      { timeout: 30_000 },
    );
    await expect(partSheet.getByTestId("history-line").last()).toContainText("Created");
  } finally {
    await desk.context.close();
    await helper.context.close();
  }
});
