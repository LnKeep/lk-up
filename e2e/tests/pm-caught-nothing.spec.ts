// PM that caught nothing (contracts §157) against the real server, in the smoke project with people
// of its own. A manager's phone seeds a machine, one schedule's three finished PM work orders (every
// item passed, no parts, nothing made from them, all on time) and two breakdowns of the machine in
// the quarter, in one push the server accepts. A manager's browser opens Reports with «This
// quarter»: the block sits under PM on time and lists the schedule with the hint, and the machine
// that broke down anyway; its PDF and Excel files download under the block's name.

import { readFileSync } from "node:fs";
import { ulid } from "@lkup/schema";
import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("PMQ", SMOKE_URL, SMOKE_ADMIN_FILE);
const MIN = 60_000;
const DAY = 86_400_000;

test("three quiet PM runs and a machine that kept breaking: the block lists both, and its PDF and Excel download", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `PM manager ${p.tag}`, "manager");
  const seeder = await nodeFor(p, managerId, `PM manager ${p.tag} phone`);

  const code = `${p.tag}-SEA`.slice(0, 20);
  const machine = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Sealer ${p.tag}`, code, { kind: "machine" }),
  });
  const title = `Seal check ${p.tag}`;
  const schedule = ulid(Date.now());
  const now = Date.now();
  const checklist = {
    version: 1,
    items: [{ id: "i1", label: "Guards closed", kind: "pass_fail" }],
  };
  const runs: string[] = [];
  for (const [i, minutesAgo] of [90, 60, 30].entries()) {
    const wo = await seeder.write({
      entity: "work_order",
      kind: "create",
      payload: {
        site_id: p.site_id,
        title,
        status: "open",
        priority: "medium",
        type: "preventive",
        asset_id: machine.entity_id,
        source_pm_id: schedule,
        due_at: now + DAY * (i + 1),
        checklist_snapshot: checklist,
      },
    });
    runs.push(wo.entity_id);
    await seeder.write({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await seeder.write({
      entity: "checklist_result",
      kind: "append",
      payload: { work_order_id: wo.entity_id, item_id: "i1", pass: true },
    });
    await seeder.write({
      entity: "work_order",
      entity_id: wo.entity_id,
      kind: "update",
      payload: { status: "done", closed_at: now - minutesAgo * MIN },
    });
  }
  const stops: string[] = [];
  for (const minutesAgo of [25, 10]) {
    const stop = await seeder.write({
      entity: "downtime_event",
      kind: "create",
      payload: {
        site_id: p.site_id,
        asset_id: machine.entity_id,
        started_at: now - minutesAgo * MIN,
        ended_at: now - (minutesAgo - 5) * MIN,
        reason: "breakdown",
      },
    });
    stops.push(stop.entity_id);
  }
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const mia = await browserFor(browser, p, managerId);
  try {
    await waitForRecord(mia.page, "asset", machine.entity_id);
    for (const id of runs) await waitForRecord(mia.page, "work_order", id);
    for (const id of stops) await waitForRecord(mia.page, "downtime_event", id);
    await mia.page.goto("/reports");
    await mia.page.getByLabel("Period").selectOption("quarter");
    const block = mia.page.getByTestId("report-pm-caught-nothing");
    await expect(block).toBeVisible({ timeout: 20_000 });
    // right under PM on time
    const order = await mia.page
      .locator("section.report")
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
    expect(order.indexOf("report-pm-caught-nothing")).toBe(order.indexOf("report-pm") + 1);
    const mine = block.getByRole("row").filter({ hasText: code });
    await expect(mine).toHaveCount(2, { timeout: 20_000 });
    const quiet = mine.filter({ hasText: "Lengthen the interval" });
    await expect(quiet).toHaveCount(1);
    await expect(quiet).toContainText(title);
    await expect(quiet).toContainText(
      "Found nothing in any run. Lengthen the interval, or turn it into a walk-round.",
    );
    await expect(quiet.getByRole("cell").nth(3)).toHaveText("3");
    const broke = mine.filter({ hasText: "Check what the checklist looks at" });
    await expect(broke).toHaveCount(1);
    await expect(broke).toContainText("Broke down although its PM ran on time.");
    await expect(broke.getByRole("cell").nth(3)).toHaveText("3");
    await expect(broke.getByRole("cell").nth(4)).toHaveText("2");

    const pdf = mia.page.waitForEvent("download");
    await block.getByTestId("report-pm-caught-nothing-pdf").click();
    const pdfFile = await pdf;
    expect(pdfFile.suggestedFilename()).toMatch(
      /^lkup-report-pm-caught-nothing-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.pdf$/,
    );
    expect(
      readFileSync(await pdfFile.path())
        .subarray(0, 5)
        .toString("latin1"),
    ).toBe("%PDF-");

    const xlsx = mia.page.waitForEvent("download");
    await block.getByTestId("report-pm-caught-nothing-xlsx").click();
    const xlsxFile = await xlsx;
    expect(xlsxFile.suggestedFilename()).toMatch(
      /^lkup-report-pm-caught-nothing-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.xlsx$/,
    );
    expect(
      readFileSync(await xlsxFile.path())
        .subarray(0, 2)
        .toString("latin1"),
    ).toBe("PK");
  } finally {
    await mia.context.close();
  }
});
