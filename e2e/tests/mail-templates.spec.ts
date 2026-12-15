// Mail templates (contracts §92) against the real server and a fake SMTP server (§42's test
// mailer): the admin points the email channel at it; a technician with an address switches the
// email of «assigned to me» on; in Settings → Mail templates the admin gets an unknown placeholder
// refused with the kind's list, previews a subject and an opening paragraph with sample data and
// saves them; the next work order assigned to the technician is mailed with that subject and the
// paragraph over the generated line and link; «Reset to default» brings the default mail back.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { type FakeSmtp, startFakeSmtp } from "./fake-smtp.ts";
import { serverOnly, signIn, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36);
const ULID = /\/([0-9A-HJKMNP-TV-Z]{26})$/;

function adminHeaders(): Record<string, string> {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

/** A work order for `personId` through the form; its id. */
async function assignWorkOrder(page: Page, title: string, personId: string): Promise<string> {
  await page.goto("/work-orders/new");
  const form = page.getByRole("form", { name: "Work order" });
  await form.getByLabel("Title").fill(title);
  const assignee = form.getByLabel(/^Assignee/);
  await expect(assignee.locator(`option[value="${personId}"]`)).toHaveCount(1, {
    timeout: 20_000,
  });
  await assignee.selectOption(personId);
  await form.getByRole("button", { name: "Create work order" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await synced(page);
  return ULID.exec(new URL(page.url()).pathname)?.[1] ?? "";
}

let smtp: FakeSmtp | null = null;

test.beforeEach(() => {
  serverOnly();
});

test.afterAll(async ({ request }) => {
  // the channel off again, whatever happened above
  await request.delete("/api/admin/email", { headers: adminHeaders() });
  await smtp?.close();
});

test("an admin's template gives the next mail its subject and opening paragraph; reset brings the default back", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  smtp = await startFakeSmtp();
  const headers = adminHeaders();
  const set = await page.request.put("/api/admin/email", {
    headers,
    data: {
      host: "127.0.0.1",
      port: smtp.port,
      security: "none",
      user: null,
      from_address: "cmms@plant.example",
      from_name: null,
    },
  });
  expect(set.status(), "PUT /api/admin/email").toBe(200);

  // A technician with an address who switched the email of «assigned to me» on.
  const email = `mira.${RUN}@plant.example`;
  const created = await page.request.post("/api/admin/people", {
    headers,
    data: { name: `Mira ${RUN}`, role: "technician", email },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  const { code } = (await invite.json()) as { code: string };
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const tech = await context.newPage();
    await signInWith(tech, code);
    const token = await tech.evaluate(() => localStorage.getItem("lkup.session_token"));
    const prefs = await tech.request.put("/api/session/notifications/prefs", {
      headers: { Authorization: `Bearer ${token}` },
      data: { channel: "email", prefs: { wo_assigned: true } },
    });
    expect(prefs.status(), "PUT /api/session/notifications/prefs").toBe(200);
  } finally {
    await context.close();
  }

  // Settings → Mail templates: the kind, its placeholders and the default preview.
  await signIn(page);
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^Mail templates/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Mail templates");
  await page.getByTestId("mail-template-kind").selectOption("wo_assigned");
  await page.getByTestId("mail-template-locale").selectOption("en");
  await expect(page.getByTestId("mail-template-placeholders")).toHaveText(
    "Placeholders: {number}{title}{by}",
  );
  await expect(page.getByTestId("mail-preview-subject")).toHaveText(
    "WO-1042 assigned to you: Replace the conveyor belt",
  );

  // An unknown placeholder is refused with the kind's list.
  const subject = page.getByTestId("mail-template-subject");
  await subject.fill("Job {number} at {site}");
  await page.getByTestId("mail-template-save").click();
  await expect(
    page.getByText("Unknown placeholder {site}. This notification has {number}, {title}, {by}."),
  ).toBeVisible();

  // The preview with sample data, then save.
  await subject.fill("Job {number} for you: {title}");
  await page.getByTestId("mail-template-intro").fill("Hello from the maintenance office.");
  await page.getByTestId("mail-template-preview-run").click();
  await expect(page.getByTestId("mail-preview-subject")).toHaveText(
    "Job WO-1042 for you: Replace the conveyor belt",
  );
  await expect(page.getByTestId("mail-preview-body")).toContainText(
    "Hello from the maintenance office.\n\nWO-1042 assigned to you: Replace the conveyor belt",
  );
  await page.getByTestId("mail-template-save").click();
  await expect(page.getByTestId("mail-template-state")).toHaveText("Changed");
  await synced(page);

  // The next work order for the technician: mailed with the template.
  const title = `E2E ${RUN} belt slipping`;
  const woId = await assignWorkOrder(page, title, person_id);
  await expect
    .poll(() => smtp?.received.filter((m) => m.to.includes(email)).length, { timeout: 30_000 })
    .toBe(1);
  const first = smtp.received.filter((m) => m.to.includes(email))[0];
  expect(first?.subject).toMatch(new RegExp(`^Job WO-\\d+ for you: ${title}$`));
  expect(first?.text).toMatch(
    new RegExp(`^Hello from the maintenance office\\.\\n\\nWO-\\d+ assigned to you: ${title}\\n`),
  );
  expect(first?.text).toContain(`/work-orders/${woId}\n`);

  // Reset to default: the next mail is the generated one again.
  await page.goto("/settings/mail-templates");
  await page.getByTestId("mail-template-kind").selectOption("wo_assigned");
  await page.getByTestId("mail-template-locale").selectOption("en");
  await expect(page.getByTestId("mail-template-subject")).toHaveValue(
    "Job {number} for you: {title}",
  );
  await page.getByTestId("mail-template-reset").click();
  await expect(page.getByTestId("mail-template-state")).toHaveText("Default");
  await expect(page.getByTestId("mail-template-subject")).toHaveValue("");
  await synced(page);
  const second = `E2E ${RUN} chain loose`;
  await assignWorkOrder(page, second, person_id);
  await expect
    .poll(() => smtp?.received.filter((m) => m.to.includes(email)).length, { timeout: 30_000 })
    .toBe(2);
  const again = smtp.received.filter((m) => m.to.includes(email))[1];
  expect(again?.subject).toMatch(new RegExp(`^WO-\\d+ assigned to you: ${second}$`));
  expect(again?.text).toMatch(new RegExp(`^WO-\\d+ assigned to you: ${second}\\n`));
});
