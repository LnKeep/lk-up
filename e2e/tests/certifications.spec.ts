// Certifications and skills (contracts §87) against the real server: a manager adds two skills in
// Settings → Skills, gives a technician a Forklift certificate with a scan and an expired Welding
// one on the person's page; the People list shows both with their state; a work order requiring
// Welding assigned to the technician warns in the form and on the card — and is created all the
// same (the warning never blocks; the server accepts it); the technician on a phone-size browser
// opens Settings → My certificates and reads both, the scan link included, with nothing to change.
// The reminder sweep (30 days before) runs on the digest's clock and is covered by the server tests.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { expectNoAttentionCards, serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(
  page: Page,
  name: string,
  role: string,
): Promise<{ person_id: string; code: string }> {
  const created = await page.request.post("/api/admin/people", {
    headers: auth(),
    data: { name, role },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", {
    headers: auth(),
    data: { person_id },
  });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return { person_id, code: ((await invite.json()) as { code: string }).code };
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });
}

/** `YYYY-MM-DD`, `days` from today (UTC). */
function day(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** A one-pixel PNG: the certificate's «scan». */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test.beforeEach(() => {
  serverOnly();
});

test("skills, a certificate with a scan, the warning on assigning that never blocks, My certificates on a phone", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const tom = await personWithInvite(page, `Tom ${RUN} crt`, "technician");
  const mia = await personWithInvite(page, `Mia ${RUN} crt`, "manager");
  const forklift = `Forklift ${RUN}`;
  const welding = `Welding ${RUN}`;

  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  const manager = await context.newPage();
  await signInWith(manager, mia.code);
  await manager.setViewportSize({ width: 1280, height: 900 });

  // Settings → Skills: two skills of the whole organization.
  await manager.goto("/settings/skills");
  for (const name of [forklift, welding]) {
    await manager.getByTestId("skill-new").click();
    const form = manager.getByTestId("skill-form");
    await form.getByTestId("skill-name").fill(name);
    await form.getByTestId("skill-save").click();
    await expect(
      manager.getByTestId("skills").getByTestId("skill-name-cell").filter({ hasText: name }),
    ).toBeVisible();
  }
  await synced(manager);

  // The technician's page: a Forklift certificate valid for 10 more days (expires soon), with a
  // scan; a Welding one that ended last month.
  await manager.goto(`/settings/people/${tom.person_id}`);
  const certs = manager.getByTestId("certifications");
  await expect(certs).toBeVisible({ timeout: 20_000 });
  const add = async (skill: string, until: string, note: string) => {
    await certs.getByTestId("cert-new").click();
    const form = certs.getByTestId("cert-form");
    await form.getByTestId("cert-skill-select").selectOption({ label: skill });
    await form.getByTestId("cert-until-input").fill(until);
    await form.getByTestId("cert-note").fill(note);
    await form.getByTestId("cert-save").click();
    await expect(certs.getByTestId("cert").filter({ hasText: skill })).toBeVisible();
  };
  await add(forklift, day(10), "Card 4411");
  await add(welding, day(-30), "Card 17");
  const forkliftCert = certs.getByTestId("cert").filter({ hasText: forklift });
  await expect(forkliftCert.getByTestId("cert-state")).toHaveText("Expires soon");
  await expect(
    certs.getByTestId("cert").filter({ hasText: welding }).getByTestId("cert-state"),
  ).toHaveText("Expired");
  await forkliftCert.getByTestId("cert-add-scan").click();
  await certs
    .getByTestId("cert-scan-input")
    .setInputFiles({ name: "card.png", mimeType: "image/png", buffer: PNG });
  await expect(forkliftCert.getByTestId("cert-scan")).toHaveCount(1);
  await synced(manager);

  // People: the Skills column names both, the expired one as expired.
  await manager.goto("/settings/people");
  const row = manager.getByRole("row").filter({ hasText: `Tom ${RUN} crt` });
  await expect(row.getByTestId("person-skills")).toContainText(forklift);
  await expect(row.getByTestId("person-skills")).toContainText(`${welding} (expired`);

  // A work order requiring Welding, assigned to Tom: the form warns, Create still writes.
  await manager.goto("/work-orders/new");
  const form = manager.getByRole("form", { name: "Work order" });
  await form.getByLabel("Title").fill(`E2E ${RUN} weld the guard`);
  await form.getByLabel(/^Assignee/).selectOption(tom.person_id);
  await form.getByTestId("required-skills").getByRole("checkbox", { name: welding }).check();
  const warning = form.getByTestId("wo-form-skill-warnings");
  await expect(warning).toContainText(`Tom ${RUN} crt has no valid ${welding} (expired`);
  await form.getByRole("button", { name: "Create work order" }).click();
  await expect(manager).toHaveURL(/\/work-orders\/[0-9A-Z]{26}$/);
  await expect(manager.getByTestId("wo-skills")).toContainText(welding);
  await expect(manager.getByTestId("wo-skill-warnings")).toContainText("has no valid");
  await synced(manager);
  // Accepted: nothing waits in Needs attention.
  await expectNoAttentionCards(manager);

  // Tom on a phone: Settings → My certificates, both read-only, the scan there.
  const phone = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "en-US",
    viewport: { width: 390, height: 844 },
  });
  const tech = await phone.newPage();
  await signInWith(tech, tom.code);
  await tech.goto("/settings");
  // Contracts §185: a technician gets their own rows with their values, none of the plant's lists.
  const me = tech.getByRole("navigation", { name: "Me" });
  await expect(me).toBeVisible();
  await expect(tech.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
  await expect(tech.getByTestId("settings-search")).toHaveCount(0);
  await expect(me.getByTestId("settings-language")).toBeVisible();
  await expect(me.getByTestId("settings-about-link")).toContainText(/\d+\.\d+\.\d+/);
  await expect(tech.getByText("Nothing to configure yet")).toHaveCount(0);
  await tech.getByTestId("settings-my-certificates").click();
  await expect(tech).toHaveURL(new RegExp(`/certificates/${tom.person_id}$`));
  await expect(tech.getByRole("heading", { name: "My certificates" })).toBeVisible();
  const mine = tech.getByTestId("cert");
  await expect(mine).toHaveCount(2, { timeout: 20_000 });
  await expect(mine.filter({ hasText: forklift }).getByTestId("cert-state")).toHaveText(
    "Expires soon",
  );
  await expect(mine.filter({ hasText: forklift }).getByTestId("cert-scan")).toHaveCount(1);
  await expect(mine.filter({ hasText: welding }).getByTestId("cert-state")).toHaveText("Expired");
  await expect(tech.getByTestId("cert-new")).toHaveCount(0);
  await expect(tech.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await phone.close();
  await context.close();
});
