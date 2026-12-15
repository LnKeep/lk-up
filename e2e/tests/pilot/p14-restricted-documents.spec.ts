// Pilot scenario 14 (contracts §50; plan 4.2 phase 3, 5.5, 5.10, 5.11; criterion 8 and item 11 of
// plan 4.3): restricted documents. The admin uploads a restricted PDF from the desktop and grants
// a technician; the technician opens it online — the file comes from the server with `no-store`
// and an audit row appears in Settings → Security; neither the technician's replica nor their
// Cache Storage holds anything of it. The operator's Documents page shows nothing and the direct
// URLs answer 403 (the file by `?token=` too) or "not found". After the revoke the technician gets
// 403. A general document still syncs. The phone check of 0.13.0: the add page says restricted is
// online only by itself, and a restricted PDF opens full screen like a general one — the file is
// requested once for Open → Full screen → Close. The phone check of 0.13.2 (contracts §60.4): the
// opened viewer's Full screen is not under the sticky top rail, and the bottom bar's Open puts the
// same frame in Full screen without loading the file again.

import { createHash } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { hooks, waitForRecord } from "../sync/browser.ts";
import { restrictedFilePath, restrictedReadRoutes } from "../sync/restricted.ts";
import {
  asset,
  browserFor,
  createPerson,
  idFromUrl,
  nodeFor,
  PHONE,
  pinManual,
  sessionToken,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P14");

/** Whether the page's Cache Storage holds the blob anywhere (any cache, any key naming it). */
function cachedAnywhere(page: Page, sha: string): Promise<boolean> {
  return page.evaluate(async (sha) => {
    if (typeof caches === "undefined") return false;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) if (request.url.includes(sha)) return true;
    }
    return false;
  }, sha);
}

