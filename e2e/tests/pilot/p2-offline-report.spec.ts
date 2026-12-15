// Pilot scenario 2 (plan 4.3 item 2a, 5.10; contracts §21–§23, §29, §34): an operator's phone
// browser, synced and switched to Spanish, loses the network. Scan with a typed code opens the
// asset from the replica; "Reportar un problema" takes "La línea está parada" with the machine
// stopped and a photo — all queued on the device. Back online, the queue goes by itself: the server
// has the request (numbered, critical, the operator as reporter), its photo (the bytes too) and an
// ongoing downtime of the asset linked to it; the manager's triage lists it and shows the photo.
// The scan lands on the operator's landing (contracts §39): Report a problem first; offline the
// count of open reports cannot be checked, so the neutral line shows and nothing else.

import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { hooks, unsyncedBadge, waitForConfirmed, waitForRecord } from "../sync/browser.ts";
import {
  asset,
  browserFor,
  createPerson,
  idFromUrl,
  nodeFor,
  PHONE,
  pngBytes,
  statesOf,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P2");

const TITLE = "La línea está parada";

test.describe("4.3 item 2a — an operator's phone without the network reports a stopped line in Spanish with a photo", () => {
  test("scan → asset from the replica → request with photo and downtime offline → the server and the triage", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const code = `${p.tag}-L1`;
    const line = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Line 1 filler ${p.tag}`, code, { kind: "machine" }),
    });
    await manager.syncOnce();
    const title = `${TITLE} ${p.tag}`;
    const photo = pngBytes(0x2a2a2a);
    const photoSha = createHash("sha256").update(photo).digest("hex");

    const operatorId = await createPerson(p, `Operadora ${p.tag}`, "operator");
    const op = await browserFor(browser, p, operatorId, PHONE);
    try {
      // Synced: the asset is in the replica. The operator reads the app in Spanish.
      await waitForRecord(op.page, "asset", line.entity_id);
      // Contracts §137.5: on a phone the language switch is a row of the More sheet.
      await op.page.locator(".ui-shell__tab-more").click();
      const language = op.page.getByTestId("sheet-language");
      await language.getByRole("button", { name: "Español" }).click();
      await expect(language.getByRole("button", { name: "Español" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await op.page.keyboard.press("Escape");
      await expect(language).toBeHidden();
      const tabs = op.page.getByRole("navigation", { name: "Navegación principal" });
      await expect(tabs.getByRole("link", { name: "Escanear" })).toBeVisible();

      // 1. Offline from here on: every step is in-app navigation over the replica.
      await op.context.setOffline(true);
      await tabs.getByRole("link", { name: "Escanear" }).click();
      await expect(op.page).toHaveURL(/\/scan$/);
      const detector = await op.page.evaluate(
        () =>
          "BarcodeDetector" in window && typeof navigator.mediaDevices?.getUserMedia === "function",
      );
      if (detector) {
        // Where the browser has a barcode detector the camera opens by itself; headless has none.
        const camera = op.page.getByTestId("asset-scan-camera");
        await expect(camera).toBeVisible();
        await camera.getByRole("button", { name: "Cancelar" }).click();
      }
      await op.page.getByPlaceholder("Código, p. ej. A-0042").fill(code.toLowerCase());
      await op.page.getByRole("button", { name: "Abrir", exact: true }).click();
      await expect(op.page).toHaveURL(new RegExp(`/assets/${line.entity_id}\\?from=scan$`));
      await expect(op.page.getByTestId("asset-code")).toHaveText(code);
      // The landing by role (contracts §39): an operator gets Report a problem first, and offline
      // the open reports cannot be counted — the neutral line, no "I see it too".
      const landing = op.page.getByTestId("scan-landing");
      await expect(landing).toHaveAttribute("data-role", "operator");
      const landingActions = landing.getByTestId("landing-actions");
      // contracts §165: «Avisar al mecánico» (Tell the mechanic) follows it
      await expect(landingActions.getByRole("link")).toHaveText([
        "Reportar un problema",
        "Avisar al mecánico",
      ]);
      await expect(landing.getByTestId("open-reports")).toHaveAttribute(
        "data-state",
        "unavailable",
      );
      await expect(landing.getByTestId("see-it-too")).toHaveCount(0);
      await landingActions.getByRole("link", { name: "Reportar un problema" }).click();
      const form = op.page.getByTestId("request-form");
      await expect(form.getByLabel(/^Activo/)).toHaveValue(line.entity_id);
      await form.getByLabel("¿Qué falla?").fill(title);
      await form.getByLabel(/^Detalles/).fill("Se atascó la tapa en la estación 3.");
      await form.getByLabel("¿La máquina está parada?").check();
      await form
        .getByLabel(/^Foto/)
        .setInputFiles({ name: "linea.png", mimeType: "image/png", buffer: photo });
      await form.getByRole("button", { name: "Enviar reporte" }).click();
      await op.page.waitForURL(/\/requests\/[0-9A-HJKMNP-TV-Z]{26}$/);
      const requestId = idFromUrl(op.page, "requests");
      await expect(op.page.getByRole("heading", { level: 1 })).toHaveText(title);
      // Queued: the request, the stop and the photo's link wait on the device with the bytes.
      await expect(unsyncedBadge(op.page)).toBeVisible();
      const queued = (await hooks(op.page).pending()).map((o) => `${o.entity}/${o.kind}`);
      expect(queued.sort()).toEqual(
        ["attachment_link/append", "downtime_event/create", "request/create"].sort(),
      );
      expect((await manager.headBlob(photoSha)).status, "no bytes on the server yet").toBe(404);
      expect(
        (await statesOf(manager)).some((s) => s.entity === "request" && s.entity_id === requestId),
      ).toBe(false);

      // 2. Back online: the app sends the queue by itself (no Sync now), then the photo.
      await op.context.setOffline(false);
      await waitForConfirmed(op.page);
      await expect(unsyncedBadge(op.page)).toHaveCount(0, { timeout: 60_000 });
      await expect(op.page.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 15_000 });

      // 3. The server has the request, the photo's link and bytes, and the downtime.
      await expect
        .poll(async () => (await manager.headBlob(photoSha)).status, {
          timeout: 45_000,
          message: "the photo's bytes never reached the server",
        })
        .toBe(200);
      const states = await statesOf(manager);
      const request = states.find((s) => s.entity === "request" && s.entity_id === requestId);
      expect(request?.fields).toMatchObject({
        title,
        status: "new",
        priority: "critical",
        asset_id: line.entity_id,
        reporter_id: operatorId,
        number: expect.stringMatching(/^REQ-\d+$/),
      });
      const links = states.filter(
        (s) => s.entity === "attachment_link" && s.fields.entity_id === requestId,
      );
      expect(links.map((s) => [s.fields.entity, s.fields.kind, s.fields.blob_sha])).toEqual([
        ["request", "photo", photoSha],
      ]);
      const stops = states.filter(
        (s) => s.entity === "downtime_event" && s.fields.request_id === requestId,
      );
      expect(stops).toHaveLength(1);
      expect(stops[0]?.fields).toMatchObject({
        asset_id: line.entity_id,
        reason: "unspecified", // the request form preselects «Not specified» since §144
        reported_by: operatorId,
      });
      expect(stops[0]?.fields.ended_at ?? null, "the machine is still down").toBeNull();
      const bytes = await (await manager.getBlob(photoSha)).response.body();
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(photoSha);
    } finally {
      await op.context.close();
    }

    // 4. The manager's triage lists it under New, critical, with the photo on its page.
    const desk = await browserFor(browser, p, managerId);
    try {
      await desk.page.goto("/requests");
      await expect(desk.page.getByRole("tab", { name: /^New/ })).toHaveAttribute(
        "aria-selected",
        "true",
        { timeout: 20_000 },
      );
      const row = desk.page.getByRole("tabpanel").getByRole("row").filter({ hasText: title });
      await expect(row).toHaveCount(1, { timeout: 20_000 });
      await expect(row).toContainText("Critical");
      await expect(row).toContainText(`Operadora ${p.tag}`);
      await row.getByRole("link", { name: title }).click();
      const shown = desk.page.getByTestId("req-photos").locator("img");
      await expect(shown).toHaveCount(1);
      await expect
        .poll(() => shown.evaluate((img: HTMLImageElement) => img.naturalWidth), {
          timeout: 20_000,
          message: "the photo never loaded on the manager's page",
        })
        .toBe(1);
    } finally {
      await desk.context.close();
    }
  });
});
