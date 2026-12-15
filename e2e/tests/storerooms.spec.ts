// Several storerooms per site (contracts §100) on the demo plant (the pilot server; the
// `storerooms` project of playwright.config.ts — it adds a site of its own and a second storeroom
// there, which no other spec's site ever sees). A manager of that site adds «Line 2 crib» in
// Settings → Storerooms, makes a part at 2.50, receives 10 into the default storeroom and transfers
// 3 to the crib (Stock by storeroom: 7 and 3, the site total 10). A phone of the old kind — it takes
// the site's storeroom with the greatest id, as builds ≤ 22 do — issues 1 and it lands in the
// default; the manager's Use a part… takes 1 from the crib. Reports → Stock value shows 15.00 and
// 5.00 and the CSV says the same.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  browserFor,
  createPerson,
  idFromUrl,
  pairPerson,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { hooks, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { site, workOrder } from "./sync/world.ts";

const pilot = usePilot("WH");

test("a second storeroom: add, receive, transfer, an old phone's issue lands in the default, Use a part from the crib, Stock value", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();

  // A site of the run's own, its manager and a technician with a phone
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const c = await admin.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, `Site C ${p.tag}`, `C-${p.tag}`),
  });
  const siteC = c.entity_id;
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? []).toEqual([]);
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager", { site_id: siteC });
  const tom = await pairPerson(p, `Tom ${p.tag}`, "technician", { site_id: siteC });

  const mia = await browserFor(browser, p, miaId);
  try {
    const page = mia.page;
    // Settings → Storerooms: the server's default, then the crib
    await page.goto("/settings/storerooms");
    const rooms = page.getByTestId("storerooms-page");
    await expect(rooms.getByTestId("storeroom-default")).toHaveCount(1, { timeout: 30_000 });
    await rooms.getByTestId("storeroom-add").click();
    await rooms.getByTestId("storeroom-name").fill("Line 2 crib");
    await rooms.getByTestId("storeroom-code").fill("L2");
    await rooms.getByTestId("storeroom-save").click();
    await expect(rooms.getByTestId("storeroom-row")).toHaveCount(2);
    await expect(rooms.getByTestId("storeroom-row").nth(1)).toHaveText("Line 2 crib");
    await waitForConfirmed(page);

    // A part at 2.50; 10 into the default storeroom
    await page.goto("/parts/new");
    const form = page.getByTestId("part-form");
    await form.getByLabel(/^Name/).fill(`Bearing 6205 ${p.tag}`);
    await form.getByLabel(/^Code/).fill(`${p.tag}-WH`);
    await form.getByLabel(/^Unit cost/).fill("2.50");
    await form.getByRole("button", { name: "Add part" }).click();
    await expect(page).toHaveURL(/\/parts\/[0-9A-Z]{26}$/);
    const partId = idFromUrl(page, "parts");
    await expect(page.getByTestId("part-act-room")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("part-receive").click();
    const receive = page.getByTestId("receive-sheet");
    await receive.getByLabel(/^Quantity/).fill("10");
    await receive.getByRole("button", { name: "Receive" }).click();
    await expect(receive).toHaveCount(0);

    // Transfer 3 to the crib: one pair, the site total unchanged
    const section = page.getByTestId("part-rooms");
    await section.getByTestId("part-transfer").click();
    const sheet = section.getByTestId("transfer-sheet");
    await sheet.getByLabel(/^Quantity/).fill("3");
    await sheet.getByRole("button", { name: "Transfer" }).click();
    await expect(sheet).toHaveCount(0);
    const qty = section.getByTestId("part-room-qty");
    await expect(qty).toHaveCount(2);
    await expect(qty.nth(0)).toHaveAttribute("data-qty", "7");
    await expect(qty.nth(1)).toHaveAttribute("data-qty", "3");
    await expect(section.getByTestId("part-rooms-total")).toContainText("Site total 10 pc");
    await waitForConfirmed(page);

    // The old phone: the site's storeroom with the greatest id is the server's default
    await tom.syncOnce();
    const states = await statesOf(tom);
    const siteRooms = states
      .filter((s) => s.entity === "storeroom" && s.fields.site_id === siteC)
      .map((s) => s.entity_id)
      .sort();
    expect(siteRooms).toHaveLength(2);
    const oldPick = siteRooms[siteRooms.length - 1];
    const defaultRoom = await section.getByTestId("part-room").nth(0).getAttribute("data-room");
    expect(oldPick).toBe(defaultRoom);
    // (the admin is not a member of the run's site: the manager makes the work orders there)
    const woTom = (
      await hooks(page).write({
        entity: "work_order",
        kind: "create",
        payload: workOrder({
          site_id: siteC,
          title: `Gearbox ${p.tag}`,
          assignee_id: tom.person_id,
        }),
      })
    ).entity_id;
    await waitForConfirmed(page);
    await tom.syncOnce();
    await tom.write({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: siteC,
        part_id: partId,
        storeroom_id: oldPick,
        delta: -1,
        reason: "consumption",
        work_order_id: woTom,
        at: Date.now(),
        by: tom.person_id,
      },
    });
    expect((await tom.syncOnce()).push?.rejected ?? []).toEqual([]);
    await expect(qty.nth(0)).toHaveAttribute("data-qty", "6", { timeout: 30_000 });

    // Use a part… from the crib on Mia's own work order
    const wo = (
      await hooks(page).write({
        entity: "work_order",
        kind: "create",
        payload: workOrder({ site_id: siteC, title: `Conveyor ${p.tag}`, assignee_id: miaId }),
      })
    ).entity_id;
    await waitForConfirmed(page);
    await waitForRecord(page, "work_order", wo);
    await page.goto(`/work-orders/${wo}`);
    const used = page.getByTestId("wo-parts");
    await used.getByTestId("wo-parts-use").click();
    await used.getByTestId("use-part-search").fill(`${p.tag}-WH`);
    await used
      .getByTestId("use-part-pick")
      .filter({ hasText: `Bearing 6205 ${p.tag}` })
      .getByRole("button", { name: "Use" })
      .click();
    await used.getByTestId("use-part-room").selectOption({ label: "Line 2 crib (L2)" });
    await used.getByTestId("use-part-qty").fill("1");
    await used.getByTestId("use-part-confirm").click();
    await expect(used.getByTestId("wo-parts-line")).toHaveCount(1);
    await waitForConfirmed(page);

    // The part page: 6 in the default, 2 in the crib
    await page.goto(`/parts/${partId}`);
    await expect(qty.nth(0)).toHaveAttribute("data-qty", "6", { timeout: 20_000 });
    await expect(qty.nth(1)).toHaveAttribute("data-qty", "2");

    // Reports → Stock value: 6 × 2.50 and 2 × 2.50, the CSV the same
    await page.goto("/reports");
    const block = page.getByTestId("report-stock-value");
    const lines = block.getByRole("row");
    await expect(lines).toHaveCount(4, { timeout: 20_000 });
    await expect(lines.nth(1)).toContainText("15.00");
    await expect(lines.nth(2)).toContainText("Line 2 crib (L2)");
    await expect(lines.nth(2)).toContainText("5.00");
    await expect(lines.nth(3)).toContainText("20.00");
    const download = page.waitForEvent("download");
    await block.getByRole("button", { name: "Export as CSV" }).click();
    const file = await (await download).path();
    const csv = readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r\n/);
    expect(csv[0]).toBe("Site,Storeroom,Parts in stock,Without a cost,Value");
    expect(csv[1]).toBe(`Site C ${p.tag},Storeroom (MAIN),1,0,15.00`);
    expect(csv[2]).toBe(`Site C ${p.tag},Line 2 crib (L2),1,0,5.00`);
    // one part in two storerooms: each line counts it, the total once (contracts §113.3)
    expect(csv[3]).toBe("Total,,1,0,20.00");
  } finally {
    await mia.context.close();
  }
});
