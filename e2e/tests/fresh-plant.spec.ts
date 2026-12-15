// Contracts §95.1 against a real server whose first run made a new organization as an
// installation does: the plant starts simple. The first admin (the fixed first invite) sees the
// core only in the menu; a page of a module that is off says so with the way to Settings →
// Modules; Settings lists the core and every switch with its line and none of the cards of the
// modules that are off; the admin turns Preventive maintenance on and PM is in the menu and opens.
// Contracts §156: Reports of the new plant has no per-person block (Technician load, Labour by
// person and day) until the admin turns People reports on under Settings → Modules.
// Runs in its own project on its own server (`fresh-env.ts`): every other server starts with every
// module on.

import { expect, test } from "@playwright/test";
import { FRESH_INVITE } from "./fresh-env.ts";
import { serverOnly, signInWith } from "./helpers.ts";

test.beforeEach(() => {
  serverOnly();
});

test("a new plant starts with the core only; turning PM on brings it into the menu", async ({
  page,
}) => {
  test.slow(); // a settings write and its sync round
  await signInWith(page, FRESH_INVITE);
  const sidebar = page.getByRole("navigation", { name: "Main navigation" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dashboard");
  // the administrator's menu without Documents, Parts, Procedures and PM
  await expect(sidebar.getByRole("link")).toHaveText([
    "Home",
    "Work orders",
    "Calendar",
    "Scan",
    "Requests",
    "Assets",
    "Reports",
    "People",
    "Report a problem",
  ]);

  // a page of a module that is off says so
  await page.goto("/pm");
  const off = page.getByTestId("module-off");
  await expect(off).toContainText("Preventive maintenance is turned off for this organization");
  await off.getByRole("link", { name: "Turn it on in Settings" }).click();
  await expect(page).toHaveURL(/\/settings\/modules$/);

  // Settings → Modules: the core, then every switch with its line; all off on a new plant
  const group = page.getByTestId("modules-setting");
  await expect(group.getByTestId("module-core")).toContainText("Always on");
  for (const key of [
    "pm",
    "procedures",
    "meters",
    "documents",
    "parts",
    "teams",
    "approvals",
    "vendors",
    "certifications",
    "shifts",
    "stations",
    "asset_templates",
    "tools",
    "people_reports",
  ]) {
    await expect(group.getByTestId(`module-${key}`), key).not.toBeChecked();
  }

  // the Settings hub has Modules and none of the cards of the modules that are off
  await page.goto("/settings");
  const hub = page.getByRole("navigation", { name: "Administration" });
  await expect(hub.getByRole("link", { name: /^Modules/ })).toBeVisible();
  await expect(hub.getByRole("link", { name: /^Organization/ })).toBeVisible();
  for (const name of ["Teams", "Skills", "Shifts", "Vendors", "Asset templates"]) {
    await expect(hub.getByRole("link", { name: new RegExp(`^${name}`) }), name).toHaveCount(0);
  }

  // turn PM on: a click (the box follows the replica a moment after the write lands)
  await page.goto("/settings/modules");
  const pm = page.getByTestId("module-pm");
  await pm.click();
  await expect(pm).toBeChecked();
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  await page.goto("/");
  await expect(sidebar.getByRole("link", { name: "PM", exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(sidebar.getByRole("link", { name: "Parts" })).toHaveCount(0);
  await sidebar.getByRole("link", { name: "PM", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Preventive maintenance");
  await expect(page.getByTestId("module-off")).toHaveCount(0);

  // contracts §156: Reports of a new plant has no per-person block …
  await page.goto("/reports");
  await expect(page.getByTestId("report-survey")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("report-technician-load")).toHaveCount(0);
  await expect(page.getByTestId("report-labour-by-person")).toHaveCount(0);

  // … until the admin turns People reports on
  await page.goto("/settings/modules");
  const people = page.getByTestId("module-people_reports");
  await expect(people).not.toBeChecked();
  await people.click();
  await expect(people).toBeChecked();
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await page.goto("/reports");
  await expect(page.getByTestId("report-technician-load")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("report-labour-by-person")).toBeVisible();
});
