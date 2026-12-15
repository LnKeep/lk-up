// The procedure library (contracts §53) against the real server, in the smoke project with people of
// its own: a manager builds a procedure in the browser — a section, the pass/fail "Guard intact?",
// a required photo shown only on Fail, a required signature — and attaches it to a new manual work
// order; the technician answers Pass (the photo stays hidden; Done still waits for the signature),
// signs with the mouse, finishes; Attach is gone; a PM schedule on the procedure generates a work
// order that carries its copy; the procedure in use keeps its site (Site locked, Make a copy —
// contracts §59.2). The phone check of 0.13.0: the editor's condition reads in a wide select and
// the fail switch's label stays on one line; the work order numbers only what it shows.

import { expect, test } from "@playwright/test";
import { browserFor, createPerson, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("PR", SMOKE_URL, SMOKE_ADMIN_FILE);

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the smoke server's site timezone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

test("a manager builds a procedure and attaches it; the technician passes, signs with the mouse and finishes; a PM schedule copies it", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const desk = await browserFor(browser, p, managerId);
  const tech = await browserFor(browser, p, techId, PHONE);
  const title = `Guard check ${p.tag}`;
  try {
    // The manager builds the procedure.
    await desk.page.goto("/procedures/new");
    const form = desk.page.getByRole("form", { name: "Procedure" });
    await form.getByLabel("Title").fill(title);
    const editor = form.getByTestId("pm-checklist-editor");
    await editor.getByRole("button", { name: "Add section" }).click();
    await editor.getByLabel("Item 1", { exact: true }).fill("Before you start");
    await editor.getByRole("button", { name: "Add pass/fail item" }).click();
    await editor.getByLabel("Item 2", { exact: true }).fill("Guard intact?");
    await editor.getByRole("button", { name: "Add photo item" }).click();
    await editor.getByLabel("Item 3", { exact: true }).fill("Photo of the damage");
    await expect(editor.getByLabel("Item 3 is required")).toBeChecked();
    const when = editor.getByLabel("When item 3 shows");
    await when.selectOption({ label: "Show only when 2 is Fail · Guard intact?" });
    // The phone check of 0.13.0: the condition reads in a wide select, the fail switch's label
    // stays whole on one line (it used to fall into the number column, one word per line).
    await expect(when.locator("option:checked")).toHaveText(
      "Show only when 2 is Fail · Guard intact?",
    );
    expect((await when.boundingBox())?.width ?? 0).toBeGreaterThan(320);
    expect((await editor.getByTestId("pm-item-fail-wo").boundingBox())?.height ?? 99).toBeLessThan(
      32,
    );
    await editor.getByRole("button", { name: "Add signature" }).click();
    await editor.getByLabel("Item 4", { exact: true }).fill("Technician");
    await expect(editor.getByLabel("Item 4 is required")).toBeChecked();
    await form.getByRole("button", { name: "Create procedure" }).click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(desk.page).toHaveURL(/\/procedures\/[0-9A-Z]{26}$/);
    const procedureId = desk.page.url().split("/").pop() ?? "";
    await expect(desk.page.getByTestId("procedure-version")).toHaveText("v1");
    await waitForConfirmed(desk.page);

    // … and a new manual work order with it, for the technician.
    await desk.page.goto("/work-orders/new");
    const woForm = desk.page.getByRole("form", { name: "Work order" });
    await woForm.getByLabel("Title").fill(`Guard damaged ${p.tag}`);
    await woForm.getByLabel(/^Assignee/).selectOption(techId);
    await woForm.getByLabel(/^Procedure/).selectOption(procedureId);
    await woForm.getByRole("button", { name: "Create work order" }).click();
    await expect(desk.page).toHaveURL(/\/work-orders\/[0-9A-Z]{26}$/);
    const woId = desk.page.url().split("/").pop() ?? "";
    await expect(desk.page.getByTestId("wo-checklist-procedure")).toHaveText(
      `Procedure: ${title} v1`,
    );
    await waitForConfirmed(desk.page);

    // The technician: the section, the verdict and the signature; the photo hidden.
    await waitForRecord(tech.page, "work_order", woId);
    await tech.page.goto(`/work-orders/${woId}`);
    const checklist = tech.page.getByTestId("wo-checklist");
    await expect(checklist.getByTestId("wo-checklist-section")).toHaveText("Before you start");
    const items = checklist.getByTestId("wo-checklist-item");
    await expect(items).toHaveCount(2);
    // the hidden photo takes no number: 1, 2 (the phone check of 0.13.0 saw 1, 3)
    await expect(checklist.getByTestId("wo-checklist-n")).toHaveText(["1", "2"]);
    const guard = items.nth(0);
    await guard.getByRole("button", { name: "Pass" }).click();
    await expect(guard).toHaveAttribute("data-answer", "pass");
    await expect(items).toHaveCount(2); // Pass: the photo stays hidden

    // Done still waits for the signature.
    const bar = tech.page.getByRole("group", { name: "Status actions" });
    // The first answer has started it (contracts §60.1): no Start to press.
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");
    await bar.getByRole("button", { name: "Done" }).click();
    await expect(bar.getByTestId("wo-done-required")).toHaveText(
      "Answer the required checklist items first: 2. Technician",
    );
    await bar.getByRole("button", { name: "Cancel" }).click();

    // Sign with the mouse.
    const signature = items.nth(1);
    await signature.getByTestId("wo-checklist-sign").click();
    const pad = signature.getByTestId("signature-pad");
    const canvas = pad.locator("canvas");
    const box = await canvas.boundingBox();
    if (!box) throw new Error("the signature pad has no box");
    await tech.page.mouse.move(box.x + 20, box.y + 40);
    await tech.page.mouse.down();
    await tech.page.mouse.move(box.x + 90, box.y + 100, { steps: 8 });
    await tech.page.mouse.move(box.x + 160, box.y + 50, { steps: 8 });
    await tech.page.mouse.up();
    await expect(canvas).toHaveAttribute("data-inked", "true");
    await expect(pad.getByLabel("Name of the signer")).toHaveValue(`Tech ${p.tag}`);
    await pad.getByRole("button", { name: "Sign" }).click();
    await expect(signature).toHaveAttribute("data-answer", "signature");
    await expect(signature.getByTestId("wo-checklist-signer")).toHaveText(`Tech ${p.tag}`);
    await expect(signature).toContainText(`Signed by Tech ${p.tag}`);
    await expect(signature.getByTestId("wo-checklist-signature")).toBeVisible();

    // Done goes through.
    await bar.getByRole("button", { name: "Done" }).click();
    await expect(bar.getByTestId("wo-done-required")).toHaveCount(0);
    await bar.getByRole("button", { name: "Confirm done" }).click();
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
    await waitForConfirmed(tech.page);

    // On the desk: the signature synced, Attach is gone for good.
    await desk.page.goto(`/work-orders/${woId}`);
    await expect(desk.page.getByTestId("wo-status")).toHaveText("Done", { timeout: 20_000 });
    await expect(desk.page.getByTestId("wo-checklist-signer")).toHaveText(`Tech ${p.tag}`);
    await expect(desk.page.getByTestId("wo-checklist-signature")).toBeVisible();
    await expect(desk.page.getByTestId("procedure-attach")).toHaveCount(0);

    // A PM schedule on the procedure: the generator's work order carries its copy.
    await desk.page.goto("/pm/new");
    const pm = desk.page.getByRole("form", { name: "PM schedule" });
    await pm.getByLabel("Title").fill(`Weekly guards ${p.tag}`);
    await pm.getByLabel("Every").fill("1");
    await pm.getByLabel("Unit").selectOption("week");
    await pm.getByLabel("First due date").fill(day(2));
    await pm.getByLabel(/^Procedure/).selectOption(procedureId);
    await expect(pm.getByTestId("procedure-preview")).toContainText(title);
    await expect(pm.getByTestId("pm-checklist-editor")).toHaveCount(0);
    await pm.getByRole("button", { name: "Create schedule" }).click();
    await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(`Weekly guards ${p.tag}`);
    const history = desk.page.getByTestId("pm-history");
    await expect(history.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
    await history.getByRole("link").click();
    await expect(desk.page.getByTestId("wo-checklist-procedure")).toHaveText(
      `Procedure: ${title} v1`,
      { timeout: 15_000 },
    );
    await expect(desk.page.getByTestId("wo-checklist-section")).toHaveText("Before you start");

    // Contracts §59.2: the schedule (and its open work order) keep the procedure on its site —
    // Site is locked with the hint and Make a copy.
    await desk.page.goto(`/procedures/${procedureId}`);
    const edit = desk.page.getByRole("form", { name: "Procedure" });
    await expect(edit.getByTestId("procedure-site-locked")).toContainText(
      "Make a copy to use it on another site.",
    );
    await expect(edit.getByLabel("Site")).toBeDisabled();
    await expect(edit.getByTestId("procedure-copy")).toHaveAttribute(
      "href",
      `/procedures/new?copy=${procedureId}`,
    );
  } finally {
    await tech.context.close();
    await desk.context.close();
  }
});
