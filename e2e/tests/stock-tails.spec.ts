// Stock and purchasing tails (plan 6.1 П3; contracts §109) against the real server, in the smoke
// project with a manager of its own: a part with 5 on hand, minimum 4, maximum 10 and no vendor; a
// work order reserves 8 of it from the part page (Reserve for a work order…) — Available −3 on the
// part page and in the parts list's new column, Reorder 13; Reorder everything below min… lists it
// under «Without a vendor» (never ordered — so the server's auto-PO of another spec never drafts
// it either); the work order's reserved line says «3 pc short · nothing on order». A purchase order
// to the run's vendor with the part ×13 and a delivery date: «In draft …», then — approved —
// «ETA Oct 12, 2026 · PO-…»; received: the part page's receipt links its PO and the
// reserved line has no ETA (13 more on the shelf cover the hold). The part page's Reserved by work
// order block says the same under the work order's line at every step (contracts §114.2).
//
// Scan an empty box → Reorder (contracts §145): a manager's phone seeds a vendor, a part (6 on hand,
// minimum 4, maximum 10) and its preferred offer. Two technicians' phones type the part's code into
// **Asset code** on `/scan` (what a scan does) and land on `/parts/<id>?from=scan`; both go
// offline and press **Reorder** — «Box empty? This orders 10 pc …» becomes the offline done line, no
// button. Back online there is exactly one live line of the part (10) on one draft purchase order of
// the vendor; neither phone has a Needs attention card; opened from a scan again both say
// «Already on order» with the PO's number.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, statesOf, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import {
  attentionCards,
  attentionSection,
  hooks,
  scanByCode,
  waitForConfirmed,
  waitForRecord,
} from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("TLS", SMOKE_URL, SMOKE_ADMIN_FILE);

