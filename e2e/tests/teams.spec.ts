// Teams (contracts §69) against the real server: the smoke admin (a manager and up) makes a team
// in Settings → Teams with a new technician in it, creates a work order for the team with nobody
// assigned; the technician signs in on their own browser and finds the work order under Home →
// My teams and the wo_team_assigned notification in the bell, which opens it; the work order's
// card names the team and the list's Team filter finds it.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID = /\/([0-9A-HJKMNP-TV-Z]{26})$/;

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/** A person of the main site with a role, and an invite code for their browser. */
async function personWithInvite(page: Page, name: string, role: string): Promise<string> {
  const headers = { Authorization: `Bearer ${smokeAdmin().token}` };
  const created = await page.request.post("/api/admin/people", { headers, data: { name, role } });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const invite = await page.request.post("/api/admin/invites", { headers, data: { person_id } });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  return ((await invite.json()) as { code: string }).code;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

test.beforeEach(() => {
  serverOnly();
});

test("a manager makes a team and gives it a work order; a member finds it under My teams and in the bell", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const techName = `Tess ${RUN}`;
  const teamName = `E2E ${RUN} Mechanics`;
  const title = `E2E ${RUN} gearbox noise`;

  await signIn(page);
  const code = await personWithInvite(page, techName, "technician");

  // Settings → Teams: a new team of the whole organization with the technician in it.
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^Teams/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Teams");
  await page.getByTestId("team-new").click();
  const form = page.getByTestId("team-form");
  await form.getByTestId("team-name").fill(teamName);
  await expect(form.getByTestId("team-scope")).toHaveValue("org");
  const member = form.getByTestId("team-members").getByLabel(techName);
  await expect(member).toBeVisible({ timeout: 20_000 });
  await member.check();
  await form.getByTestId("team-lead").selectOption({ label: techName });
  await form.getByTestId("team-save").click();
  const table = page.getByTestId("teams");
  await expect(table.getByRole("row").filter({ hasText: teamName })).toContainText(techName);
  await synced(page);

  // A work order for the team, nobody assigned.
  await page.goto("/work-orders/new");
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(title);
  await woForm.getByTestId("wo-form-team").selectOption({ label: teamName });
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const woId = ULID.exec(new URL(page.url()).pathname)?.[1] ?? "";
  const teamId = await page.getByTestId("wo-team-select").inputValue();
  expect(teamId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  await synced(page);

  // The list's Team filter finds it, with the team in its column.
  // (`assignee=unassigned`: with no assignee filter the list opens on Mine for someone assigned)
  await page.goto(`/work-orders?team=${teamId}&assignee=unassigned`);
  await expect(page.getByTestId("wo-count")).toHaveText("1 work order", { timeout: 20_000 });
  await expect(page.getByTestId("wo-list-team")).toHaveText([teamName]);

  // The member: Home → My teams, and the notification that opens the work order.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const tech = await context.newPage();
    await signInWith(tech, code);
    const mine = tech.getByTestId("my-teams");
    await expect(mine).toContainText(title, { timeout: 30_000 });
    await expect(mine).toContainText(teamName);
    await tech.goto("/notifications");
    const note = tech
      .getByTestId("notification-list")
      .getByRole("link")
      .filter({ hasText: `to your team ${teamName}: ${title}` });
    await expect(note).toHaveCount(1, { timeout: 30_000 });
    await expect(note).toHaveAttribute("href", `/work-orders/${woId}`);
    await note.click();
    await expect(tech.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(tech.getByTestId("wo-team-select")).toHaveValue(/[0-9A-HJKMNP-TV-Z]{26}/);
  } finally {
    await context.close();
  }
});
