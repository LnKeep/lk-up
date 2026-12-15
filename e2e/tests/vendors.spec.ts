// Vendors and warranties (contracts §84) against the real server, in the smoke project with people
// of its own: a manager adds a vendor under Settings → Vendors and an asset with that vendor, a
// warranty ending in 20 days and a service contract; the asset page shows the amber badge «Under
// warranty until …» with the vendor's phone one tap away; a technician on a phone-sized screen sees
// the same on a work order card of the asset; the asset list's Warranty filter «Ending within 30
// days» finds it; vendors.csv and assets.csv carry the vendor and the warranty's last day. The
// reminder itself (07:00 site time) is the server's sweep, tested in apps/server (warranty.test.ts).

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("WAR", SMOKE_URL, SMOKE_ADMIN_FILE);
const ULID = /\/([0-9A-HJKMNP-TV-Z]{26})$/;
const DAY = 86_400_000;

test("a manager adds a vendor and an asset under warranty; the badge and the call button reach a technician's work order; the filter and the export find them", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const vendorName = `Acme ${p.tag}`;
  const assetName = `Filler ${p.tag}`;
  const until = new Date(now() + 20 * DAY).toISOString().slice(0, 10);

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    // Settings → Vendors → New vendor, of this site.
    await desk.page.goto("/settings/vendors");
    await desk.page.getByTestId("vendor-new").click();
    const form = desk.page.getByTestId("vendor-form");
    await form.getByTestId("vendor-name").fill(vendorName);
    await form.getByTestId("vendor-scope").selectOption(p.site_id);
    await form.getByTestId("vendor-phone").fill("+1 555 0100");
    await form.getByTestId("vendor-email").fill("service@acme.example");
    await form.getByTestId("vendor-save").click();
    await expect(form).toHaveCount(0);
    await desk.page.getByPlaceholder("Name, contact, phone or email").fill(p.tag);
    await expect(desk.page.getByTestId("vendor-link")).toHaveText(vendorName);
    await waitForConfirmed(desk.page);

    // A new asset with the vendor, a warranty ending in 20 days and a service contract.
    await desk.page.goto("/assets/new");
    const assetForm = desk.page.getByTestId("asset-form");
    await assetForm.getByLabel("Name").fill(assetName);
    await assetForm.getByTestId("asset-vendor").selectOption({ label: vendorName });
    await assetForm.getByTestId("asset-warranty-until").fill(until);
    await assetForm.getByTestId("asset-service-contract").fill("Two visits a year");
    await assetForm.getByRole("button", { name: "Add asset" }).click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(assetName);
    const assetId = ULID.exec(new URL(desk.page.url()).pathname)?.[1] ?? "";
    expect(assetId).not.toBe("");
    const block = desk.page.getByTestId("asset-warranty");
    await expect(block.getByTestId("warranty-badge")).toContainText("Under warranty until");
    await expect(block.getByTestId("warranty-badge")).toHaveAttribute("data-tone", "warn");
    await expect(block.getByTestId("vendor-call")).toHaveAttribute("href", "tel:+15550100");
    await expect(block.getByTestId("vendor-email")).toHaveAttribute(
      "href",
      "mailto:service@acme.example",
    );
    await expect(block.getByTestId("service-contract")).toContainText("Two visits a year");
    await waitForConfirmed(desk.page);

    // A work order on the asset, assigned to the technician (the manager's phone writes it).
    const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const t = now();
    const wo = await phone.write({
      entity: "work_order",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        asset_id: assetId,
        title: `Seal leaks ${p.tag}`,
        status: "open",
        assignee_id: techId,
      },
    });
    const pushed = await phone.syncOnce();
    expect(pushed.push?.rejected ?? [], "the work order was refused").toEqual([]);

    // The technician's phone: the card shows the badge and the vendor one tap away.
    await tech.page.goto(`/work-orders/${wo.entity_id}`);
    await waitForRecord(tech.page, "work_order", wo.entity_id);
    const card = tech.page.getByTestId("asset-warranty");
    await expect(card.getByTestId("warranty-badge")).toContainText("Under warranty until", {
      timeout: 30_000,
    });
    await expect(card.getByTestId("vendor-call")).toHaveAttribute("href", "tel:+15550100");

    // The asset list's Warranty filter: «Ending within 30 days» (the digest's link).
    await desk.page.goto(`/assets?warranty=ending&q=${encodeURIComponent(p.tag)}`);
    await expect(desk.page.getByRole("link", { name: new RegExp(assetName) })).toBeVisible({
      timeout: 20_000,
    });

    // The export: vendors.csv names the vendor; assets.csv the vendor and the warranty's last day.
    const token = await sessionToken(desk.page);
    const get = async (path: string) => {
      const res = await desk.page.request.get(path, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status(), path).toBe(200);
      return (await res.text()).replace(/^﻿/, "").split("\r\n");
    };
    const vendors = await get("/api/export/vendors.csv");
    expect(vendors[0]).toBe("name,site,contact,phone,email,website,note,id");
    expect(vendors.find((l) => l.startsWith(`${vendorName},`))).toContain(
      ",'+1 555 0100,service@acme.example,",
    );
    const assets = await get("/api/export/assets.csv");
    const header = assets[0]?.split(",") ?? [];
    const row = assets.find((l) => l.endsWith(assetId))?.split(",") ?? [];
    expect(header.indexOf("warranty_until")).toBe(header.indexOf("vendor") + 1);
    expect(row[header.indexOf("vendor")]).toBe(vendorName);
    expect(row[header.indexOf("warranty_until")]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  } finally {
    await desk.context.close();
    await tech.context.close();
  }
});
