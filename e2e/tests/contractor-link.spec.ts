// The contractor's link to one work order (contracts §99) against the real server, in the smoke
// project with people of its own: a manager opens a work order in the browser and makes a link
// for «Acme Electric» under Contractor link (the URL shown once); a fresh browser without any
// session opens it, sees that work order only, starts it, answers the checklist, leaves a note,
// adds a photo and marks it done; the manager's timeline names the note «Acme Electric …
// (contractor link)» and the work order is Done; Revoke — the contractor's page then says only
// that the link is no longer active, and the API answers 404 for it.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, pngBytes, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("SGN", SMOKE_URL, SMOKE_ADMIN_FILE);

test("a manager makes a contractor link; the contractor works the order without an account; revoke ends it", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const contractorName = `Acme Electric ${p.tag}`;
  const title = `Replace the contactor ${p.tag}`;

  // A work order with a one-item checklist, assigned to the technician (the manager's phone).
  const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const wo = await phone.write({
    entity: "work_order",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: p.site_id,
      title,
      description: "Line 2 panel trips.",
      status: "open",
      assignee_id: techId,
      checklist_snapshot: {
        version: 1,
        items: [{ id: "i1", label: "Breaker off", kind: "pass_fail", required: true }],
      },
    },
  });
  const pushed = await phone.syncOnce();
  expect(pushed.push?.rejected ?? [], "the work order was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const outside = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: SMOKE_URL });
  try {
    // The manager: Contractor link → Make a link → a name → the URL, shown once.
    await desk.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(desk.page, "work_order", wo.entity_id);
    const section = desk.page.getByTestId("contractor-links");
    await expect(section.getByTestId("contractor-links-empty")).toBeVisible({ timeout: 30_000 });
    await section.getByTestId("contractor-link-make").click();
    const dialog = desk.page.getByTestId("contractor-link-dialog");
    await dialog.getByTestId("contractor-link-name").fill(contractorName);
    await dialog.getByTestId("contractor-link-save").click();
    const made = desk.page.getByTestId("contractor-link-made");
    const url = await made.getByTestId("contractor-link-url").inputValue();
    expect(url).toMatch(/\/c\/[A-Za-z0-9_-]{43}$/);
    const path = new URL(url).pathname;
    const token = path.slice("/c/".length);
    await made.getByTestId("contractor-link-done").click();
    await expect(section.getByTestId("contractor-link-row")).toContainText(contractorName);

    // The contractor: a browser that never signed in.
    const page = await outside.newPage();
    await page.goto(path);
    await expect(page.getByTestId("contractor-title")).toHaveText(title);
    const shown = (await page.getByTestId("contractor").textContent()) ?? "";
    expect(shown).not.toContain(`Tech ${p.tag}`);
    expect(shown).not.toContain(`Manager ${p.tag}`);
    expect(await page.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
    await page.getByTestId("contractor-start").click();
    await expect(page.getByTestId("contractor-done")).toBeVisible();
    await page.getByTestId("contractor-pass").click();
    await expect(page.getByTestId("contractor-item-answer")).toHaveText("Pass");
    await page.getByTestId("contractor-comment").fill("On site, replacing it now.");
    await page.getByTestId("contractor-comment-send").click();
    await expect(page.getByTestId("contractor-comment-list")).toContainText(
      "On site, replacing it now.",
    );
    await page.getByTestId("contractor-photo-input").setInputFiles({
      name: "panel.png",
      mimeType: "image/png",
      buffer: pngBytes(99),
    });
    await expect(page.getByTestId("contractor-photos").locator("img")).toHaveCount(1);
    await page.getByTestId("contractor-done").click();
    await page.getByTestId("contractor-cause").fill("Worn contacts");
    await page.getByTestId("contractor-done-confirm").click();
    await expect(page.getByTestId("contractor-start")).toHaveCount(0);
    await expect(page.getByTestId("contractor-done")).toHaveCount(0);

    // The manager's timeline names the contractor; the work order is Done.
    await desk.page.reload();
    await waitForConfirmed(desk.page);
    const timeline = desk.page.getByTestId("wo-timeline");
    await expect(timeline).toContainText(`${contractorName} (contractor link)`, {
      timeout: 30_000,
    });
    await expect(timeline).toContainText("On site, replacing it now.");
    await expect(desk.page.getByTestId("wo-status")).toContainText("Done");

    // Revoke: the page says only that the link is no longer active; the API answers 404.
    await desk.page.getByTestId("contractor-link-revoke").click();
    await expect(desk.page.getByTestId("contractor-link-row")).toContainText("Revoked");
    await page.reload();
    await expect(page.getByTestId("contractor-inactive")).toContainText(
      "This link is no longer active.",
    );
    await expect(page.getByTestId("contractor-title")).toHaveCount(0);
    const api = await outside.request.get(`/api/contractor/${token}`);
    expect(api.status()).toBe(404);
    expect(await api.json()).toEqual({ error: "link_inactive" });
  } finally {
    await desk.context.close();
    await outside.close();
  }
});
