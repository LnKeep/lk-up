// Pilot scenario 11 (plan 4.3 item 4; contracts §24, §38, §41, §43): a weekly floating PM with
// typed items. The manager creates the schedule on a machine of the run — two numbers with
// limits, one photo required, five pass/fail — with the first due date inside the lead window, so
// the server's generator commits the work order with the checklist snapshot at once. The
// technician's phone answers: one reading out of limits makes the server write a corrective work
// order (unassigned, high, linked by `source_work_order_id`, titled with the limits) and a comment
// on the PM work order. Done is refused in the sheet until the required photo is taken and the
// plant's required close field is filled (the demo org asks for its safety permit, §41); then Done,
// and the schedule's next due date moves to the done day plus a week (floating).

import { expect, test } from "@playwright/test";
import { waitForConfirmed, waitForRecord } from "../sync/browser.ts";
import {
  asset,
  browserFor,
  createPerson,
  idFromUrl,
  nodeFor,
  PHONE,
  pngBytes,
  statesOf,
  usePilot,
} from "./pilot.ts";

const pilot = usePilot("P11");

/** `YYYY-MM-DD` of today + `days` on this machine's calendar (the form reads it in the site's zone). */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

/** `YYYY-MM-DD` of the instant in the zone, plus `days` (calendar arithmetic). */
function dayInZone(ms: number, zone: string, days: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(ms);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day") + days))
    .toISOString()
    .slice(0, 10);
}

const PASS_FAIL = [
  "Sealing faces clean",
  "Cables undamaged",
  "Guard in place",
  "Peel test passed",
  "No heater alarm",
];

/** Marks the end of a phase: an annotation on the test and one line on stdout. */
function phaseTimer(): (name: string) => void {
  let last = Date.now();
  return (name) => {
    const ms = Date.now() - last;
    last = Date.now();
    test.info().annotations.push({ type: "phase", description: `${name}: ${ms} ms` });
    console.log(`[p11] ${name}: ${ms} ms`);
  };
}

