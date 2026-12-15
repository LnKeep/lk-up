// Electronic records mode, 21 CFR Part 11 ready (contracts §108), against a real server of its own
// (port 9330, `electronic-records-env.ts`): the first admin sets a password, reads the «ready»
// words and switches the mode on; builds a procedure with a «Reviewed by» signature and a work order
// on it; signing asks the password — a wrong one is refused in the dialog, the right one signs and
// the item reads «Reviewed by: …»; Done; Reopen asks a reason — Cancel writes nothing, a reason
// goes through and the timeline shows it; the work order's audit trail CSV holds the reopen with
// its reason, the server's password confirmation and the signature; the period export downloads as
// CSV and PDF.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { ER_INVITE } from "./electronic-records-env.ts";
import { serverOnly, signInWith } from "./helpers.ts";
import { waitForConfirmed } from "./sync/browser.ts";

const PASSWORD = "records password 108";

test.beforeEach(() => {
  serverOnly();
});

async function download(page: Page, click: () => Promise<void>): Promise<string> {
  const pending = page.waitForEvent("download");
  await click();
  const file = await pending;
  return readFileSync((await file.path()) ?? "", "utf8");
}

test("electronic records: the switch, a password signature with its meaning, a reopen with its reason, the audit trail", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // The app's test hooks (`waitForConfirmed` reads the outbox through them).
  await page.addInitScript(() => {
    localStorage.setItem("lkup.test_hooks", "1");
  });
  await signInWith(page, ER_INVITE);

  // The admin's own password (signing re-asks it).
  const token = await page.evaluate(() => localStorage.getItem("lkup.session_token"));
  const set = await page.request.post("/api/session/password", {
    headers: { Authorization: `Bearer ${token}` },
    data: { new_password: PASSWORD },
  });
  expect(set.status(), "POST /api/session/password").toBe(204);

  // Settings → Electronic records: «ready», never «compliant»; switch it on.
  await page.goto("/settings/electronic-records");
  await expect(page.getByTestId("er-state")).toHaveText("Electronic records mode is off.", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("er-ready")).toContainText("21 CFR Part 11 ready");
  await expect(page.getByTestId("er-ready")).not.toContainText("compliant");
  await page.getByTestId("er-switch").check();
  await page.getByTestId("er-save").click();
  await expect(page.getByTestId("er-state")).toHaveText("Electronic records mode is on.");
  await waitForConfirmed(page);

  // A procedure with a «Reviewed by» signature, and a work order on it.
  await page.goto("/procedures/new");
  const form = page.getByRole("form", { name: "Procedure" });
  await form.getByLabel("Title").fill("Batch release check");
  const editor = form.getByTestId("pm-checklist-editor");
  await editor.getByRole("button", { name: "Add signature" }).click();
  await editor.getByLabel("Item 1", { exact: true }).fill("Supervisor");
  await editor.getByLabel("Meaning of item 1").selectOption("reviewed");
  await form.getByRole("button", { name: "Create procedure" }).click();
  await expect(page).toHaveURL(/\/procedures\/[0-9A-Z]{26}$/);
  const procedureId = page.url().split("/").pop() ?? "";
  await waitForConfirmed(page);
  await page.goto("/work-orders/new");
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill("Release line 2");
  await woForm.getByLabel(/^Procedure/).selectOption(procedureId);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-Z]{26}$/);
  const woId = page.url().split("/").pop() ?? "";
  await waitForConfirmed(page);

  // Sign: the drawing, then the password; a wrong one stays in the dialog.
  const item = page.getByTestId("wo-checklist-item").first();
  await item.getByTestId("wo-checklist-sign").click();
  const pad = item.getByTestId("signature-pad");
  const canvas = pad.locator("canvas");
  const box = await canvas.boundingBox();
  if (!box) throw new Error("the signature pad has no box");
  await page.mouse.move(box.x + 20, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 100, { steps: 8 });
  await page.mouse.move(box.x + 160, box.y + 50, { steps: 8 });
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-inked", "true");
  await pad.getByRole("button", { name: "Sign" }).click();
  const dialog = page.getByTestId("sign-password-dialog");
  await expect(dialog.getByTestId("sign-password-who")).toContainText(": Reviewed by");
  await dialog.getByTestId("sign-password-input").fill("not my password");
  await dialog.getByTestId("sign-password-confirm").click();
  await expect(dialog).toContainText("That password is not right. Try again.");
  await dialog.getByTestId("sign-password-input").fill(PASSWORD);
  await dialog.getByTestId("sign-password-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(item).toHaveAttribute("data-answer", "signature");
  await expect(item.getByTestId("wo-checklist-signed-by")).toHaveText(/^Reviewed by: .+ · /);
  await waitForConfirmed(page);

  // Done, then Reopen: the reason dialog; Cancel writes nothing.
  const bar = page.getByRole("group", { name: "Status actions" });
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await bar.getByRole("button", { name: "Done" }).click();
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await waitForConfirmed(page);
  await bar.getByRole("button", { name: "Reopen" }).click();
  const reason = page.getByTestId("change-reason-dialog");
  await expect(reason).toContainText("Reason for change");
  await reason.getByTestId("change-reason-cancel").click();
  await expect(reason).toHaveCount(0);
  await expect(page.getByText(/A reason for the change is needed\./)).toBeVisible();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await bar.getByRole("button", { name: "Reopen" }).click();
  await reason.getByTestId("change-reason-input").fill("Wrong batch number on the label");
  await reason.getByTestId("change-reason-save").click();
  await expect(page.getByTestId("wo-status")).toHaveText("Open");
  await expect(page.getByTestId("wo-reopen-reason")).toContainText(
    "Wrong batch number on the label",
  );
  await waitForConfirmed(page);

  // The work order's audit trail (admins): the reopen with its reason, the proof, the signature.
  await page.getByTestId("page-menu").click();
  const csv = await download(page, () => page.getByTestId("wo-audit-csv").click());
  const lines = csv.split(/\r\n/);
  expect(lines[0]?.replace(/^﻿/, "")).toBe(
    "time,seq,source,who,who_id,node,action,entity,record_id,work_order,changes,reason,result",
  );
  const reopen = lines.filter((l) => l.includes("Wrong batch number on the label"));
  expect(reopen.some((l) => l.includes("work_order update"))).toBe(true);
  expect(reopen.some((l) => l.includes("wo_status_transition append"))).toBe(true);
  expect(lines.some((l) => l.includes("signature_proof append"))).toBe(true);
  expect(lines.some((l) => l.includes("esign_failed"))).toBe(true);
  expect(lines.some((l) => l.includes("esign_confirmed"))).toBe(true);
  expect(lines.some((l) => l.includes("checklist_result append"))).toBe(true);
  expect(csv).not.toContain(PASSWORD);
  expect(woId.length).toBe(26);

  // The period: CSV and PDF.
  await page.goto("/settings/electronic-records");
  const period = await download(page, () => page.getByTestId("er-export-csv").click());
  expect(period).toContain("org update");
  expect(period).toContain("Wrong batch number on the label");
  const pdf = await download(page, () => page.getByTestId("er-export-pdf").click());
  expect(pdf.startsWith("%PDF-")).toBe(true);
});
