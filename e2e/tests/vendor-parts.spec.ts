// Vendor prices and vendor documents (contracts §101) against the real server, in the smoke project
// with people of its own: a manager's phone adds two vendors (one of the site, one of the whole
// organization) and a part below its minimum; on the part page the manager adds an offer from
// each, makes the second one preferred (one writeMany: the first is unmarked first) — the Reorder
// line and the parts list's Reorder cell name its vendor, price and lead time; on the vendor page a
// certificate of insurance ending in 10 days says «Expires in 10 days» and the Price list lists the
// part; a technician on a phone-sized screen reads the Reorder line and writes nothing;
// vendor-parts.csv carries both offers. The 07:00 reminder is the server's sweep, tested in
// apps/server (vendor-docs.test.ts, notify.test.ts), as §84's warranty reminder is.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, nodeFor, PHONE, sessionToken, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { now } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("VP", SMOKE_URL, SMOKE_ADMIN_FILE);
const DAY = 86_400_000;
/** A price as the screen writes it in the org's currency (`$12.50`, `12,50 €`…): its digits. */
const price = (digits: string) => `[^·]*${digits.replace(".", "[.,]")}[^·]*`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("a manager adds two offers and makes one preferred; the Reorder lines order from it; a certificate of insurance shows its expiry; the export carries the prices", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const acmeName = `Acme ${p.tag}`;
  const globalName = `Global ${p.tag}`;
  const partName = `V-belt ${p.tag}`;

  // The manager's phone: two vendors and a part below its minimum (no stock at all).
  const phone = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const stamps = { created_at: t, updated_at: t };
  const acme = await phone.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, name: acmeName },
  });
  const global = await phone.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamps, site_id: null, name: globalName },
  });
  const part = await phone.write({
    entity: "part",
    kind: "create",
    payload: { ...stamps, site_id: p.site_id, name: partName, min_qty: 5, unit: "pc" },
  });
  const pushed = await phone.syncOnce();
  expect(pushed.push?.rejected ?? [], "the setup was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  try {
    await desk.page.goto(`/parts/${part.entity_id}`);
    await waitForRecord(desk.page, "part", part.entity_id);
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(partName, {
      timeout: 30_000,
    });
    await waitForRecord(desk.page, "vendor", global.entity_id);

    const addOffer = async (vendorId: string, price: string, lead: string, preferred: boolean) => {
      await desk.page.getByTestId("offer-new").click();
      const form = desk.page.getByTestId("offer-form");
      await form.getByTestId("offer-vendor-select").selectOption(vendorId);
      await form.getByTestId("offer-price-input").fill(price);
      await form.getByTestId("offer-lead-input").fill(lead);
      if (preferred) await form.getByTestId("offer-preferred-input").check();
      await form.getByTestId("offer-save").click();
      await expect(form).toHaveCount(0);
    };
    await addOffer(acme.entity_id, "12.5", "5", true);
    await expect(desk.page.getByTestId("part-reorder-vendor")).toHaveText(
      new RegExp(`^ · from ${esc(acmeName)} · ${price("12.50")} · 5 days$`),
    );
    await addOffer(global.entity_id, "11.0351", "14", false);
    await expect(desk.page.getByTestId("part-offer")).toHaveCount(2);
    await desk.page
      .getByTestId("part-offer")
      .filter({ hasText: globalName })
      .getByTestId("offer-make-preferred")
      .click();
    await expect(
      desk.page
        .getByTestId("part-offer")
        .filter({ hasText: globalName })
        .getByTestId("offer-preferred"),
    ).toBeVisible();
    await expect(
      desk.page
        .getByTestId("part-offer")
        .filter({ hasText: acmeName })
        .getByTestId("offer-preferred"),
    ).toHaveCount(0);
    await expect(desk.page.getByTestId("part-reorder-vendor")).toHaveText(
      new RegExp(`^ · from ${esc(globalName)} · ${price("11.0351")} · 14 days$`),
    );
    await waitForConfirmed(desk.page);

    // The parts list's Reorder cell: the preferred vendor with its price and lead time.
    await desk.page.goto(`/parts?q=${encodeURIComponent(p.tag)}`);
    await expect(desk.page.getByTestId("part-row-vendor")).toHaveText(
      new RegExp(`^${esc(globalName)} · ${price("11.0351")} · 14 days$`),
      { timeout: 30_000 },
    );

    // The vendor page: a certificate of insurance ending in 10 days, and the Price list.
    await desk.page.goto(`/settings/vendors/${global.entity_id}`);
    await desk.page.getByTestId("vendor-doc-new").click();
    const docForm = desk.page.getByTestId("vendor-doc-form");
    await expect(docForm.getByTestId("vendor-doc-title-input")).toHaveValue(
      "Certificate of insurance",
    );
    const until = new Date(now() + 10 * DAY);
    const local = `${until.getFullYear()}-${String(until.getMonth() + 1).padStart(2, "0")}-${String(until.getDate()).padStart(2, "0")}`;
    await docForm.getByTestId("vendor-doc-until").fill(local);
    await docForm.getByTestId("vendor-doc-save").click();
    await expect(desk.page.getByTestId("vendor-doc-state")).toHaveText("Expires in 10 days");
    await expect(desk.page.getByTestId("vendor-price")).toContainText(partName);
    await expect(desk.page.getByTestId("vendor-price")).toContainText("Preferred");
    await waitForConfirmed(desk.page);

    // A technician's phone: the Reorder line with the price; no offer or document buttons.
    await tech.page.goto(`/parts/${part.entity_id}`);
    await waitForRecord(tech.page, "part", part.entity_id);
    await expect(tech.page.getByTestId("part-reorder-vendor")).toHaveText(
      new RegExp(`^ · from ${esc(globalName)} · ${price("11.0351")} · 14 days$`),
      { timeout: 30_000 },
    );
    await expect(tech.page.getByTestId("offer-new")).toHaveCount(0);
    await tech.page.goto(`/settings/vendors/${global.entity_id}`);
    await expect(tech.page.getByTestId("vendor-doc-state")).toHaveText("Expires in 10 days", {
      timeout: 30_000,
    });
    await expect(tech.page.getByTestId("vendor-doc-new")).toHaveCount(0);

    // The export: vendor-parts.csv carries both offers, the preferred one marked.
    const token = await sessionToken(desk.page);
    const res = await desk.page.request.get("/api/export/vendor-parts.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status()).toBe(200);
    const lines = (await res.text()).replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe(
      "part_code,part,vendor,site,vendor_part_no,unit_price,lead_time_days,min_order_qty,preferred,note,id",
    );
    const mine = lines.filter((l) => l.includes(partName));
    expect(mine).toHaveLength(2);
    expect(mine.find((l) => l.includes(globalName))).toContain(",11.0351,14,,yes,");
    expect(mine.find((l) => l.includes(acmeName))).toContain(",12.50,5,,,");
  } finally {
    await desk.context.close();
    await tech.context.close();
  }
});
