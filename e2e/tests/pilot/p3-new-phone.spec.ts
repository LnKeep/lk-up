// Pilot scenario 3 (plan 4.3 item 2b, 5.8; contracts §17, §19, §26, §34): a new phone on the
// plant network. The admin's Settings → Server shows the plant QR (address, CA fingerprint,
// instance); a fresh browser follows its link to `/connect`, signs in with an invite and is synced
// — its first work order on the home screen — in under 60 seconds. A second fresh browser has no
// invite: it asks for access, the admin approves it as a technician under Settings → Devices, and
// it lands signed in as that technician.
//
// A browser cannot open `lkup://connect` (the phone app registers that scheme), so the link is the
// QR's query on the server's own `/connect`, which a browser is served by; the phone app's scan of
// the same QR is the owner's check on the phones (docs/PHONE_TEST.md).

import { expect, type Page, test } from "@playwright/test";
import type { HealthResponse } from "../sync/types.ts";
import {
  adminCall,
  browserFor,
  createPerson,
  inviteFor,
  PHONE,
  sessionToken,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P3");

/** From `/connect` to the invite form of `/sign-in`, as a person would: the page's own link. */
async function signInFromConnect(page: Page, code: string): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Connect");
  await expect(page.getByText("This site is the server")).toBeVisible();
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByRole("button", { name: "Invite code" }).click();
  const input = page.getByLabel("Invite code");
  await expect(input).toBeEnabled(); // disabled until the local database is open
  await input.fill(code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

test.describe("4.3 item 2b — a new phone joins through the plant QR: an invite, or an approval", () => {
  test("the plant QR's link and an invite: signed in and synced within 60 s; ask for access, approved as a technician", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const p = pilot();
    const health = await p.stand.expect<HealthResponse>("GET", "/api/health");
    const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
    const desk = await browserFor(browser, p, adminId);
    try {
      // The plant QR on Settings → Server: this server's address, fingerprint and instance.
      await desk.page.goto("/settings/server");
      await desk.page.locator("details.server__qr > summary").click();
      const qrText = (await desk.page.getByTestId("connect-qr").getAttribute("data-text")) ?? "";
      const qr = new URL(qrText);
      expect(qr.protocol).toBe("lkup:");
      expect(qr.searchParams.get("fp")).toBe(health.fingerprint);
      expect(qr.searchParams.get("id")).toBe(health.instance_id);
      expect(qr.searchParams.get("url")).toMatch(/^https:\/\/[^/]+:\d+$/);
      expect(qr.searchParams.get("invite"), "the plant QR grants nothing by itself").toBeNull();

      // 1. With an invite: a technician with a work order waiting for them.
      const techName = `Tomás ${p.tag}`;
      const techId = await createPerson(p, techName, "technician");
      const woTitle = `Check the capper torque ${p.tag}`;
      await adminCall(p, "POST", "/api/admin/work-orders", {
        title: woTitle,
        assignee_id: techId,
      });
      const code = await inviteFor(p, techId);
      const phone = await browser.newContext({
        ...PHONE,
        baseURL: p.stand.url,
        ignoreHTTPSErrors: true,
      });
      try {
        const page = await phone.newPage();
        const started = Date.now();
        await page.goto(`/connect${qr.search}`);
        await signInFromConnect(page, code);
        const mine = page.getByTestId("assigned-to-me");
        await expect(mine.getByRole("link", { name: new RegExp(woTitle) })).toBeVisible({
          timeout: 60_000,
        });
        await expect(mine.getByText(/^WO-\d+$/)).toBeVisible();
        const elapsed = Date.now() - started;
        test.info().annotations.push({ type: "sign-in", description: `${elapsed} ms to synced` });
        expect(elapsed, "signed in and synced in under 60 s").toBeLessThan(60_000);
        const token = await sessionToken(page);
        const session = await p.stand.expect<{ person_id: string; role: string }>(
          "GET",
          "/api/session",
          { token: token ?? "" },
        );
        expect(session).toMatchObject({ person_id: techId, role: "technician" });
      } finally {
        await phone.close();
      }

      // 2. Without an invite: ask for access; the admin approves on Settings → Devices.
      const askerName = `Asker ${p.tag}`;
      const asker = await browser.newContext({
        ...PHONE,
        baseURL: p.stand.url,
        ignoreHTTPSErrors: true,
      });
      try {
        const device = await asker.newPage();
        await device.goto(`/connect${qr.search}`);
        await device.getByRole("link", { name: "Sign in", exact: true }).click();
        await expect(device.getByLabel("Email or name")).toBeEnabled();
        await device.getByRole("button", { name: "Ask for access" }).click();
        await device.getByLabel("Your name").fill(askerName);
        await device.getByLabel(/^Note for the administrator/).fill(`pilot ${p.tag}: second shift`);
        await device.getByRole("button", { name: "Send request" }).click();
        await expect(device.getByTestId("access-waiting")).toContainText(askerName);

        await desk.page.goto("/settings/devices");
        const row = desk.page
          .getByRole("table", { name: "Pending devices" })
          .getByRole("row")
          .filter({ hasText: askerName });
        await expect(row).toContainText(`pilot ${p.tag}: second shift`, { timeout: 20_000 });
        await row.getByRole("button", { name: "Approve" }).click();
        const dialog = desk.page.getByRole("dialog", { name: `Approve ${askerName}?` });
        await expect(dialog.getByLabel("Name")).toHaveValue(askerName);
        await dialog.getByLabel("Role").selectOption("technician");
        await dialog.getByRole("button", { name: "Approve" }).click();
        await expect(dialog).toHaveCount(0);

        // The asking browser signs in by itself as that technician.
        await device.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
        await expect(device.getByRole("heading", { level: 1 })).toHaveText("Hi, Asker");
        await expect(device.getByTestId("assigned-to-me")).toBeVisible({ timeout: 20_000 });
        const token = await sessionToken(device);
        const me = await p.stand.expect<{ role: string; person_id: string }>(
          "GET",
          "/api/session",
          { token: token ?? "" },
        );
        expect(me.role).toBe("technician");
        expect(me.person_id).not.toBe(techId);
      } finally {
        await asker.close();
      }
    } finally {
      await desk.context.close();
    }
  });
});
