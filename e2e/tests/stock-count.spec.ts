// Inventory counts (contracts §104) against the real server, in the smoke project with people of its
// own. Two parts of the site's storeroom sit in bins of this run (10 and 5 in stock). The manager
// starts a blind count of those bins on the desk. A technician's phone opens it and goes offline:
// the expected quantities are hidden; it counts the first part by its typed code (7) and the second
// (5) — two queued lines. Meanwhile 3 more of the first part are received from the desk. Back
// online, both lines land; the manager sees the first part flagged «moved after the count» and
// closes: one «Counted» movement of −3 is written, so the first part reads 10 (7 counted + the 3
// received after the count — kept, not overwritten) and the second stays 5. The count's history
// line says one part was corrected.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, statesOf, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, unsyncedBadge, waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("CNT", SMOKE_URL, SMOKE_ADMIN_FILE);

test("a blind count on a phone offline, a receipt meanwhile, the close keeps it: counted + received", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tess ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const room = (await statesOf(seeder))
    .filter(
      (r) =>
        r.entity === "storeroom" && r.fields.site_id === p.site_id && r.fields.deleted_at == null,
    )
    .map((r) => r.entity_id)
    .sort()
    .pop();
  if (!room) throw new Error("the smoke site has no storeroom (contracts §35 decision 3)");
  const t = Date.now();
  const stamp = { created_at: t, updated_at: t, site_id: p.site_id };
  const bin = `${p.tag}-`;
  const bearing = await seeder.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamp,
      code: `${p.tag}-BRG`,
      name: `Bearing ${p.tag}`,
      unit: "pc",
      unit_cost: 4,
      bin: `${bin}01`,
    },
  });
  const seal = await seeder.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamp,
      code: `${p.tag}-SEAL`,
      name: `Seal ${p.tag}`,
      unit: "pc",
      bin: `${bin}02`,
    },
  });
  const receive = (part: string, delta: number) =>
    seeder.write({
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: p.site_id, part_id: part, storeroom_id: room, delta, reason: "receipt" },
    });
  await receive(bearing.entity_id, 10);
  await receive(seal.entity_id, 5);
  expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const phone = await browserFor(browser, p, techId, PHONE);
  try {
    // The manager starts a blind count of this run's bins.
    await waitForRecord(desk.page, "part", seal.entity_id);
    await desk.page.goto("/parts/counts");
    await desk.page.getByTestId("count-start").click();
    const form = desk.page.getByTestId("count-form");
    await form.getByTestId("count-bin").fill(bin);
    await form.getByTestId("count-blind").check();
    await form.getByTestId("count-save").click();
    const view = desk.page.getByTestId("count-page");
    await expect(view).toBeVisible({ timeout: 20_000 });
    const countId = (await view.getAttribute("data-count")) as string;
    await expect(desk.page.getByTestId("count-row")).toHaveCount(2, { timeout: 20_000 });
    await waitForConfirmed(desk.page);

    // The technician's phone opens it, then the network goes.
    await waitForRecord(phone.page, "stock_count", countId);
    await phone.page.goto(`/parts/counts/${countId}`);
    await expect(phone.page.getByTestId("count-row")).toHaveCount(2, { timeout: 20_000 });
    await expect(phone.page.getByTestId("count-expected")).toHaveCount(0);
    await phone.context.setOffline(true);
    const count = async (code: string, qty: string) => {
      await phone.page.getByTestId("count-code").fill(code);
      await phone.page.getByTestId("count-code-go").click();
      const sheet = phone.page.getByTestId("count-sheet");
      await expect(sheet).toBeVisible();
      await sheet.getByTestId("count-qty").fill(qty);
      await sheet.getByTestId("count-sheet-save").click();
      await expect(sheet).toHaveCount(0);
    };
    await count(`${p.tag}-brg`, "7");
    await count(`${p.tag}-SEAL`, "5");
    await expect(phone.page.getByTestId("count-progress")).toHaveText("Counted 2 of 2");
    await expect(unsyncedBadge(phone.page)).toBeVisible();
    const pending = await hooks(phone.page).pending();
    expect(pending.map((o) => `${o.entity}/${o.kind}`)).toEqual([
      "stock_count_line/append",
      "stock_count_line/append",
    ]);

    // Meanwhile 3 bearings are received from the desk's side.
    await phone.page.waitForTimeout(50);
    await receive(bearing.entity_id, 3);
    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);

    // Back online: both counts land.
    await phone.context.setOffline(false);
    await waitForConfirmed(phone.page);
    expect(await hooks(phone.page).attention()).toEqual([]);

    // The manager sees the bearing moved after its count and closes.
    await desk.page.reload();
    const rowOf = (partId: string) =>
      desk.page.locator(`[data-testid="count-row"][data-part="${partId}"]`);
    await expect(rowOf(bearing.entity_id).getByTestId("count-flag-moved")).toContainText("+3 pc", {
      timeout: 30_000,
    });
    await expect(rowOf(bearing.entity_id).getByTestId("count-diff")).toHaveText("-3 pc");
    await expect(rowOf(seal.entity_id).getByTestId("count-diff")).toHaveText("=");
    await desk.page.getByTestId("count-close").click();
    const dialog = desk.page.getByTestId("count-close-dialog");
    await expect(dialog.getByTestId("count-close-line")).toHaveCount(1);
    await dialog.getByTestId("count-close-confirm").click();
    await expect(desk.page.getByTestId("count-status")).toHaveAttribute("data-status", "closed", {
      timeout: 20_000,
    });
    await waitForConfirmed(desk.page);

    // On the server: 7 counted + 3 received after the count; the seal as it was.
    const states = await statesOf(seeder);
    const onHand = (part: string) =>
      states
        .filter(
          (s) =>
            s.entity === "inventory_movement" &&
            s.fields.part_id === part &&
            s.fields.storeroom_id === room &&
            s.fields.retracts == null &&
            (s as { retracted_by?: string | null }).retracted_by == null,
        )
        .reduce((sum, s) => sum + Number(s.fields.delta), 0);
    expect(onHand(bearing.entity_id)).toBe(10);
    expect(onHand(seal.entity_id)).toBe(5);
    const counted = states.filter(
      (s) => s.entity === "inventory_movement" && s.fields.count_id === countId,
    );
    expect(counted.map((s) => [s.fields.part_id, s.fields.delta, s.fields.reason])).toEqual([
      [bearing.entity_id, -3, "count"],
    ]);

    // The part page and the history.
    await desk.page.goto(`/parts/${bearing.entity_id}`);
    await expect(
      desk.page
        .locator('[data-testid="movement"][data-reason="count"]')
        .getByTestId("movement-count"),
    ).toHaveAttribute("href", `/parts/counts/${countId}`, { timeout: 20_000 });
    await desk.page.goto("/parts/counts");
    const history = desk.page.locator(`[data-testid="count-history-row"][data-count="${countId}"]`);
    await expect(history).toHaveAttribute("data-status", "closed", { timeout: 20_000 });
    await expect(history.getByTestId("count-outcome")).toContainText("1 corrected");
  } finally {
    await phone.context.close();
    await desk.context.close();
  }
});
