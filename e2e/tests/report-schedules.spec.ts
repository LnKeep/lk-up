// Saved reports sent by email on a schedule (contracts §91.3) against the real server and a fake
// SMTP server (§42's test mailer). The admin points the email channel at it; a manager with an
// address builds and saves a report, opens **Send by email…**, schedules it every Monday at 07:00
// for herself and a second manager (a technician is not offered), asks for a copy now — the mail
// arrives with the report's name in the subject and a PDF and a CSV attached — finds the schedule
// under Settings → Scheduled reports and deletes it. The sweep itself (a run mailed once, never
// twice) is the server's unit test: the smoke server's clock cannot be moved.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { type FakeSmtp, startFakeSmtp } from "./fake-smtp.ts";
import { adminCall, browserFor, createPerson, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("RS", SMOKE_URL, SMOKE_ADMIN_FILE);
const ULID = /\/([0-9A-HJKMNP-TV-Z]{26})$/;

let smtp: FakeSmtp | null = null;

test.afterAll(async ({ request }) => {
  // the channel off again, whatever happened above (the pilot's own stand is closed by now)
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  await request.delete("/api/admin/email", {
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  await smtp?.close();
});

test("a manager sends a saved report by email on a schedule; a copy arrives with the PDF and the CSV", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  smtp = await startFakeSmtp();
  await adminCall(p, "PUT", "/api/admin/email", {
    host: "127.0.0.1",
    port: smtp.port,
    security: "none",
    user: null,
    from_address: "cmms@plant.example",
    from_name: null,
  });
  const miaMail = `mia.${p.tag.toLowerCase()}@plant.example`;
  const miaId = await createPerson(p, `Mia ${p.tag}`, "manager", { email: miaMail });
  const noraId = await createPerson(p, `Nora ${p.tag}`, "manager", {
    email: `nora.${p.tag.toLowerCase()}@plant.example`,
  });
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician", {
    email: `tech.${p.tag.toLowerCase()}@plant.example`,
  });
  const name = `Mailed ${p.tag}`;

  const desk = await browserFor(browser, p, miaId);
  try {
    const page = desk.page;
    // ----- a saved report: work orders by type -----
    await page.goto("/reports/new");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("New report", {
      timeout: 20_000,
    });
    await page.getByTestId("rb-dataset").selectOption("work_orders");
    await page.getByTestId("rb-group-1").selectOption("type");
    await page.getByTestId("rb-name").fill(name);
    await page.getByTestId("rb-save").click();
    await expect(page).toHaveURL(ULID, { timeout: 20_000 });
    const reportId = ULID.exec(new URL(page.url()).pathname)?.[1] ?? "";
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);

    // ----- Send by email…: every Monday at 07:00 for the two managers -----
    const panel = page.getByTestId("rs-panel");
    await expect(panel.getByText("This report is not sent by email yet.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(panel.getByTestId("rs-email-off")).toHaveCount(0);
    await panel.getByTestId("rb-email").click();
    const dialog = page.getByTestId("rs-dialog");
    await dialog.getByTestId("rs-frequency").selectOption("weekly");
    await dialog.getByTestId("rs-day").selectOption("1");
    await dialog.getByTestId("rs-time").fill("07:00");
    await expect(dialog.getByTestId(`rs-recipient-${noraId}`)).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByTestId(`rs-recipient-${techId}`)).toHaveCount(0);
    await dialog.getByTestId(`rs-recipient-${miaId}`).check();
    await dialog.getByTestId(`rs-recipient-${noraId}`).check();
    await dialog.getByTestId("rs-save").click();
    await expect(dialog).toHaveCount(0);
    const item = panel.getByTestId("rs-item");
    await expect(item.getByTestId("rs-rule")).toHaveText("Every Monday at 07:00");
    await expect(item).toContainText(`To: Mia ${p.tag}, Nora ${p.tag}`);
    await expect(item).toContainText("Next:");

    // ----- a copy now: the mail with the PDF and the CSV -----
    await item.getByTestId("rs-copy").click();
    await expect(panel.getByTestId("rs-note")).toHaveText(`A copy is on its way to ${miaMail}.`);
    await expect
      .poll(() => smtp?.received.filter((m) => m.to.includes(miaMail)).length ?? 0, {
        timeout: 30_000,
      })
      .toBe(1);
    const mail = smtp.received.find((m) => m.to.includes(miaMail));
    expect(mail?.subject).toBe(`Report: ${name}`);
    const raw = mail?.text ?? "";
    expect(raw).toMatch(/Content-Type: application\/pdf/i);
    expect(raw).toMatch(/Content-Type: text\/csv/i);
    expect(raw).toContain(`lkup-report-mailed-${p.tag.toLowerCase()}`);
    // only the caller got the copy
    expect(smtp.received.some((m) => m.to.some((to) => to.startsWith("nora.")))).toBe(false);

    // ----- Settings → Scheduled reports: listed with its report, then deleted -----
    await page.goto("/settings");
    await page.getByRole("link", { name: /^Scheduled reports/ }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Scheduled reports");
    const listed = page.getByTestId("rs-item").filter({ hasText: name });
    await expect(listed.getByRole("link", { name })).toHaveAttribute(
      "href",
      `/reports/saved/${reportId}`,
    );
    await listed.getByTestId("rs-delete").click();
    await page.getByTestId("rs-delete-confirm").click();
    await expect(page.getByTestId("rs-item").filter({ hasText: name })).toHaveCount(0);
  } finally {
    await desk.context.close();
  }
});
