// Documents with revisions, pinned manuals offline (contracts §27, plan 4.3 item 3): a manager
// uploads a manual on a desktop browser and pins it to an asset; a technician's browser keeps the
// pinned manual on the device without being asked (the prefetcher), opens the work order on that
// asset, goes offline and opens the manual from the device — the viewer shows the same bytes.

import { createHash } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openBrowserAs, waitForConfirmed, waitForRecord } from "./browser.ts";
import { newWorkOrder, now, useWorld } from "./world.ts";

const world = useWorld("d01");

/** Whether the page's document cache (Cache Storage `lkup-docs-v1`) holds the blob, and why. */
function cachedReason(page: Page, sha: string): Promise<string | null> {
  return page.evaluate(async (sha) => {
    if (typeof caches === "undefined") return "no-cache-storage";
    const cache = await caches.open("lkup-docs-v1");
    const res = await cache.match(`https://lkup.invalid/blob/${sha}`);
    return res ? res.headers.get("x-lkup-reason") : null;
  }, sha);
}

test("a manual pinned to an asset on a desktop opens on the technician's work order offline", async ({
  browser,
}) => {
  test.slow();
  const w = world();
  const t = now();
  const asset = await w.manager.write({
    entity: "asset",
    kind: "create",
    payload: { created_at: t, updated_at: t, site_id: w.site_id, name: "Press d01", code: "D01-P" },
  });
  await w.manager.syncOnce();
  const techId = await w.admin.createPerson("Technician d01 browser", "technician", w.site_id);
  const wo = await newWorkOrder(w, w.manager, {
    assignee_id: techId,
    asset_id: asset.entity_id,
    title: "d01 press jams on the second stroke",
  });
  const pdf = Buffer.from(
    `%PDF-1.4\n% LineKeeper Up d01 press manual ${Date.now()}\n${"0123456789".repeat(400)}\n%%EOF\n`,
  );
  const sha = createHash("sha256").update(pdf).digest("hex");

  // 1. The manager's desktop: upload the manual, linked to the asset and pinned
  const desk = await openBrowserAs(browser, await w.admin.createInvite(w.manager.person_id));
  await waitForRecord(desk.page, "asset", asset.entity_id);
  await desk.page.goto(`/documents/new?asset=${asset.entity_id}`);
  const form = desk.page.getByRole("form", { name: "Document" });
  await form.getByLabel("Title").fill("Press d01 manual");
  await form
    .getByTestId("doc-file")
    .setInputFiles({ name: "press-d01.pdf", mimeType: "application/pdf", buffer: pdf });
  await form.getByLabel(/^Revision label/).fill("Rev A");
  await expect(form.getByLabel(/^Link to/)).toHaveValue(`asset:${asset.entity_id}`);
  await form.getByLabel("Pin: keep it on every device offline").check();
  await form.getByRole("button", { name: "Add document" }).click();
  await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText("Press d01 manual", {
    timeout: 20_000,
  });
  await expect(desk.page.getByTestId("doc-current")).toContainText("Rev A · press-d01.pdf");
  await waitForConfirmed(desk.page);
  // the bytes follow the ops (the blob queue): the technician's node could read them now
  await expect
    .poll(async () => (await w.technician.headBlob(sha)).status, {
      timeout: 45_000,
      message: "the manual never reached the server",
    })
    .toBe(200);
  await desk.context.close();

  // 2. The technician's browser keeps the pinned manual on the device by itself
  const tech = await openBrowserAs(browser, await w.admin.createInvite(techId));
  await waitForRecord(tech.page, "work_order", wo);
  await expect
    .poll(() => cachedReason(tech.page, sha), {
      timeout: 45_000,
      message: "the pinned manual was never kept on the technician's device",
    })
    .toBe("pinned");
  await tech.page.goto(`/work-orders/${wo}`);
  await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(
    "d01 press jams on the second stroke",
    { timeout: 20_000 },
  );
  const row = tech.page
    .getByTestId("docs-section")
    .getByTestId("doc-row")
    .filter({ hasText: "Press d01 manual" });
  await expect(row).toContainText("from the asset");
  await expect(row.getByTestId("doc-offline")).toBeVisible();

  // 3. Offline: the manual opens from the device
  await tech.context.setOffline(true);
  await row.getByRole("button", { name: "Open" }).click();
  await expect(row.getByTestId("doc-viewer")).toHaveAttribute("data-source", "cache");
  const frame = row.locator("iframe");
  await expect(frame).toHaveAttribute("title", "press-d01.pdf");
  const src = (await frame.getAttribute("src")) ?? "";
  expect(src).toMatch(/^blob:/);
  const shown = await tech.page.evaluate(async (src) => {
    const bytes = new Uint8Array(await (await fetch(src)).arrayBuffer());
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }, src);
  expect(shown).toBe(sha);
  await tech.context.close();
});
