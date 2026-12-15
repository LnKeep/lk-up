// Org-wide parts (contracts §76) on the demo plant (the pilot server; the `org-parts` project of
// playwright.config.ts — it adds a site, which the smoke server's single-site specs must never
// see). A manager of sites A and B makes one part for **All sites** in the part form and receives
// 5 into A's storeroom and 3 into B's from the part page; a technician of A takes 1 on a work order
// of A from a phone (the sync API) and a technician of B takes 2 on a work order of B in the
// browser's Use a part… — each from their own site's storeroom. The part page shows Stock by site
// A 4, B 1; B fell below the minimum of 2, so the manager's bell says so and names site B; A, still
// above it, says nothing.

import { expect, test } from "@playwright/test";
import {
  browserFor,
  createPerson,
  idFromUrl,
  PHONE,
  pairPerson,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { hooks, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { membership, site, workOrder } from "./sync/world.ts";

const pilot = usePilot("OWP");

test("a manager makes a part for all sites; technicians of two sites take it from their own storerooms; Stock by site; the low-stock alert names the site", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const p = pilot();
  const siteA = p.site_id;

  // Site B, a manager of both sites, a technician of each
  const admin = await pairPerson(p, `Admin ${p.tag}`, "admin");
  const siteBName = `Site B ${p.tag}`;
  const b = await admin.write({
    entity: "site",
    kind: "create",
    payload: site(p.org_id, siteBName, `B-${p.tag}`),
  });
  const siteB = b.entity_id;
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager");
  await admin.write({
    entity: "membership",
    kind: "create",
    payload: membership(miaId, siteB, "manager"),
  });
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? []).toEqual([]);
  const tia = await pairPerson(p, `Tia ${p.tag}`, "technician");
  const benId = await createPerson(p, `Ben ${p.tag}`, "technician", { site_id: siteB });

  // The manager's browser: the part form's All sites
  const mia = await browserFor(browser, p, miaId);
  try {
    const page = mia.page;
    await page.goto("/parts/new");
    const form = page.getByTestId("part-form");
    await form.getByLabel(/^Name/).fill(`Bearing 6204 ${p.tag}`);
    await form.getByLabel(/^Code/).fill(`${p.tag}-SH`);
    await form.getByLabel(/^Minimum/).fill("2");
    const scope = form.getByTestId("part-site");
    await expect(scope.locator("option")).toHaveCount(3, { timeout: 20_000 });
    await scope.selectOption({ label: "All sites" });
    await form.getByRole("button", { name: "Add part" }).click();
    await expect(page).toHaveURL(/\/parts\/[0-9A-Z]{26}$/);
    const partId = idFromUrl(page, "parts");
    await expect(page.getByTestId("part-org-wide")).toHaveText("All sites");

    // Receive 5 at A and 3 at B, each into its own storeroom
    const receive = async (siteId: string, qty: string) => {
      await page.getByTestId("part-act-site").selectOption(siteId);
      await page.getByTestId("part-receive").click();
      const sheet = page.getByTestId("receive-sheet");
      await sheet.getByLabel(/^Quantity/).fill(qty);
      await sheet.getByRole("button", { name: "Receive" }).click();
      await expect(sheet).toHaveCount(0);
    };
    await expect(page.getByTestId("part-act-site").locator("option")).toHaveCount(2, {
      timeout: 20_000,
    });
    await receive(siteA, "5");
    await receive(siteB, "3");
    await waitForConfirmed(page);

    // Work orders for the two technicians
    const woA = await admin.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({
        site_id: siteA,
        title: `Gearbox A ${p.tag}`,
        assignee_id: tia.person_id,
      }),
    });
    const written = await admin.syncOnce();
    expect(written.push?.rejected ?? []).toEqual([]);
    // the manager makes B's (the admin is not a member of B)
    const woB = (
      await hooks(page).write({
        entity: "work_order",
        kind: "create",
        payload: workOrder({ site_id: siteB, title: `Conveyor B ${p.tag}`, assignee_id: benId }),
      })
    ).entity_id;
    await waitForConfirmed(page);

    // Tia (site A, a phone): 1 from A's storeroom
    await tia.syncOnce();
    const states = await statesOf(tia);
    const roomA = states.find((s) => s.entity === "storeroom" && s.fields.site_id === siteA);
    expect(states.some((s) => s.entity === "part" && s.entity_id === partId)).toBe(true);
    expect(roomA, "A's storeroom").toBeTruthy();
    await tia.write({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: siteA,
        part_id: partId,
        storeroom_id: roomA?.entity_id,
        delta: -1,
        reason: "consumption",
        work_order_id: woA.entity_id,
        at: Date.now(),
        by: tia.person_id,
      },
    });
    const used = await tia.syncOnce();
    expect(used.push?.rejected ?? []).toEqual([]);

    // Ben (site B, the browser on a phone's screen): Use a part… lists the shared part, takes 2
    const ben = await browserFor(browser, p, benId, PHONE);
    try {
      await waitForRecord(ben.page, "work_order", woB);
      await ben.page.goto(`/work-orders/${woB}`);
      const section = ben.page.getByTestId("wo-parts");
      await section.getByTestId("wo-parts-use").click();
      await section.getByTestId("use-part-search").fill(`${p.tag}-SH`);
      const pick = section
        .getByTestId("use-part-pick")
        .filter({ hasText: `Bearing 6204 ${p.tag}` });
      await expect(pick.getByTestId("part-org-wide")).toHaveText("All sites");
      await expect(pick.getByTestId("part-stock")).toContainText("3 pc");
      await pick.getByRole("button", { name: "Use" }).click();
      await section.getByTestId("use-part-qty").fill("2");
      await section.getByTestId("use-part-confirm").click();
      await expect(section.getByTestId("wo-parts-line")).toHaveCount(1);
      await waitForConfirmed(ben.page);
    } finally {
      await ben.context.close();
    }

    // The part page: Stock by site — A 4, B 1 (below 2 there, Reorder 1)
    await page.goto(`/parts/${partId}`);
    const line = (siteId: string) =>
      page.getByTestId("part-sites").locator(`[data-testid="part-site"][data-site="${siteId}"]`);
    await expect(line(siteA).getByTestId("part-stock")).toContainText("4 pc", { timeout: 30_000 });
    await expect(line(siteB).getByTestId("part-stock")).toContainText("1 pc", { timeout: 30_000 });
    await expect(line(siteB).getByTestId("part-stock")).toHaveAttribute("data-level", "stop");
    await expect(line(siteB).getByTestId("part-site-reorder")).toHaveText("Reorder 1 pc");

    // The bell: B crossed its minimum and the notice names B; A never did
    await page.goto("/notifications");
    const low = page
      .getByTestId("notification-list")
      .getByRole("link")
      .filter({ hasText: `Bearing 6204 ${p.tag} is below its minimum` });
    await expect(low).toHaveCount(1, { timeout: 30_000 });
    await expect(low).toContainText(`at ${siteBName}: 1 of 2 in stock`);
    await expect(low).toHaveAttribute("href", `/parts/${partId}`);
  } finally {
    await mia.context.close();
  }
});
