// Work order templates (contracts §77) against the real server, in the smoke project with people of
// its own: a manager makes a work order with a procedure in the browser and saves its card as a
// template (Save as template…); a technician on a phone-sized screen starts a new work order From
// template…, the title, priority, estimate and the procedure's checklist arrive and the work order
// records the template; the manager's list finds it with the Template filter, and the export names
// the template beside the team.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("TPL", SMOKE_URL, SMOKE_ADMIN_FILE);
const ULID = /\/([0-9A-HJKMNP-TV-Z]{26})$/;

test("a manager saves a card as a template; a technician on a phone starts a work order from it; the list's Template filter finds it", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const procTitle = `Belt check ${p.tag}`;
  const templateName = `Belt change ${p.tag}`;
  const title = `Belt slips ${p.tag}`;

  // An org-wide procedure the work order carries (seeded by the manager's emulated phone).
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const procedure = await seeder.write({
    entity: "procedure",
    kind: "create",
    payload: {
      created_at: t,
      updated_at: t,
      site_id: null,
      title: procTitle,
      checklist: {
        version: 1,
        items: [
          { id: "t", label: "Belt tension OK?", kind: "pass_fail" },
          { id: "w", label: "Belt wear", kind: "text" },
        ],
      },
    },
  });
  const pushed = await seeder.syncOnce();
  expect(pushed.push?.rejected ?? [], "the procedure was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    // The manager's work order with the procedure, High priority and an estimate…
    await desk.page.goto("/work-orders/new");
    await waitForRecord(desk.page, "procedure", procedure.entity_id);
    const form = desk.page.getByRole("form", { name: "Work order" });
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Priority").selectOption("high");
    await form.getByTestId("estimate-input").fill("1:30");
    await form.getByLabel(/^Procedure/).selectOption(procedure.entity_id);
    await form.getByRole("button", { name: "Create work order" }).click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
    await waitForConfirmed(desk.page);

    // … saved as a template from its card.
    await desk.page.getByTestId("page-menu").click();
    await desk.page.getByTestId("wo-save-template").click();
    const dialog = desk.page.getByTestId("wo-save-template-dialog");
    await dialog.getByTestId("wo-save-template-name").fill(templateName);
    await dialog.getByTestId("wo-save-template-save").click();
    await expect(dialog).toHaveCount(0);
    await waitForConfirmed(desk.page);
    // Settings → Templates lists it.
    await desk.page.goto("/settings/templates");
    await expect(
      desk.page.getByTestId("templates").getByRole("row").filter({ hasText: templateName }),
    ).toContainText(title, { timeout: 20_000 });

    // The technician on a phone: New work order → From template…
    await tech.page.goto("/work-orders/new");
    const techForm = tech.page.getByRole("form", { name: "Work order" });
    await expect(techForm.getByTestId("wo-template-open")).toBeVisible({ timeout: 30_000 });
    await techForm.getByTestId("wo-template-open").click();
    await techForm.getByTestId("wo-template-search").fill(p.tag);
    await techForm.getByTestId("wo-template-option").filter({ hasText: templateName }).click();
    await expect(techForm.getByTestId("wo-template-chosen")).toHaveText(
      `Template: ${templateName}`,
    );
    await expect(techForm.getByLabel("Title")).toHaveValue(title);
    await expect(techForm.getByLabel("Priority")).toHaveValue("high");
    await expect(techForm.getByTestId("estimate-input")).toHaveValue("1:30");
    await expect(techForm.getByLabel(/^Procedure/)).toHaveValue(procedure.entity_id);
    await techForm.getByRole("button", { name: "Create work order" }).click();
    await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(title);
    const woId = ULID.exec(new URL(tech.page.url()).pathname)?.[1] ?? "";
    expect(woId).not.toBe("");
    await expect(tech.page.getByTestId("wo-template")).toHaveText(templateName);
    await expect(tech.page.getByTestId("wo-checklist-procedure")).toHaveText(
      `Procedure: ${procTitle} v1`,
    );
    await expect(tech.page.getByTestId("wo-checklist-item")).toHaveCount(2);
    await waitForConfirmed(tech.page);

    // The manager's list: the Template filter finds the technician's work order alone.
    await desk.page.goto("/work-orders");
    await waitForRecord(desk.page, "work_order", woId);
    await desk.page.getByTestId("filter-button").click();
    const filters = desk.page.getByRole("dialog", { name: "Filters" });
    await filters.getByLabel("Template").selectOption({ label: templateName });
    await filters.getByRole("button", { name: "Done" }).click();
    await expect(desk.page).toHaveURL(/[?&]template=[0-9A-HJKMNP-TV-Z]{26}/);
    await expect(desk.page.getByTestId("wo-count")).toHaveText("1 work order");
    await desk.page.getByRole("link", { name: title }).click();
    await expect(desk.page).toHaveURL(`/work-orders/${woId}`);

    // The export names the template beside the team, before the id (contracts §77.4).
    const token = await desk.page.evaluate(() => localStorage.getItem("lkup.session_token"));
    const csv = await desk.page.request.get("/api/export/work-orders.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(csv.status()).toBe(200);
    const lines = (await csv.text()).replace(/^﻿/, "").split("\r\n");
    const header = lines[0]?.split(",") ?? [];
    const row = lines.find((l) => l.includes(woId))?.split(",") ?? [];
    expect(header.indexOf("template")).toBe(header.indexOf("team") + 1);
    expect(row[header.indexOf("template")]).toBe(templateName);
  } finally {
    await desk.context.close();
    await tech.context.close();
  }
});
