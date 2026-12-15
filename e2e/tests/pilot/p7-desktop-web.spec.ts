// Pilot scenario 7 (plan 4.3 item 10, 5.10; contracts §3, §21, §34): the manager's desktop
// browser. `/trust` offers the plant's CA — the downloaded certificate is the one whose key phones
// pin — and the instructions for each system. The web app over HTTPS keeps working offline: a
// work order edited and commented without the network goes out when the network is back. The
// camera path of `/scan` needs the browser's `BarcodeDetector`; without it the page offers the code
// field, which opens the asset.

import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { goToSyncPage, unsyncedBadge, waitForConfirmed, waitForRecord } from "../sync/browser.ts";
import type { HealthResponse } from "../sync/types.ts";
import { adminCall, asset, browserFor, createPerson, nodeFor, usePilot } from "./pilot.ts";

const pilot = usePilot("P7");

function spkiFingerprint(pem: string): string {
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return `sha256:${createHash("sha256").update(spki).digest("base64")}`;
}

interface AdminWorkOrder {
  work_order_id: string;
  number: string;
  title: string;
  status: string;
  priority: string;
}

test.describe("4.3 item 10 — the manager's desktop browser: the CA from /trust, offline over HTTPS, scan without a camera", () => {
  test("/trust offers the CA and the instructions for every system", async ({ browser }) => {
    const p = pilot();
    const health = await p.stand.expect<HealthResponse>("GET", "/api/health");
    // Signed out: /trust is one of the public pages.
    const context = await browser.newContext({ baseURL: p.stand.url, ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      await page.goto("/trust");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Trust this server");
      await expect(page.getByTestId("fingerprint")).toHaveText(health.fingerprint);
      const link = page.getByRole("link", { name: "Download CA certificate" });
      await expect(link).toHaveAttribute("href", "/api/trust/ca.crt");
      const downloading = page.waitForEvent("download");
      await link.click();
      const download = await downloading;
      const pem = readFileSync(await download.path(), "utf8");
      expect(pem).toContain("BEGIN CERTIFICATE");
      expect(new X509Certificate(pem).ca, "a CA certificate").toBe(true);
      expect(spkiFingerprint(pem), "the CA whose key the plant QR and phones pin").toBe(
        health.fingerprint,
      );
      const folds = page.locator("details.fold");
      // Contracts §51 (track CA): the phones' steps follow the desktop ones, then Linux and Firefox.
      const steps = ["Windows", "macOS", "iPhone and iPad", "Android", "Linux", "Firefox"];
      await expect(folds.locator("summary")).toHaveText(steps);
      for (const name of steps) {
        const fold = folds.filter({ has: page.locator("summary", { hasText: name }) });
        await fold.locator("summary").click();
        await expect(fold.locator("ol, ul, p").first()).toBeVisible();
      }
    } finally {
      await context.close();
    }
  });

  test("a work order changed offline goes out on reconnect; /scan without BarcodeDetector takes the code", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const techId = await createPerson(p, `Technician ${p.tag}`, "technician");
    const title = `Replace the palletizer light curtain ${p.tag}`;
    const wo = await adminCall<{ work_order_id: string; number: string }>(
      p,
      "POST",
      "/api/admin/work-orders",
      { title, assignee_id: techId, priority: "medium" },
    );
    const node = await nodeFor(p, managerId, `Manager ${p.tag} tablet`);
    const code = `${p.tag}-PAL`;
    const pal = await node.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Palletizer ${p.tag}`, code, { kind: "machine" }),
    });
    await node.syncOnce();

    const desk = await browserFor(browser, p, managerId);
    try {
      // 1. Offline over HTTPS: the page, an edit and a comment, queued.
      await waitForRecord(desk.page, "work_order", wo.work_order_id);
      await desk.page.goto(`/work-orders/${wo.work_order_id}`);
      await expect(desk.page.getByTestId("wo-number")).toHaveText(wo.number, { timeout: 20_000 });
      await desk.context.setOffline(true);
      await desk.page.getByRole("link", { name: "Edit" }).click();
      const form = desk.page.getByRole("form", { name: "Work order" });
      await form.getByLabel("Priority").selectOption("critical");
      await form.getByRole("button", { name: "Save changes" }).click();
      await expect(desk.page).toHaveURL(new RegExp(`/work-orders/${wo.work_order_id}$`));
      const composer = desk.page.getByTestId("wo-composer");
      await composer.getByLabel("Add a comment").fill("Curtain ordered, fitting tomorrow 7:00.");
      await composer.getByRole("button", { name: "Add comment" }).click();
      await expect(desk.page.getByTestId("wo-timeline")).toContainText("Curtain ordered");
      await expect(unsyncedBadge(desk.page)).toBeVisible();
      await goToSyncPage(desk.page);
      const before = await adminCall<{ work_orders: AdminWorkOrder[] }>(
        p,
        "GET",
        `/api/admin/work-orders?assignee_id=${techId}`,
      );
      expect(before.work_orders.find((w) => w.work_order_id === wo.work_order_id)?.priority).toBe(
        "medium",
      );

      // 2. Back online: the queue goes by itself.
      await desk.context.setOffline(false);
      await waitForConfirmed(desk.page);
      await expect(unsyncedBadge(desk.page)).toHaveCount(0, { timeout: 60_000 });
      const after = await adminCall<{ work_orders: AdminWorkOrder[] }>(
        p,
        "GET",
        `/api/admin/work-orders?assignee_id=${techId}`,
      );
      expect(after.work_orders.find((w) => w.work_order_id === wo.work_order_id)).toMatchObject({
        priority: "critical",
        status: "open",
      });
      const states = (await node.bootstrap()).states;
      expect(
        states
          .filter((s) => s.entity === "comment" && s.fields.entity_id === wo.work_order_id)
          .map((s) => s.fields.body),
      ).toEqual(["Curtain ordered, fitting tomorrow 7:00."]);
    } finally {
      await desk.context.close();
    }

    // 3. A browser without BarcodeDetector: no camera, the code field opens the asset.
    const noCamera = await browserFor(browser, p, managerId);
    try {
      await noCamera.context.addInitScript(() => {
        delete (window as { BarcodeDetector?: unknown }).BarcodeDetector;
      });
      await waitForRecord(noCamera.page, "asset", pal.entity_id);
      await noCamera.page.goto("/scan");
      await expect(noCamera.page.getByRole("heading", { level: 1 })).toHaveText("Scan", {
        timeout: 20_000,
      });
      expect(await noCamera.page.evaluate(() => "BarcodeDetector" in window)).toBe(false);
      const scanner = noCamera.page.getByTestId("asset-scan");
      await expect(noCamera.page.getByTestId("asset-scan-camera")).toHaveCount(0);
      await expect(scanner.getByRole("button", { name: "Scan" })).toHaveCount(0);
      await scanner.getByPlaceholder("Code, e.g. A-0042").fill(code);
      await scanner.getByRole("button", { name: "Open", exact: true }).click();
      await expect(noCamera.page).toHaveURL(new RegExp(`/assets/${pal.entity_id}\\?from=scan$`));
      await expect(noCamera.page.getByTestId("asset-code")).toHaveText(code);
    } finally {
      await noCamera.context.close();
    }
  });
});
