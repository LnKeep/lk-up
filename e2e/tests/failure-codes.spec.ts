// Failure codes and reliability (contracts §55) against the real server: the smoke admin loads
// the starter set and makes Problem code required; a technician marks a machine stopped and
// finishes its work order with BRD / WEA / REP (Done waits for the problem code); the asset card's
// Reliability shows one failure, an MTTR and "Checked with the server"; a stop recorded an hour
// back shows in Time differences, Use server time moves its start to what the server saw and the
// figures agree; /reports shows the Reliability block and its CSV downloads. The spec runs in its
// own project after the smoke tests: while the code is required, every Done on this server would
// wait for it (the requirement is lifted at the end).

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

/** `YYYY-MM-DDTHH:mm` in the browser's zone, what a `datetime-local` input takes. */
function localInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
}

async function setProblemCodeRequired(page: Page, on: boolean): Promise<void> {
  await page.goto("/settings/organization");
  const box = page.getByTestId("close-fields").getByLabel("Problem code", { exact: true });
  // A controlled box: it turns once the org's settings are written (the write is async).
  if ((await box.isChecked()) !== on) await box.click();
  if (on) await expect(box).toBeChecked();
  else await expect(box).not.toBeChecked();
  await synced(page);
}

test.beforeEach(() => {
  serverOnly();
});

