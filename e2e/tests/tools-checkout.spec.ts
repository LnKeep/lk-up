// Tools check-in / check-out (contracts §106) against the real server, in the smoke project with
// people of its own. A manager's phone makes an asset a tool (loan 8 h). Two technicians' phones
// open it and go offline; each taps Check out to me — both queue one checkout. Back online, both
// land: nothing in Needs attention, the tool reads «Out twice» on both phones, and the later one
// (Bob) has the «Tools out twice» card on Sync. Bob taps I have it: Ann's checkout is checked in,
// the card goes, Ann's phone reads «Out to Bob». The manager's Tools list shows Bob as the holder,
// the Out now filter keeps the tool, and its CSV carries the row.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import {
  attentionSection,
  hooks,
  unsyncedBadge,
  waitForConfirmed,
  waitForRecord,
} from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("TL", SMOKE_URL, SMOKE_ADMIN_FILE);

test("two phones check one tool out offline: both kept, out twice, the card for the second, I have it; the Out now list and its CSV", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const annId = await createPerson(p, `Ann ${p.tag}`, "technician");
  const bobId = await createPerson(p, `Bob ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const wrench = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Torque wrench ${p.tag}`, `${p.tag}-TW`),
  });
  await seeder.write({
    entity: "tool",
    kind: "create",
    payload: {
      site_id: p.site_id,
      asset_id: wrench.entity_id,
      loan_hours: 8,
      created_at: Date.now(),
      updated_at: Date.now(),
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);

  const ann = await browserFor(browser, p, annId, PHONE);
  const bob = await browserFor(browser, p, bobId, PHONE);
  const desk = await browserFor(browser, p, managerId);
  try {
    // Both phones hold the tool before the network goes.
    for (const phone of [ann, bob]) {
      await waitForRecord(phone.page, "asset", wrench.entity_id);
      await phone.page.goto(`/assets/${wrench.entity_id}?from=scan`);
      await expect(phone.page.getByTestId("tool-state")).toContainText("In the crib", {
        timeout: 20_000,
      });
    }

    // Offline, each takes it: one queued checkout on each phone.
    await ann.context.setOffline(true);
    await bob.context.setOffline(true);
    for (const phone of [ann, bob]) {
      await phone.page.getByTestId("tool-checkout-me").click();
      await expect(phone.page.getByTestId("tool-state")).toContainText("Out to you since");
      await expect(unsyncedBadge(phone.page)).toBeVisible();
      const pending = await hooks(phone.page).pending();
      expect(pending.map((o) => `${o.entity}/${o.kind}`)).toEqual(["tool_checkout/append"]);
      // Bob's tap comes a moment after Ann's
      await phone.page.waitForTimeout(50);
    }

    // Online: both land; the tool reads out twice on both phones; nothing refused.
    await ann.context.setOffline(false);
    await bob.context.setOffline(false);
    await waitForConfirmed(ann.page);
    await waitForConfirmed(bob.page);
    for (const phone of [ann, bob]) {
      await expect(phone.page.getByTestId("tool-twice")).toBeVisible({ timeout: 30_000 });
      await expect(phone.page.getByTestId("tool-open")).toHaveCount(2);
      expect(await hooks(phone.page).attention()).toEqual([]);
    }

    // The card is Bob's (the later checkout), not Ann's.
    // (a phone has no side rail: Sync opens by address — online, so the document loads)
    await ann.page.goto("/sync");
    await expect(attentionSection(ann.page).getByTestId("attention-empty")).toBeVisible({
      timeout: 20_000,
    });
    await expect(ann.page.getByTestId("tool-conflict")).toHaveCount(0);
    await bob.page.goto("/sync");
    const card = bob.page.getByTestId("tool-conflict");
    await expect(card).toHaveCount(1, { timeout: 20_000 });
    await expect(card).toContainText(`Torque wrench ${p.tag} is checked out to both`);
    await card.getByTestId("tool-twice-mine").click();
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    await waitForConfirmed(bob.page);

    // Ann's phone: out to Bob now.
    await ann.page.goto(`/assets/${wrench.entity_id}`);
    await expect(ann.page.getByTestId("tool-state")).toContainText(`Out to Bob ${p.tag} since`, {
      timeout: 30_000,
    });
    await expect(ann.page.getByTestId("tool-twice")).toHaveCount(0);

    // The manager's Tools list: Bob holds it; Out now keeps it; the CSV carries it.
    await waitForRecord(desk.page, "asset", wrench.entity_id);
    await desk.page.goto("/tools?state=out");
    const bar = desk.page.getByTestId("filter-bar");
    await bar.getByLabel("Search").fill(p.tag);
    await expect(desk.page.getByTestId("tool-count")).toHaveText("1 tool", { timeout: 30_000 });
    await expect(desk.page.getByTestId("tool-row-holder")).toHaveText(`Bob ${p.tag}`);
    const download = desk.page.waitForEvent("download");
    await desk.page.getByTestId("export-csv").click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^lkup-tools-\d{4}-\d\d-\d\d\.csv$/);
    const lines = readFileSync(await file.path())
      .toString("utf8")
      .slice(1)
      .split("\r\n")
      .filter(Boolean);
    expect(lines[0]?.startsWith("Code,Name,State,Holder,Out since,Due back")).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`${p.tag}-TW,Torque wrench ${p.tag},Out,Bob ${p.tag}`);
  } finally {
    await ann.context.close();
    await bob.context.close();
    await desk.context.close();
  }
});