test("a short reservation from the part page: Available, Reorder everything, the ETA from a PO, the receipt's PO link", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const vendorName = `Belts ${p.tag}`;
  const belt = { code: `${p.tag}-BLT`, name: `Belt ${p.tag}` };

  // The manager's phone: a vendor, the belt (no vendor of its own), 5 received, a work order.
  const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const stamps = { created_at: t, updated_at: t };
  const vendor = await phone.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, name: vendorName },
  });
  const part = await phone.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamps,
      site_id: p.site_id,
      ...belt,
      unit: "pc",
      unit_cost: 2.5,
      min_qty: 4,
      max_qty: 10,
    },
  });
  const wo = await phone.write({
    entity: "work_order",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, title: `Conveyor ${p.tag}`, status: "open" },
  });
  const setup = await phone.syncOnce();
  expect(setup.push?.rejected ?? [], "the setup was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  try {
    await page.goto(`/parts/${part.entity_id}`);
    await waitForRecord(page, "part", part.entity_id);
    await page.getByTestId("part-receive").click();
    const receive = page.getByTestId("receive-sheet");
    await receive.getByLabel(/^Quantity/).fill("5");
    await receive.getByRole("button", { name: "Receive" }).click();
    await expect(page.getByTestId("part-stock").first()).toContainText("5 pc");
    await waitForRecord(page, "work_order", wo.entity_id);

    // Reserve for a work order…: 8 of the 5 on the shelf (warned, not refused).
    await page.getByTestId("part-reserve").click();
    const pick = page.getByTestId("reserve-wo-sheet");
    await pick.getByTestId("reserve-wo-select").selectOption(wo.entity_id);
    await pick.getByTestId("reserve-wo-next").click();
    const form = page.getByTestId("reserve-form");
    await form.getByTestId("reserve-qty").fill("8");
    await expect(form.getByTestId("reserve-warning")).toContainText("Only 5 pc available");
    await form.getByTestId("reserve-confirm").click();
    await expect(page.getByTestId("part-available")).toHaveText("Available -3 pc · reserved 8 pc");
    await expect(page.getByTestId("part-reorder")).toContainText("Reorder 13 pc");
    await waitForConfirmed(page);

    // The parts list: Available −3, Reorder 13; Reorder everything lists it without a vendor.
    await page.goto(`/parts?q=${encodeURIComponent(belt.code)}`);
    const row = page.getByRole("row").filter({ hasText: belt.name });
    await expect(row.getByTestId("part-row-available")).toHaveText("-3 pc");
    await expect(row.getByTestId("part-row-reorder")).toHaveText("13 pc");
    await page.getByTestId("parts-reorder-all").click();
    const sheet = page.getByTestId("reorder-all-sheet");
    const apart = sheet
      .getByTestId("reorder-all-novendor-line")
      .and(page.locator(`[data-part="${part.entity_id}"]`));
    await expect(apart).toContainText("13 pc");
    await sheet.getByTestId("reorder-all-close").click();

    // The work order: 3 short, nothing on order.
    await page.goto(`/work-orders/${wo.entity_id}`);
    const line = page.getByTestId("wo-reserved-line").filter({ hasText: belt.name });
    await expect(line.getByTestId("wo-reserved-short")).toHaveText("3 pc short · nothing on order");
    // the part page says it too (contracts §114.2)
    const onPart = page
      .getByTestId("part-reserved-line")
      .and(page.locator(`[data-wo="${wo.entity_id}"]`));
    await page.goto(`/parts/${part.entity_id}`);
    await expect(onPart.getByTestId("part-reserved-short")).toHaveText(
      "3 pc short · nothing on order",
    );

    // A purchase order to the run's vendor, delivery on 12 Oct 2026, the belt ×13 at 2.50.
    await page.goto("/purchase-orders");
    await waitForRecord(page, "vendor", vendor.entity_id);
    await page.getByTestId("po-new").click();
    const newForm = page.getByTestId("po-new-form");
    await page.getByTestId("po-new-vendor").selectOption(vendor.entity_id);
    await newForm.getByLabel(/^Expected/).fill("2026-10-12");
    await page.getByTestId("po-new-save").click();
    await expect(page.getByTestId("po-page")).toBeVisible({ timeout: 30_000 });
    const poId = new URL(page.url()).pathname.split("/").pop() ?? "";
    await page.getByTestId("po-add-line").click();
    const lineForm = page.getByTestId("po-line-form");
    const option = lineForm
      .getByTestId("po-line-part-select")
      .locator("option", { hasText: belt.code });
    await lineForm
      .getByTestId("po-line-part-select")
      .selectOption((await option.getAttribute("value")) ?? "");
    await lineForm.getByTestId("po-line-qty-input").fill("13");
    await lineForm.getByTestId("po-line-price").fill("2.5");
    await lineForm.getByTestId("po-line-save").click();
    await expect(page.getByTestId("po-line")).toHaveCount(1);
    await expect(page.getByTestId("po-status")).toHaveText("Draft");
    await waitForConfirmed(page);

    // A draft: not ordered yet.
    await page.goto(`/work-orders/${wo.entity_id}`);
    await expect(line.getByTestId("wo-reserved-eta")).toHaveAttribute("data-kind", "draft", {
      timeout: 20_000,
    });
    await page.goto(`/parts/${part.entity_id}`);
    await expect(onPart.getByTestId("part-reserved-eta")).toHaveAttribute("data-kind", "draft", {
      timeout: 20_000,
    });

    // Approved (a manager approves a draft directly, §103 As built): the ETA.
    await page.goto(`/purchase-orders/${poId}`);
    await page.getByTestId("po-approve").click();
    const status = page.getByTestId("po-status");
    await expect(status).toHaveText("Approved");
    await waitForConfirmed(page);
    await page.goto(`/work-orders/${wo.entity_id}`);
    const eta = line.getByTestId("wo-reserved-eta");
    await expect(eta).toHaveAttribute("data-kind", "ordered");
    await expect(eta).toHaveAttribute("data-po", poId);
    await expect(eta).toContainText("ETA Oct 12, 2026 · PO-");
    await page.goto(`/parts/${part.entity_id}`);
    const partEta = onPart.getByTestId("part-reserved-eta");
    await expect(partEta).toHaveAttribute("data-po", poId);
    await expect(partEta).toContainText("ETA Oct 12, 2026 · PO-");

    // Received: the receipt links its PO; the reserved line no longer waits.
    await page.goto(`/purchase-orders/${poId}`);
    await page.getByTestId("po-receive").click();
    const receiveSheet = page.getByTestId("po-receive-sheet");
    await expect(receiveSheet.getByTestId("po-receive-qty")).toHaveValue("13");
    await receiveSheet.getByTestId("po-receive-save").click();
    await expect(status).toHaveText("Received");
    await waitForConfirmed(page);
    await page.goto(`/parts/${part.entity_id}`);
    await expect(page.getByTestId("part-stock").first()).toContainText("18 pc", {
      timeout: 20_000,
    });
    const link = page.getByTestId("movement-po");
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", `/purchase-orders/${poId}`);
    await expect(link).toHaveText(/^PO-\d+$/);
    await expect(onPart.getByTestId("part-reserved-eta")).toHaveCount(0);
    await expect(onPart.getByTestId("part-reserved-short")).toHaveCount(0);
    await page.goto(`/work-orders/${wo.entity_id}`);
    await expect(line.getByTestId("wo-reserved-held")).toHaveAttribute("data-held", "8", {
      timeout: 20_000,
    });
    await expect(line.getByTestId("wo-reserved-eta")).toHaveCount(0);
    await expect(line.getByTestId("wo-reserved-short")).toHaveCount(0);
  } finally {
    await desk.context.close();
  }
});

