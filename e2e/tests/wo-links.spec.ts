// Work order links (contracts §97) against the real server, in the smoke project with people of its
// own: a technician on a phone-sized screen marks one work order as a duplicate of another with
// Link… (search by the other's number or title), the card says «Duplicate of WO-n» and Close as
// duplicate finishes it with that action; the original lists its duplicate. A manager on the
// desktop links a parent to two children, the parent reads «1 of 2 done» once one child is done,
// the list's Links filter finds the parent, and work-orders.csv names the parent of a child.

import { expect, type Page, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import type { EmulatedNode } from "./sync/node.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("LNK", SMOKE_URL, SMOKE_ADMIN_FILE);

/** A work order of the main site from `node`, synced; returns its id and number. */
async function workOrder(
  node: EmulatedNode,
  siteId: string,
  title: string,
): Promise<{ id: string; number: string }> {
  const t = now();
  const wo = await node.write({
    entity: "work_order",
    kind: "create",
    payload: { created_at: t, updated_at: t, site_id: siteId, title },
  });
  const out = await node.syncOnce();
  expect(out.push?.rejected ?? [], "the work order was refused").toEqual([]);
  await node.syncOnce();
  const number = String(node.get("work_order", wo.entity_id)?.fields.number ?? "");
  expect(number, "the server numbered the work order").not.toBe("");
  return { id: wo.entity_id, number };
}

/** The number of a candidate exactly (`WO-1` is not `WO-12`). */
function numberSpan(page: Page, number: string) {
  const exact = new RegExp(`^${number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  return page.locator(".ui-mono", { hasText: exact });
}

/** Link… on the open card: the kind, the search, the work order with that number, Link. */
async function linkFromCard(page: Page, kind: string, search: string, number: string) {
  await page.getByTestId("wo-link-open").click();
  const dialog = page.getByTestId("wo-link-dialog");
  await dialog.getByTestId("wo-link-kind").selectOption(kind);
  await dialog.getByTestId("wo-link-search").fill(search);
  await dialog
    .getByTestId("wo-link-candidates")
    .locator("label")
    .filter({ has: numberSpan(page, number) })
    .getByRole("radio")
    .check();
  await dialog.getByTestId("wo-link-save").click();
  await expect(dialog).toHaveCount(0);
  await waitForConfirmed(page);
}

test("on a phone: a technician marks a duplicate with Link… and closes it as a duplicate", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const original = await workOrder(seeder, p.site_id, `Conveyor stops ${p.tag}`);
  const dup = await workOrder(seeder, p.site_id, `Conveyor stopped again ${p.tag}`);

  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    await tech.page.goto(`/work-orders/${dup.id}`);
    await waitForRecord(tech.page, "work_order", original.id);
    await linkFromCard(tech.page, "duplicate_of", `stops ${p.tag}`, original.number);
    const banner = tech.page.getByTestId("wo-duplicate-banner");
    await expect(banner).toContainText(`Duplicate of ${original.number}`);
    await expect(
      tech.page
        .getByTestId("wo-links")
        .locator('[data-testid="wo-link"][data-role="duplicate_of"]'),
    ).toContainText(original.number);

    await banner.getByTestId("wo-close-duplicate").click();
    await waitForConfirmed(tech.page);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
    await expect(tech.page.getByTestId("wo-action")).toHaveText(`Duplicate of ${original.number}`);
    await expect(banner.getByTestId("wo-close-duplicate")).toHaveCount(0);

    // The original lists its duplicate.
    await tech.page.goto(`/work-orders/${original.id}`);
    await expect(
      tech.page.getByTestId("wo-links").locator('[data-testid="wo-link"][data-role="duplicate"]'),
    ).toContainText(dup.number, { timeout: 20_000 });
  } finally {
    await tech.context.close();
  }
});

test("on the desktop: a parent with two children reads 1 of 2 done, the Links filter finds it, the export names the parent", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Planner ${p.tag}`, "manager");
  const seeder = await nodeFor(p, managerId, `Planner ${p.tag} phone`);
  const parent = await workOrder(seeder, p.site_id, `Line 2 overhaul ${p.tag}`);
  const first = await workOrder(seeder, p.site_id, `Replace belt ${p.tag}`);
  const second = await workOrder(seeder, p.site_id, `Align rollers ${p.tag}`);

  const desk = await browserFor(browser, p, managerId);
  try {
    await desk.page.goto(`/work-orders/${parent.id}`);
    await waitForRecord(desk.page, "work_order", second.id);
    await linkFromCard(desk.page, "parent_of", p.tag, first.number);
    await linkFromCard(desk.page, "parent_of", p.tag, second.number);
    const progress = desk.page.getByTestId("wo-children-progress");
    await expect(progress).toHaveText("0 of 2 done");

    // The first child is finished (on the planner's phone): the parent counts it.
    for (const [from, to] of [
      ["open", "in_progress"],
      ["in_progress", "done"],
    ] as const) {
      const t = now();
      await seeder.write({
        entity: "work_order",
        entity_id: first.id,
        kind: "update",
        payload: { status: to, updated_at: t, ...(to === "done" ? { closed_at: t } : {}) },
      });
      await seeder.write({
        entity: "wo_status_transition",
        kind: "append",
        payload: {
          by: seeder.person_id,
          at: t,
          work_order_id: first.id,
          from_status: from,
          to_status: to,
        },
      });
    }
    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
    await expect(progress).toHaveText("1 of 2 done", { timeout: 30_000 });

    // A child reads its parent; a loop is refused in the dialog, nothing written.
    await desk.page.goto(`/work-orders/${first.id}`);
    await expect(
      desk.page.getByTestId("wo-links").locator('[data-testid="wo-link"][data-role="parent"]'),
    ).toContainText(parent.number, { timeout: 20_000 });
    await desk.page.getByTestId("wo-link-open").click();
    const dialog = desk.page.getByTestId("wo-link-dialog");
    await dialog.getByTestId("wo-link-kind").selectOption("parent_of");
    await dialog.getByTestId("wo-link-search").fill(p.tag);
    await dialog
      .getByTestId("wo-link-candidates")
      .locator("label")
      .filter({ has: numberSpan(desk.page, parent.number) })
      .getByRole("radio")
      .check();
    await dialog.getByTestId("wo-link-save").click();
    await expect(dialog).toContainText("This link would close a loop");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // The list's Links filter: Has children finds the parent alone among this run's work orders.
    await desk.page.goto(`/work-orders?links=has_children&q=${encodeURIComponent(p.tag)}`);
    await expect(desk.page.getByTestId("wo-count")).toHaveText("1 work order", {
      timeout: 30_000,
    });
    await expect(desk.page.getByRole("link", { name: `Line 2 overhaul ${p.tag}` })).toBeVisible();

    // work-orders.csv: the child's parent column holds the parent's number.
    const token = await sessionToken(desk.page);
    const csv = await desk.page.request.get("/api/export/work-orders.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(csv.status()).toBe(200);
    const lines = (await csv.text()).replace(/^﻿/, "").split("\r\n");
    const header = lines[0]?.split(",") ?? [];
    expect(header.indexOf("parent")).toBe(header.indexOf("scan") + 1);
    // counted from the end: a title may hold a quoted comma (the id is no longer the last cell —
    // contracts §122.13 put `gl_code` after it)
    const fromEnd = (cells: string[], name: string) =>
      cells[cells.length - (header.length - header.indexOf(name))];
    const cell = (id: string) =>
      fromEnd(lines.find((l) => fromEnd(l.split(","), "id") === id)?.split(",") ?? [], "parent");
    expect(cell(second.id)).toBe(parent.number);
    expect(cell(parent.id)).toBe("");
  } finally {
    await desk.context.close();
  }
});
