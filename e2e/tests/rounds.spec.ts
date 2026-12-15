// Rounds (contracts §62) against the real server, in the smoke project with people of its own: a
// manager plans a PM round over three fillers in the browser (the main asset, then "Assets" adds
// the other two) → the generator makes one work order listing all three → the technician, on a
// phone-sized screen, answers filler 1, skips filler 2 with a reason, fails the guard of filler 3
// → the server's corrective work order is for filler 3 → Done goes through with filler 2 skipped;
// the list shows "+2" beside the main asset and filler 3's page lists the round.

import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("RO", SMOKE_URL, SMOKE_ADMIN_FILE);

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

test("a manager plans a round of three fillers; the technician answers one, skips one, fails one → its corrective → Done", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  // Three fillers of the run, written by the manager's own phone.
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const fillers: string[] = [];
  for (const n of [1, 2, 3]) {
    const op = await seeder.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Filler ${n} ${p.tag}`, `${p.tag}-F${n}`),
    });
    fillers.push(op.entity_id);
  }
  expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
  const [f1, f2, f3] = fillers as [string, string, string];

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  const title = `Filler round ${p.tag}`;
  try {
    // The manager: a weekly round, Filler 1 first, then Filler 2 and Filler 3.
    await waitForRecord(desk.page, "asset", f3);
    await desk.page.goto("/pm/new");
    const pm = desk.page.getByRole("form", { name: "PM schedule" });
    await pm.getByLabel("Title").fill(title);
    const search = pm.getByLabel(/^Find an asset/);
    if ((await search.count()) > 0) await search.fill(p.tag);
    await pm.getByLabel(/^Asset/).selectOption(f1);
    const round = pm.getByTestId("round-assets");
    await round.getByTestId("round-asset-add").selectOption(f2);
    await round.getByTestId("round-asset-add").selectOption(f3);
    await expect(round.getByTestId("round-asset")).toHaveCount(3);
    await pm.getByLabel(/^Assignee/).selectOption(techId);
    await pm.getByLabel("Every").fill("1");
    await pm.getByLabel("Unit").selectOption("week");
    await pm.getByLabel("First due date").fill(day(2));
    const editor = pm.getByTestId("pm-checklist-editor");
    await editor.getByRole("button", { name: "Add pass/fail item" }).click();
    await editor.getByLabel("Item 1", { exact: true }).fill("Guard intact?");
    await editor.getByLabel("Item 1 is required").check();
    await editor.getByLabel("Item 1 creates a work order when it fails").check();
    await pm.getByRole("button", { name: "Create schedule" }).click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
    // the saved schedule reads its round back
    await expect(desk.page.getByTestId("round-asset")).toHaveCount(3);

    // One work order for all three.
    const history = desk.page.getByTestId("pm-history");
    await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
    await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
    const number = (await history.getByRole("link").textContent()) ?? "";
    await history.getByRole("link").click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
    const woId = desk.page.url().split("/").pop() ?? "";
    const assets = desk.page.getByTestId("wo-round").getByTestId("wo-round-asset");
    await expect(assets).toHaveCount(3, { timeout: 15_000 });
    await expect(assets.nth(0)).toHaveAttribute("data-asset", f1);
    await expect(assets.nth(1)).toHaveAttribute("data-asset", f2);
    await expect(assets.nth(2)).toHaveAttribute("data-asset", f3);

    // The technician on a phone: filler 1 passes.
    await waitForRecord(tech.page, "work_order", woId);
    await tech.page.goto(`/work-orders/${woId}`);
    const roundView = tech.page.getByTestId("wo-round");
    await expect(roundView.getByTestId("wo-round-progress")).toHaveText("0 of 3 answered");
    const row = (id: string) =>
      roundView.locator(`[data-testid=wo-round-asset][data-asset="${id}"]`);
    const guard = tech.page.getByTestId("wo-checklist").getByTestId("wo-checklist-item");
    await expect(tech.page.getByTestId("wo-checklist-asset")).toContainText(`Filler 1 ${p.tag}`);
    await guard.getByRole("button", { name: "Pass" }).click();
    await expect(guard).toHaveAttribute("data-answer", "pass");
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");

    // Filler 2: no access.
    await row(f2).getByTestId("wo-round-skip").click();
    await row(f2).getByTestId("wo-round-skip-reason").fill("No access");
    await row(f2).getByRole("button", { name: "Skip", exact: true }).click();
    await expect(row(f2)).toHaveAttribute("data-state", "skipped");
    await expect(row(f2).getByTestId("wo-round-state")).toHaveText("Skipped: No access");

    // Filler 3: the guard fails → the corrective for filler 3.
    await row(f3).getByTestId("wo-round-open").click();
    await expect(tech.page.getByTestId("wo-checklist-asset")).toContainText(`Filler 3 ${p.tag}`);
    await expect(guard).toHaveAttribute("data-answer", "");
    await guard.getByRole("button", { name: "Fail" }).click();
    await expect(guard).toHaveAttribute("data-answer", "fail");
    await expect(roundView.getByTestId("wo-round-progress")).toHaveText(
      "2 of 2 answered · 1 skipped",
    );
    const note = guard.getByTestId("wo-checklist-corrective");
    await expect(note).toHaveAttribute("data-state", "created", { timeout: 30_000 });
    await waitForConfirmed(tech.page);

    // Done: filler 2 is skipped, nothing is missing.
    const bar = tech.page.getByRole("group", { name: "Status actions" });
    await bar.getByRole("button", { name: "Done" }).click();
    await expect(bar.getByTestId("wo-done-required")).toHaveCount(0);
    await bar.getByRole("button", { name: "Confirm done" }).click();
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
    await waitForConfirmed(tech.page);

    // The corrective is filler 3's.
    await tech.page.goto(`/work-orders/${woId}`);
    await row(f3).getByTestId("wo-round-open").click();
    await guard.getByTestId("wo-checklist-corrective").click();
    await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(
      `Failed: Guard intact? — Filler 3 ${p.tag}`,
    );
    await expect(tech.page.locator(`a[href^="/assets/${f3}"]`).first()).toBeVisible();

    // On the desk: "+2" beside the main asset; filler 3's page lists the round.
    await desk.page.goto(`/work-orders?asset=${f3}&assignee=`);
    const line = desk.page.locator("tr", { hasText: title });
    await expect(line.getByTestId("wo-round-more")).toHaveText("+2", { timeout: 15_000 });
    await desk.page.goto(`/assets/${f3}`);
    await expect(desk.page.getByTestId("asset-wo-round")).toHaveText(`in round ${number}`, {
      timeout: 20_000,
    });
  } finally {
    await tech.context.close();
    await desk.context.close();
  }
});