test("two phones scan the same empty box and Reorder offline: one draft PO, one line, no Needs attention; scanned again, Already on order", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Reorder manager ${p.tag}`, "manager");
  const annId = await createPerson(p, `Ann ${p.tag}`, "technician");
  const bobId = await createPerson(p, `Bob ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Reorder manager ${p.tag} phone`);
  const room = (await statesOf(seeder))
    .filter(
      (r) =>
        r.entity === "storeroom" && r.fields.site_id === p.site_id && r.fields.deleted_at == null,
    )
    .map((r) => r.entity_id)
    .sort()
    .pop();
  if (!room) throw new Error("the smoke site has no storeroom (contracts §35 decision 3)");
  const t = now();
  const stamps = { created_at: t, updated_at: t, site_id: p.site_id };
  const code = `${p.tag}-RSR`;
  const vendor = await seeder.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, name: `Rails ${p.tag}` },
  });
  const part = await seeder.write({
    entity: "part",
    kind: "create",
    payload: {
      ...stamps,
      code,
      name: `Rail ${p.tag}`,
      unit: "pc",
      unit_cost: 2.5,
      min_qty: 4,
      max_qty: 10,
    },
  });
  await seeder.write({
    entity: "vendor_part",
    kind: "create",
    payload: {
      ...stamps,
      part_id: part.entity_id,
      vendor_id: vendor.entity_id,
      unit_price: 2.5,
      vendor_part_no: `RL-${p.tag}`,
      preferred: true,
    },
  });
  await seeder.write({
    entity: "inventory_movement",
    kind: "append",
    payload: {
      site_id: p.site_id,
      part_id: part.entity_id,
      storeroom_id: room,
      delta: 6,
      reason: "receipt",
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);

  const ann = await browserFor(browser, p, annId, PHONE);
  const bob = await browserFor(browser, p, bobId, PHONE);
  /** What a scan does: the code into the Scan page's field opens the part from a scan. */
  const scan = async (phone: typeof ann) => {
    await scanByCode(phone.page, code.toLowerCase());
    await expect(phone.page).toHaveURL(new RegExp(`/parts/${part.entity_id}\\?from=scan$`));
  };
  try {
    // Both phones hold the part and its offer, open it from a scan, and the network goes.
    for (const phone of [ann, bob]) {
      await waitForRecord(phone.page, "part", part.entity_id);
      await waitForRecord(phone.page, "vendor", vendor.entity_id);
      await scan(phone);
      await expect(phone.page.getByTestId("part-scan-reorder-what")).toHaveText(
        `Box empty? This orders 10 pc from Rails ${p.tag}.`,
        { timeout: 20_000 },
      );
    }
    await ann.context.setOffline(true);
    await bob.context.setOffline(true);

    // Offline each presses Reorder: the same box, the same day.
    for (const phone of [ann, bob]) {
      await phone.page.getByTestId("part-scan-reorder-button").click();
      const done = phone.page.getByTestId("part-scan-reorder-done");
      await expect(done).toContainText(`New draft purchase order for Rails ${p.tag}: 10 pc.`);
      await expect(done).toContainText("Saved on this phone");
      await expect(phone.page.getByTestId("part-scan-reorder-button")).toHaveCount(0);
      const pending = await hooks(phone.page).pending();
      expect(pending.map((o) => `${o.entity}/${o.kind}`)).toEqual([
        "purchase_order/create",
        "purchase_order_line/create",
      ]);
      // the second phone's tap comes a moment after the first
      await phone.page.waitForTimeout(50);
    }

    // Online: one draft PO of the vendor, one live line of the part (10); nothing refused loudly.
    await ann.context.setOffline(false);
    await bob.context.setOffline(false);
    await waitForConfirmed(ann.page);
    await waitForConfirmed(bob.page);
    expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);
    const states = await statesOf(seeder);
    const live = (entity: string) =>
      states.filter((r) => r.entity === entity && r.fields.deleted_at == null);
    const pos = live("purchase_order").filter((r) => r.fields.vendor_id === vendor.entity_id);
    expect(pos).toHaveLength(1);
    expect(pos[0]?.fields.status).toBe("draft");
    const lines = live("purchase_order_line").filter(
      (r) => r.fields.part_id === part.entity_id && r.fields.deleted_at == null,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({
      purchase_order_id: pos[0]?.entity_id,
      qty: 10,
      unit_price: 2.5,
      note: "Empty box — scanned",
    });
    const number = String(pos[0]?.fields.number);
    expect(number).toMatch(/^PO-\d+$/);

    // Neither phone has a Needs attention card (the later phone's refusals were quiet).
    for (const phone of [ann, bob]) {
      expect(await hooks(phone.page).attention()).toEqual([]);
      await phone.page.goto("/sync");
      await expect(attentionSection(phone.page).getByTestId("attention-empty")).toBeVisible({
        timeout: 20_000,
      });
      await expect(attentionCards(phone.page)).toHaveCount(0);
    }

    // Opened from a scan again: counted once, with the PO's number.
    for (const phone of [ann, bob]) {
      await scan(phone);
      const onOrder = phone.page.getByTestId("part-scan-reorder-onorder");
      await expect(onOrder).toHaveText(`Already on order: ${number} · Draft · 10 pc to come.`, {
        timeout: 30_000,
      });
      await expect(phone.page.getByTestId("part-scan-reorder-button")).toHaveCount(0);
    }
  } finally {
    await ann.context.close();
    await bob.context.close();
  }
});