test.describe("4.3 item 4 — a weekly floating PM with typed items: out of limits → corrective, the required photo, the next due", () => {
  test("the generator's work order; a reading out of limits → the corrective and the comment; Done waits for the photo and the close field; the next due moves", async ({
    browser,
  }) => {
    // The answers on the phone used to cost seconds each on the demo plant's replica (29.09: 74–91
    // s in all); since LW (contracts §57) the test runs in ≈ 5 s alone — the limit (§59.4) leaves
    // room for a loaded Mac and still catches a return of the slow writes.
    test.setTimeout(120_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const machineName = `Sealer ${p.tag}`;
    const machine = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, machineName, `${p.tag}-SEAL`, { kind: "machine" }),
    });
    const out = await manager.syncOnce();
    expect(out.push?.rejected ?? []).toEqual([]);
    const zone = String(
      (await statesOf(manager)).find((s) => s.entity === "site" && s.entity_id === p.site_id)
        ?.fields.timezone ?? "UTC",
    );
    const techId = await createPerson(p, `Mechanic ${p.tag}`, "technician");
    const title = `Sealer heaters check ${p.tag}`;

    const desk = await browserFor(browser, p, managerId);
    const tech = await browserFor(browser, p, techId, PHONE);
    const phase = phaseTimer();
    try {
      // 1. The schedule: weekly, floating, the eight typed items, due inside the lead window.
      await waitForRecord(desk.page, "asset", machine.entity_id);
      await desk.page.goto("/pm/new");
      const form = desk.page.getByRole("form", { name: "PM schedule" });
      await form.getByLabel("Title").fill(title);
      await form.getByLabel(/^Asset/).selectOption(machine.entity_id);
      await form.getByLabel(/^Assignee/).selectOption(techId);
      await form.getByLabel("Every").fill("1");
      await form.getByLabel("Unit").selectOption("week");
      await form.getByLabel("Schedule type").selectOption("floating");
      await form.getByLabel("First due date").fill(day(2));
      await expect(form.getByLabel("Lead time, days")).toHaveValue("3");
      const editor = form.getByTestId("pm-checklist-editor");
      await editor.getByRole("button", { name: "Add number item" }).click();
      await editor.getByLabel("Item 1", { exact: true }).fill("Heater temperature");
      await editor.getByLabel("Unit for item 1").fill("°C");
      await editor.getByLabel("Minimum for item 1").fill("150");
      await editor.getByLabel("Maximum for item 1").fill("180");
      await expect(editor.getByTestId("pm-item-preview")).toHaveText("150–180 °C");
      await editor.getByRole("button", { name: "Add number item" }).click();
      await editor.getByLabel("Item 2", { exact: true }).fill("Air pressure");
      await editor.getByLabel("Unit for item 2").fill("bar");
      await editor.getByLabel("Minimum for item 2").fill("5.5");
      await editor.getByLabel("Maximum for item 2").fill("7");
      await editor.getByRole("button", { name: "Add photo item" }).click();
      await editor.getByLabel("Item 3", { exact: true }).fill("Photo of the sealing plate");
      await expect(editor.getByLabel("Item 3 is required")).toBeChecked();
      for (const [i, label] of PASS_FAIL.entries()) {
        await editor.getByRole("button", { name: "Add pass/fail item" }).click();
        await editor.getByLabel(`Item ${i + 4}`, { exact: true }).fill(label);
      }
      await expect(editor.getByText("8 of 50")).toBeVisible();
      await form.getByRole("button", { name: "Create schedule" }).click();
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
      const scheduleId = idFromUrl(desk.page, "pm");
      phase("schedule created");

      // 2. The generator's work order, with the snapshot, assigned to the mechanic.
      const history = desk.page.getByTestId("pm-history");
      await expect(history.getByRole("link")).toHaveCount(1, { timeout: 60_000 });
      await expect(history.getByRole("link")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
      const pmNumber = (await history.getByRole("link").textContent()) ?? "";
      await history.getByRole("link").click();
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title);
      const pmWoId = idFromUrl(desk.page, "work-orders");
      await expect(
        desk.page.getByTestId("wo-checklist").getByTestId("wo-checklist-item"),
      ).toHaveCount(8);
      await expect(desk.page.getByTestId("wo-schedule").getByRole("link")).toHaveText(title);
      phase("generator's work order on the manager's page");

      // 3. The mechanic's phone: the heater reads 190 °C — out of limits, written anyway.
      await waitForRecord(tech.page, "work_order", pmWoId);
      await tech.page.goto(`/work-orders/${pmWoId}`);
      await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(title, {
        timeout: 20_000,
      });
      const items = tech.page.getByTestId("wo-checklist").getByTestId("wo-checklist-item");
      await expect(items).toHaveCount(8);
      const temp = items.nth(0);
      await expect(temp).toContainText("limits 150–180 °C");
      const plate = items.nth(2);
      await expect(plate.getByTestId("wo-checklist-required")).toHaveText("required");
      await temp.getByLabel("Reading for Heater temperature").fill("190");
      await expect(temp.getByTestId("wo-checklist-out")).toHaveText("Out of limits");
      await temp.getByRole("button", { name: "Save" }).click();
      await expect(temp).toHaveAttribute("data-answer", "number");
      await expect(temp).toHaveAttribute("data-out", "true");
      phase("phone opened it and read 190");

      // 4. The server's corrective: on the manager's list, linked, titled with the limits; the
      // comment on the PM work order names it.
      const correctiveTitle = "Heater temperature: 190 °C (limits 150–180 °C)";
      const timeline = tech.page.getByTestId("wo-timeline");
      await expect(timeline.locator("[data-kind=comment]")).toContainText(
        /Out of limits → WO-\d+/,
        { timeout: 60_000 },
      );
      const comment = (await timeline.locator("[data-kind=comment]").first().textContent()) ?? "";
      const correctiveNumber = /Out of limits → (WO-\d+)/.exec(comment)?.[1] ?? "";
      expect(correctiveNumber).not.toBe("");
      phase("comment on the phone");
      await desk.page.goto("/work-orders");
      await desk.page.getByRole("button", { name: "All" }).click();
      const correctiveRow = desk.page
        .getByRole("table", { name: "Work orders" })
        .getByRole("row")
        .filter({ hasText: correctiveTitle });
      await expect(correctiveRow).toHaveCount(1, { timeout: 30_000 });
      await expect(correctiveRow).toContainText(correctiveNumber);
      const states = await statesOf(manager);
      const corrective = states.find(
        (s) => s.entity === "work_order" && s.fields.title === correctiveTitle,
      );
      expect(corrective?.fields).toMatchObject({
        number: correctiveNumber,
        type: "corrective",
        priority: "high",
        status: "open",
        source_work_order_id: pmWoId,
        asset_id: machine.entity_id,
        site_id: p.site_id,
      });
      expect(corrective?.fields.assignee_id ?? null, "the manager triages it").toBeNull();
      // The notice is the server's third push after the corrective and the comment: wait for it.
      await expect
        .poll(
          async () =>
            (await statesOf(manager))
              .filter(
                (s) =>
                  s.entity === "notification" &&
                  s.fields.kind === "checklist_out_of_limits" &&
                  s.fields.entity_id === corrective?.entity_id,
              )
              .map((s) => s.fields.person_id),
          { message: "the manager is told", timeout: 30_000 },
        )
        .toEqual([managerId]);
      phase("corrective on the manager's list and the server");

      // 5. The rest of the checklist: the pressure in limits, the five checks passed.
      const pressure = items.nth(1);
      await pressure.getByLabel("Reading for Air pressure").fill("6.2");
      await pressure.getByRole("button", { name: "Save" }).click();
      await expect(pressure).toHaveAttribute("data-answer", "number");
      await expect(pressure).not.toHaveAttribute("data-out", "true");
      for (let i = 3; i < 8; i++) {
        await items.nth(i).getByRole("button", { name: "Pass" }).click();
        await expect(items.nth(i)).toHaveAttribute("data-answer", "pass");
      }
      await expect(tech.page.getByTestId("wo-checklist-progress")).toHaveText("7 of 8 answered");
      phase("the other answers");

      // 6. Done is refused until the required photo is taken…
      const bar = tech.page.getByTestId("wo-actions");
      // The first answer has started it (contracts §60.1): no Start to press.
      await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");
      await expect(bar.getByRole("button", { name: "Done" })).toBeEnabled();
      await bar.getByRole("button", { name: "Done" }).click();
      const sheet = bar.getByTestId("wo-done");
      await expect(sheet.getByTestId("wo-done-required")).toHaveText(
        "Answer the required checklist items first: 3. Photo of the sealing plate",
      );
      await expect(sheet.getByRole("button", { name: "Confirm done" })).toBeDisabled();
      await sheet.getByRole("button", { name: "Cancel" }).click();
      await plate
        .getByTestId("wo-checklist-photo-input")
        .setInputFiles({ name: "plate.png", mimeType: "image/png", buffer: pngBytes(0x3c3c3c) });
      await expect(plate).toHaveAttribute("data-answer", "photo", { timeout: 15_000 });
      await expect(plate.getByTestId("wo-checklist-thumb")).toBeVisible({ timeout: 15_000 });
      await expect(tech.page.getByTestId("wo-checklist-progress")).toHaveText("8 of 8 answered");
      await expect(timeline.locator("[data-kind=attachment]")).toHaveCount(1);
      // …and until the plant's required close fields have a value (contracts §41: the demo org
      // requires its safety permit, a checkbox; the sheet names what is missing).
      await bar.getByRole("button", { name: "Done" }).click();
      await expect(sheet.getByTestId("wo-done-required")).toHaveCount(0);
      const permits = sheet.locator('input[type="checkbox"][data-kind="boolean"]');
      const permitCount = await permits.count();
      if (permitCount > 0) {
        await expect(sheet.getByTestId("wo-done-missing")).toContainText("Required to finish:");
        await expect(sheet.getByRole("button", { name: "Confirm done" })).toBeDisabled();
        for (let i = 0; i < permitCount; i += 1) await permits.nth(i).check();
      }
      await expect(sheet.getByTestId("wo-done-missing")).toHaveCount(0);
      await sheet.getByLabel(/^Cause\s*(optional)?$/).fill("Heater 1 thermocouple drifting");
      await sheet.getByLabel("Action taken").fill("Logged; corrective raised by the system");
      await expect(sheet.getByRole("button", { name: "Confirm done" })).toBeEnabled();
      const doneAt = Date.now();
      await sheet.getByRole("button", { name: "Confirm done" }).click();
      await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
      await waitForConfirmed(tech.page);
      phase("photo, permit, Done confirmed");

      // 7. On the server: done with its answers; the schedule's next due moves from the done day.
      const after = await statesOf(manager);
      expect(
        after.find((s) => s.entity === "work_order" && s.entity_id === pmWoId)?.fields,
      ).toMatchObject({ status: "done", assignee_id: techId });
      const answers = after.filter(
        (s) =>
          s.entity === "checklist_result" &&
          s.fields.work_order_id === pmWoId &&
          s.fields.retracts == null,
      );
      expect(answers).toHaveLength(8);
      expect(answers.filter((s) => typeof s.fields.blob_sha === "string")).toHaveLength(1);
      await desk.page.goto(`/pm/${scheduleId}`);
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(title, {
        timeout: 20_000,
      });
      const expected = dayInZone(doneAt, zone, 7);
      await expect(desk.page.getByTestId("pm-next-due")).toHaveAttribute("data-date", expected, {
        timeout: 60_000,
      });
      // no second work order: the next one's window opens in four days
      await expect(desk.page.getByTestId("pm-history").getByRole("link")).toHaveCount(1);
      await expect(desk.page.getByTestId("pm-history").getByRole("link")).toHaveText(pmNumber);
      phase("next due moved");
    } finally {
      await tech.context.close();
      await desk.context.close();
    }
  });
});