test.describe("contracts §50 — restricted documents live on the server only", () => {
  test("the admin uploads and grants; the technician opens it online, audited, nothing on the device; the operator never; revoke; general still syncs", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const p = pilot();
    const adminName = `Admin ${p.tag}`;
    const techName = `Technician ${p.tag}`;
    const adminId = await createPerson(p, adminName, "admin");
    const techId = await createPerson(p, techName, "technician");
    const operatorId = await createPerson(p, `Operator ${p.tag}`, "operator");
    const title = `Press wiring ${p.tag}`;
    const bytes = Buffer.from(
      `%PDF-1.4\n% ${title} ${Date.now()}\n${"Safety circuit of the press. ".repeat(60)}\n%%EOF\n`,
    );
    const sha = createHash("sha256").update(bytes).digest("hex");

    const desk = await browserFor(browser, p, adminId);
    const tech = await browserFor(browser, p, techId, PHONE);
    const op = await browserFor(browser, p, operatorId, PHONE);
    try {
      // 1. The admin adds a restricted PDF: one request, then its page.
      await desk.page.goto("/documents");
      await desk.page.getByRole("link", { name: "Add restricted document" }).click();
      const form = desk.page.getByTestId("restricted-form");
      // online only is what restricted is, not a setting (the phone check of 0.13.0)
      await expect(desk.page.getByTestId("online-only-note")).toContainText(
        "Restricted means online only — there is nothing else to switch on.",
      );
      // other scenarios add sites to this server: the technician's is chosen by id
      await form.getByLabel("Site").selectOption(p.site_id);
      await form.getByLabel("Title").fill(title);
      await form.getByLabel("Kind").selectOption("drawing");
      await form.getByLabel(/Description/).fill("Electrical cabinet, safety relays");
      await form
        .getByTestId("restricted-file")
        .setInputFiles({ name: "press-wiring.pdf", mimeType: "application/pdf", buffer: bytes });
      await form.getByLabel(/Revision label/).fill("Rev A");
      await form.getByRole("button", { name: "Add restricted document" }).click();
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
      await expect(desk.page.getByTestId("restricted-lamp")).toContainText("Restricted");
      const docId = idFromUrl(desk.page, "documents/restricted");
      const adminToken = await sessionToken(desk.page);
      const detail = await p.stand.expect<{ revisions: Array<{ id: string }> }>(
        "GET",
        `/api/documents/restricted/${docId}`,
        { token: adminToken ?? "" },
      );
      const revisionId = detail.revisions[0]?.id ?? "";
      expect(revisionId).not.toBe("");
      const doc = { id: docId, revision_id: revisionId };

      // 2. Grants: the technician of the site.
      await desk.page
        .getByTestId("restricted-grants")
        .getByRole("button", { name: "Grant access" })
        .click();
      const dialog = desk.page.getByTestId("grant-dialog");
      await dialog
        .getByLabel("Technician or manager of the site")
        .selectOption({ label: techName });
      await dialog.getByRole("button", { name: "Grant access" }).click();
      await expect(desk.page.getByTestId("restricted-grant")).toHaveText(new RegExp(techName));

      // 3. The technician opens it online from the Restricted section of Documents.
      await tech.page.goto("/documents");
      const section = tech.page.getByTestId("restricted-section");
      await section.getByRole("link", { name: title }).click();
      await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(title);
      await expect(tech.page.getByTestId("restricted-you-have-access")).toBeVisible();
      // Every load of the file, to count them: one viewing (Open → Full screen → Close) is one.
      const fileLoads: string[] = [];
      tech.page.on("request", (r) => {
        if (r.url().includes(restrictedFilePath(doc)) && r.method() === "GET")
          fileLoads.push(r.url());
      });
      const served = tech.page.waitForResponse(
        (r) => r.url().includes(restrictedFilePath(doc)) && r.request().method() === "GET",
      );
      await tech.page
        .getByTestId("restricted-revision")
        .first()
        .getByRole("button", { name: "Open" })
        .click();
      const response = await served;
      expect(response.status()).toBe(200);
      expect(response.headers()["cache-control"]).toBe("no-store");
      expect(response.headers()["content-type"]).toBe("application/pdf");
      await expect(tech.page.getByTestId("restricted-viewer").locator("iframe")).toHaveAttribute(
        "src",
        /\/file\?token=/,
      );
      // Scrolled to the viewer, its Full screen sits below the sticky top rail (on the iPhone the
      // rail covered it: scrolled to the very top, the button could not be tapped).
      const fullScreenButton = tech.page
        .getByTestId("restricted-viewer")
        .getByRole("button", { name: "Full screen" });
      await expect
        .poll(async () => {
          const rail = await tech.page.locator(".ui-shell__top").boundingBox();
          const button = await fullScreenButton.boundingBox();
          return rail && button ? Math.round(button.y - (rail.y + rail.height)) : -1;
        })
        .toBeGreaterThanOrEqual(0);
      // Full screen like a general document: the viewer itself becomes the layer over the app, its
      // frame is never reloaded — one viewing, one request to the server (and one audit row).
      await tech.page
        .getByTestId("restricted-viewer")
        .getByRole("button", { name: "Full screen" })
        .click();
      const full = tech.page.getByRole("dialog", { name: "press-wiring.pdf" });
      await expect(full.locator("iframe")).toHaveAttribute("src", /\/file\?token=/);
      await expect(full.getByTestId("doc-full-bar")).toBeVisible();
      await full.getByRole("button", { name: "Close" }).click();
      await expect(full).toHaveCount(0);
      await expect(tech.page.getByTestId("restricted-viewer").locator("iframe")).toHaveCount(1);
      // The bottom bar's Open: the current revision straight in Full screen, the same frame.
      await tech.page
        .getByRole("navigation", { name: "Document actions" })
        .getByRole("button", { name: "Open" })
        .click();
      await expect(full.getByTestId("doc-full-bar")).toBeVisible();
      await expect(full.locator("iframe")).toHaveAttribute("src", /\/file\?token=/);
      await full.getByRole("button", { name: "Close" }).click();
      await expect(full).toHaveCount(0);
      await tech.page.waitForTimeout(1_000);
      expect(fileLoads, "Open → Full screen → Close → Open loads the file once").toHaveLength(1);

      // … and an audit row appears in Settings → Security.
      await desk.page.goto("/settings/security");
      const log = desk.page.getByRole("table", { name: "Audit log" });
      await expect(
        log
          .getByRole("row")
          .filter({ hasText: "Restricted document opened" })
          .filter({ hasText: techName })
          .first(),
      ).toBeVisible({ timeout: 15_000 });

      // 4. Nothing of it on the technician's device: not in the replica, not in Cache Storage.
      await hooks(tech.page).syncNow();
      expect(await hooks(tech.page).get("document", docId)).toBeNull();
      expect(await hooks(tech.page).get("document_revision", revisionId)).toBeNull();
      expect(await cachedAnywhere(tech.page, sha)).toBe(false);
      expect((await p.stand.call("GET", `/blobs/${sha}`, { token: adminToken ?? "" })).status).toBe(
        404,
      );

      // 5. The operator: nothing on the Documents page; the direct URLs refuse.
      await op.page.goto("/documents");
      await expect(op.page.getByRole("heading", { level: 1 })).toHaveText("Documents", {
        timeout: 20_000,
      });
      await expect(op.page.getByTestId("restricted-section")).toHaveCount(0);
      await expect(op.page.getByText(title)).toHaveCount(0);
      await op.page.goto(`/documents/restricted/${docId}`);
      await expect(op.page.getByText("Document not found")).toBeVisible({ timeout: 20_000 });
      const opToken = (await sessionToken(op.page)) ?? "";
      for (const path of restrictedReadRoutes(doc)) {
        expect((await p.stand.call("GET", path, { token: opToken })).status, path).toBe(403);
      }
      expect(
        (await p.stand.call("GET", `${restrictedFilePath(doc)}?token=${opToken}`)).status,
        "the file by ?token= as operator",
      ).toBe(403);
      expect((await p.stand.call("GET", `/blobs/${sha}?token=${opToken}`)).status).toBe(404);
      expect(await hooks(op.page).get("document", docId)).toBeNull();

      // 6. The admin revokes: the technician gets 403, the page says so.
      await desk.page.goto(`/documents/restricted/${docId}`);
      await desk.page
        .getByTestId("restricted-grant")
        .filter({ hasText: techName })
        .getByRole("button", { name: "Revoke" })
        .click();
      await expect(desk.page.getByTestId("restricted-grant")).toHaveCount(0);
      const techToken = (await sessionToken(tech.page)) ?? "";
      expect(
        (await p.stand.call("GET", restrictedFilePath(doc), { token: techToken })).status,
      ).toBe(403);
      await tech.page.reload();
      await expect(tech.page.getByText("You do not have access to this document")).toBeVisible({
        timeout: 20_000,
      });

      // 7. A general document still syncs to the technician.
      const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
      const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
      const machine = await manager.write({
        entity: "asset",
        kind: "create",
        payload: asset(p.site_id, `Press ${p.tag}`, `${p.tag}-PR`),
      });
      await manager.syncOnce();
      const manual = await pinManual(
        manager,
        p.site_id,
        machine.entity_id,
        `Press manual ${p.tag}`,
      );
      await waitForRecord(tech.page, "document", manual.document_id);
      await waitForRecord(tech.page, "document_revision", manual.revision_id);
    } finally {
      await desk.context.close();
      await tech.context.close();
      await op.context.close();
    }
  });
});
