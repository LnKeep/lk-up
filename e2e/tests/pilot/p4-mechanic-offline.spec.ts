// Pilot scenario 3 of plan 4.3 (contracts §20, §27, §34): a mechanic in a zone without Wi-Fi. The
// machine's manual is pinned to it, so the technician's phone keeps it by itself. Offline, the
// technician scans the machine, opens a work order on it ("Number pending"), reads the pinned
// manual from the device, starts it, and finishes it with cause and action. Back online, the
// manager's list shows it done — numbered by the server — within a minute, and the server holds
// exactly one work order and each of its ops once.

import { createHash } from "node:crypto";
import type { AcceptedOp } from "@lkup/sync";
import { expect, type Page, test } from "@playwright/test";
import { hooks, unsyncedBadge, waitForConfirmed, waitForRecord } from "../sync/browser.ts";
import {
  asset,
  browserFor,
  createPerson,
  idFromUrl,
  nodeFor,
  PHONE,
  pinManual,
  statesOf,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P4");

/** Why the page's document cache (Cache Storage `lkup-docs-v1`) holds the blob, or null. */
function cachedReason(page: Page, sha: string): Promise<string | null> {
  return page.evaluate(async (sha) => {
    if (typeof caches === "undefined") return "no-cache-storage";
    const cache = await caches.open("lkup-docs-v1");
    const res = await cache.match(`https://lkup.invalid/blob/${sha}`);
    return res ? res.headers.get("x-lkup-reason") : null;
  }, sha);
}

test.describe("4.3 item 3 — a mechanic without Wi-Fi works a work order with the pinned manual", () => {
  test("offline: open a work order, read the pinned manual, cause and action, Done → the manager sees it done and numbered within a minute, once", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const code = `${p.tag}-CAP`;
    const machine = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Capper ${p.tag}`, code, { kind: "machine" }),
    });
    await manager.syncOnce();
    const manual = await pinManual(manager, p.site_id, machine.entity_id, `Capper manual ${p.tag}`);

    const techName = `Mechanic ${p.tag}`;
    const techId = await createPerson(p, techName, "technician");
    const tech = await browserFor(browser, p, techId, PHONE);
    const desk = await browserFor(browser, p, managerId);
    try {
      // Synced: the machine is in the replica and its pinned manual on the device.
      await waitForRecord(tech.page, "asset", machine.entity_id);
      await expect
        .poll(() => cachedReason(tech.page, manual.sha), {
          timeout: 45_000,
          message: "the pinned manual was never kept on the technician's phone",
        })
        .toBe("pinned");
      await desk.page.goto("/work-orders");
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
        timeout: 20_000,
      });

      // 1. No network from here: scan the machine, open a work order on it.
      await tech.context.setOffline(true);
      const tabs = tech.page.getByRole("navigation", { name: "Main navigation" });
      await tabs.getByRole("link", { name: "Scan" }).click();
      const detector = await tech.page.evaluate(
        () =>
          "BarcodeDetector" in window && typeof navigator.mediaDevices?.getUserMedia === "function",
      );
      if (detector) {
        const camera = tech.page.getByTestId("asset-scan-camera");
        await expect(camera).toBeVisible();
        await camera.getByRole("button", { name: "Cancel" }).click();
      }
      await tech.page.getByPlaceholder("Code, e.g. A-0042").fill(code);
      await tech.page.getByRole("button", { name: "Open", exact: true }).click();
      await expect(tech.page).toHaveURL(new RegExp(`/assets/${machine.entity_id}\\?from=scan$`));
      // contracts §183.4: New work order stays the first button, the main one
      const primary = tech.page.getByTestId("asset-actions").getByTestId("asset-primary");
      await expect(primary).toHaveText("New work order");
      await primary.click();
      const title = `Capper drops caps at station 2 ${p.tag}`;
      const form = tech.page.getByRole("form", { name: "Work order" });
      await expect(form.getByLabel(/^Asset/)).toHaveValue(machine.entity_id);
      await form.getByLabel("Title").fill(title);
      await form.getByLabel("Priority").selectOption("high");
      await form.getByLabel(/^Assignee/).selectOption(techId);
      await form.getByRole("button", { name: "Create work order" }).click();
      await tech.page.waitForURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
      const woId = idFromUrl(tech.page, "work-orders");
      await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(title);
      await expect(tech.page.getByTestId("wo-number")).toHaveText("Number pending");

      // 2. The pinned manual, from the machine, opens from the device.
      const row = tech.page
        .getByTestId("docs-section")
        .getByTestId("doc-row")
        .filter({ hasText: `Capper manual ${p.tag}` });
      await expect(row).toContainText("from the asset");
      await expect(row.getByTestId("doc-offline")).toBeVisible();
      await row.getByRole("button", { name: "Open" }).click();
      await expect(row.getByTestId("doc-viewer")).toHaveAttribute("data-source", "cache");
      const src = (await row.locator("iframe").getAttribute("src")) ?? "";
      expect(src).toMatch(/^blob:/);
      const shown = await tech.page.evaluate(async (src) => {
        const bytes = new Uint8Array(await (await fetch(src)).arrayBuffer());
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      }, src);
      expect(shown).toBe(createHash("sha256").update(manual.bytes).digest("hex"));

      // 3. Start, then Done with cause and action — all in the queue.
      const bar = tech.page.getByTestId("wo-actions");
      await bar.getByRole("button", { name: "Start", exact: true }).click();
      await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");
      await bar.getByRole("button", { name: "Done" }).click();
      const sheet = bar.getByTestId("wo-done");
      await sheet.getByLabel(/^Cause\s*(optional)?$/).fill("Worn star wheel at station 2");
      await sheet.getByLabel("Action taken").fill("Replaced the star wheel per manual §4.2");
      // Contracts §41: the plant may require fields before Done (the demo org requires its
      // safety permit, a checkbox); each is a value row queued before the status update.
      const permits = sheet.locator('input[type="checkbox"][data-kind="boolean"]');
      const permitCount = await permits.count();
      for (let i = 0; i < permitCount; i += 1) await permits.nth(i).check();
      await sheet.getByRole("button", { name: "Confirm done" }).click();
      await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
      await expect(unsyncedBadge(tech.page)).toBeVisible();
      const queued = await hooks(tech.page).pending();
      expect(queued.map((o) => `${o.entity}/${o.kind}`)).toEqual([
        "work_order/create",
        "work_order/update",
        "wo_status_transition/append",
        ...Array.from({ length: permitCount }, () => "custom_field_value/create"),
        "work_order/update",
        "wo_status_transition/append",
      ]);
      await expect(
        desk.page.getByRole("table", { name: "Work orders" }).getByRole("row", { name: title }),
      ).toHaveCount(0);

      // 4. Online: the manager's list has it done and numbered within a minute.
      await tech.context.setOffline(false);
      const back = Date.now();
      await desk.page.getByRole("button", { name: "All" }).click();
      const managerRow = desk.page
        .getByRole("table", { name: "Work orders" })
        .getByRole("row")
        .filter({ hasText: title });
      await expect(managerRow).toHaveCount(1, { timeout: 60_000 });
      await expect(managerRow).toContainText("Done", { timeout: 60_000 });
      await expect(managerRow).toContainText(/WO-\d+/, { timeout: 60_000 });
      const elapsed = Date.now() - back;
      test
        .info()
        .annotations.push({ type: "reconnect", description: `${elapsed} ms to the manager` });
      expect(elapsed, "at the manager within a minute").toBeLessThan(60_000);
      await waitForConfirmed(tech.page);
      await expect(tech.page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/);
      const number = (await tech.page.getByTestId("wo-number").textContent()) ?? "";
      await expect(managerRow).toContainText(number);

      // 5. On the server: one work order, done with cause and action, and every op once.
      const states = await statesOf(manager);
      const wos = states.filter((s) => s.entity === "work_order" && s.fields.title === title);
      expect(wos.map((s) => s.entity_id)).toEqual([woId]);
      expect(wos[0]?.fields).toMatchObject({
        number,
        status: "done",
        asset_id: machine.entity_id,
        assignee_id: techId,
        cause: "Worn star wheel at station 2",
        action: "Replaced the star wheel per manual §4.2",
      });
      const cursor = (await manager.bootstrap()).cursor;
      const log = await manager.pull(0, cursor);
      const mine = log.ops.filter(
        (o: AcceptedOp) =>
          o.entity_id === woId || o.payload.work_order_id === woId || o.payload.entity_id === woId,
      );
      const ids = mine.map((o) => o.op_id);
      expect(new Set(ids).size, "no op twice in the log").toBe(ids.length);
      expect(mine.map((o) => `${o.entity}/${o.kind}`)).toEqual(
        queued.map((o) => `${o.entity}/${o.kind}`),
      );
      expect(ids.sort()).toEqual(queued.map((o) => o.op_id).sort());
      const create = mine.find((o) => o.kind === "create");
      expect(create?.result.assigned?.number).toBe(number);
    } finally {
      await tech.context.close();
      await desk.context.close();
    }
  });
});