test("starter set, a required problem code, codes at Done, the asset's reliability checked with the server, time differences, the report", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);

  // The admin (a manager and up): the starter set, then Problem code required to finish.
  await signIn(page);
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^Failure codes/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Failure codes");
  // The server may already hold codes of its own (repeat.spec.ts and case-pdf.spec.ts seed a problem
  // and a cause): then the button reads «Add the N missing starter codes» (§144) instead.
  const starter = page.getByRole("button", {
    name: /^(Load the starter set|Add the .*missing starter codes?)$/,
  });
  await starter.click();
  const problems = page.getByTestId("failure-codes-problem");
  // the header and the eleven starter problem codes (NFF since §144), and any the plant had before
  await expect
    .poll(() => problems.getByRole("row").count(), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(12);
  await expect(problems).toContainText("Abnormal noise");
  await expect(problems).toContainText("No fault found");
  await expect(starter).toHaveCount(0);
  await synced(page);
  await setProblemCodeRequired(page, true);

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    // An asset (managers add assets).
    const name = `E2E ${RUN} Capper`;
    await page.goto("/assets/new");
    const assetForm = page.getByTestId("asset-form");
    await assetForm.getByLabel(/^Name/).fill(name);
    await assetForm.getByRole("button", { name: "Add asset" }).click();
    await page.waitForURL(/\/assets\/[0-9A-HJKMNP-TV-Z]{26}$/);
    const assetId = ULID.exec(new URL(page.url()).pathname)?.[1] ?? "";
    await synced(page);

    // The technician: a work order on the machine, the stop, then Done with the codes.
    const techPage = await context.newPage();
    await signInWith(techPage, await personWithInvite(page, `Tess ${RUN}`, "technician"));
    await techPage.goto(`/work-orders/new?asset=${assetId}`);
    const form = techPage.getByRole("form", { name: "Work order" });
    const title = `E2E ${RUN} capper jammed`;
    await form.getByLabel("Title").fill(title);
    await form.getByRole("button", { name: "Create work order" }).click();
    await expect(techPage.getByRole("heading", { level: 1 })).toHaveText(title);
    const woId = ULID.exec(new URL(techPage.url()).pathname)?.[1] ?? "";

    await techPage.goto(`/assets/${assetId}`);
    const downtime = techPage.getByTestId("downtime");
    await downtime.getByRole("button", { name: "Machine stopped" }).click();
    const stopSheet = techPage.getByTestId("downtime-sheet");
    // «Not specified» is preselected and counts nowhere in the figures (§144): a failure is a breakdown.
    await stopSheet.getByTestId("downtime-reason-select").selectOption({ label: "Breakdown" });
    await stopSheet.getByRole("button", { name: "Record the stop" }).click();
    await expect(downtime).toHaveAttribute("data-down", "true");
    await synced(techPage);

    await techPage.goto(`/work-orders/${woId}`);
    const bar = techPage.getByTestId("wo-actions");
    await bar.getByRole("button", { name: "Start", exact: true }).click();
    await expect(techPage.getByTestId("wo-status")).toHaveText("In progress");
    await bar.getByRole("button", { name: "Done" }).click();
    const sheet = bar.getByTestId("wo-done");
    await expect(sheet.getByTestId("wo-done-missing")).toHaveText(
      "Required to finish: Problem code",
    );
    await expect(sheet.getByRole("button", { name: "Confirm done" })).toBeDisabled();
    await sheet.getByLabel("Problem code").selectOption({ label: "BRD · Breakdown" });
    await sheet.getByLabel(/^Cause code/).selectOption({ label: "WEA · Wear" });
    await sheet.getByLabel(/^Action code/).selectOption({ label: "REP · Replace" });
    await expect(sheet.getByTestId("wo-done-missing")).toHaveCount(0);
    await expect(sheet.getByLabel("Machine is running again")).toBeChecked();
    await sheet.getByRole("button", { name: "Confirm done" }).click();
    await expect(techPage.getByTestId("wo-status")).toHaveText("Done");
    await synced(techPage);
    await expect(techPage.getByTestId("wo-problem_code_id")).toHaveText("BRD · Breakdown");

    // The asset card: one failure, an MTTR, and the server agrees.
    await techPage.goto(`/assets/${assetId}`);
    const reliability = techPage.getByTestId("asset-reliability");
    await expect(reliability.getByTestId("reliability-failures")).toHaveText("1");
    await expect(reliability.getByTestId("reliability-mttr")).toHaveText(/h$/);
    await expect(reliability.getByTestId("reliability-check")).toHaveAttribute(
      "data-state",
      "equal",
      { timeout: 20_000 },
    );
    await expect(reliability.getByTestId("reliability-check")).toContainText(
      "Checked with the server",
    );

    // The admin records a stop an hour back and ends it: the server saw it start now.
    await page.goto(`/assets/${assetId}`);
    const adminDowntime = page.getByTestId("downtime");
    await adminDowntime.getByRole("button", { name: "Machine stopped" }).click();
    const back = page.getByTestId("downtime-sheet");
    await back.getByLabel("Stopped at").fill(localInput(Date.now() - 60 * 60_000));
    await back.getByTestId("downtime-reason-select").selectOption({ label: "Breakdown" });
    await back.getByRole("button", { name: "Record the stop" }).click();
    await expect(adminDowntime).toHaveAttribute("data-down", "true");
    await adminDowntime.getByRole("button", { name: "Machine running again" }).click();
    await expect(adminDowntime).toHaveAttribute("data-down", "false");
    await synced(page);
    await page.reload();
    const adminBlock = page.getByTestId("asset-reliability");
    await expect(adminBlock.getByTestId("reliability-failures")).toHaveText("2", {
      timeout: 20_000,
    });
    const differences = adminBlock.getByTestId("time-difference");
    await expect(differences).toHaveCount(1, { timeout: 20_000 });
    await expect(differences).toHaveAttribute("data-field", "started_at");
    await expect(differences).toContainText("Stopped at");
    await differences.getByRole("button", { name: "Use server time" }).click();
    await expect(adminBlock.getByTestId("time-differences")).toHaveCount(0, { timeout: 20_000 });
    await expect(adminBlock.getByTestId("reliability-check")).toHaveAttribute(
      "data-state",
      "equal",
      { timeout: 20_000 },
    );
    await expect(adminBlock.getByTestId("reliability-failures")).toHaveText("2");

    // /reports: the Reliability block and its CSV.
    await page.goto("/reports");
    const report = page.getByTestId("report-reliability");
    await expect(report.getByTestId("reliability-codes")).toContainText("BRD · Breakdown", {
      timeout: 15_000,
    });
    const download = page.waitForEvent("download");
    await report.getByRole("button", { name: "Export as CSV" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^lkup-report-reliability-/);
    const csv = readFileSync((await file.path()) ?? "", "utf8");
    expect(csv).toContain("Asset,Failures,Downtime (h),MTBF (h),MTTR (h),Availability (%)");
    expect(csv).toMatch(/\r\nTotal,\d+,/);
  } finally {
    await context.close();
    await setProblemCodeRequired(page, false);
  }
});
