// Pilot scenario 12 (plan 4.3 item 5; contracts §37, §43): replacing a motor keeps the history.
// A machine of the run has a position "Drive motor" holding an installed instance (serial A, set
// up through the manager's node with its installation record, as the plant would have it). From a
// work order the technician replaces it with a new instance typed in place (serial B): the
// position shows B installed since now, its history lists A removed and B installed under the work
// order, and A's own page shows its serial, `removed`, and where it has been. A second replacement
// (B → C) adds two more records — the position's history then holds the records of all three
// instances — and the Components view lists A and B as removed and C as installed.

import { expect, test } from "@playwright/test";
import { unsyncedBadge, waitForRecord } from "../sync/browser.ts";
import { now } from "../sync/world.ts";
import { asset, browserFor, createPerson, nodeFor, statesOf, usePilot } from "./pilot.ts";

const pilot = usePilot("P12");

test.describe("4.3 item 5 — replacing a motor keeps the position's history and the removed serial", () => {
  test("A installed → replaced by B from the work order → replaced by C: the history, A's page, the Components view", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const techId = await createPerson(p, `Mechanic ${p.tag}`, "technician");

    // The machine, its position, the motor installed in it (with its record), the work order.
    const machineName = `Filler ${p.tag}`;
    const machine = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, machineName, `${p.tag}-FIL`, { kind: "machine" }),
    });
    const positionName = `Drive motor ${p.tag}`;
    const position = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, positionName, `${p.tag}-FIL-M`, {
        kind: "position",
        parent_id: machine.entity_id,
      }),
    });
    const serialA = `${p.tag}-A`;
    const serialB = `${p.tag}-B`;
    const serialC = `${p.tag}-C`;
    const t = now();
    const motorA = await manager.write({
      entity: "component_instance",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        serial: serialA,
        name: "Motor 2.2 kW",
        manufacturer: "SEW",
        status: "installed",
        position_id: position.entity_id,
        installed_at: t,
      },
    });
    await manager.write({
      entity: "installation_record",
      kind: "append",
      payload: {
        site_id: p.site_id,
        instance_id: motorA.entity_id,
        position_id: position.entity_id,
        action: "installed",
        note: "Commissioned with the line",
      },
    });
    const woTitle = `Replace the drive motor ${p.tag}`;
    const wo = await manager.write({
      entity: "work_order",
      kind: "create",
      payload: {
        created_at: now(),
        updated_at: now(),
        site_id: p.site_id,
        asset_id: machine.entity_id,
        title: woTitle,
        priority: "high",
        assignee_id: techId,
      },
    });
    const out = await manager.syncOnce();
    expect(out.push?.rejected ?? [], "the scenario's data was refused").toEqual([]);
    expect(manager.client.pendingOps()).toEqual([]);
    const woNumber = String(manager.get("work_order", wo.entity_id)?.fields.number ?? "");
    expect(woNumber).toMatch(/^WO-\d+$/);

    const tech = await browserFor(browser, p, techId);
    const { page } = tech;
    try {
      // 1. From the work order to the machine, then to its position: the link carries the work order.
      await waitForRecord(page, "component_instance", motorA.entity_id);
      await waitForRecord(page, "work_order", wo.entity_id);
      await page.goto(`/work-orders/${wo.entity_id}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(woTitle, {
        timeout: 20_000,
      });
      await expect(page.getByTestId("wo-number")).toHaveText(woNumber);
      await page.getByRole("link", { name: new RegExp(machineName) }).click();
      await page.waitForURL(
        new RegExp(`/assets/${machine.entity_id}\\?work_order=${wo.entity_id}$`),
      );
      const positions = page.getByTestId("positions");
      const positionLine = positions.locator(`[data-position="${position.entity_id}"]`);
      await expect(positionLine).toContainText(positionName);
      await expect(positionLine).toContainText(serialA);
      await positionLine.getByRole("link", { name: new RegExp(positionName) }).click();
      await page.waitForURL(
        new RegExp(`/assets/${position.entity_id}\\?work_order=${wo.entity_id}$`),
      );

      // 2. Installed now: A, since it was commissioned; one record so far.
      const block = page.getByTestId("position-component");
      await expect(block).toHaveAttribute("data-installed", "true");
      const installedNow = block.getByTestId("installed-now");
      await expect(installedNow).toContainText(serialA);
      await expect(installedNow).toContainText("Motor 2.2 kW");
      await expect(installedNow).toContainText("since");
      const history = block.getByTestId("position-history").getByRole("listitem");
      await expect(history).toHaveCount(1);
      await expect(history.nth(0)).toHaveAttribute("data-action", "installed");

      // 3. Replace it with B, typed in place, under the work order.
      await block.getByTestId("cmp-replace").click();
      let sheet = block.getByTestId("cmp-sheet");
      await expect(sheet).toContainText(`Installed now: ${serialA}`);
      await expect(sheet.getByLabel(/^Work order/)).toHaveValue(wo.entity_id);
      await sheet.getByLabel("Which component").selectOption("new");
      await sheet.getByLabel(/^Serial number/).fill(serialB);
      await sheet.getByLabel(/^Name/).fill("Motor 3 kW");
      await sheet.getByLabel(/^Manufacturer/).fill("SEW");
      await sheet.getByLabel(/^Note/).fill("Bearing noise; old motor to the vendor");
      const replacedAt = Date.now();
      await sheet.getByRole("button", { name: "Replace" }).click();
      await expect(installedNow).toContainText(serialB);
      await expect(history).toHaveCount(3);
      await expect(unsyncedBadge(page)).toHaveCount(0, { timeout: 30_000 });

      // After a reload the history comes from what the server confirmed: A removed, B installed,
      // both under the work order, and A's commissioning before them.
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(positionName, {
        timeout: 20_000,
      });
      await expect(block).toHaveAttribute("data-installed", "true");
      await expect(installedNow).toContainText(serialB);
      await expect(installedNow).toContainText("Motor 3 kW");
      await expect(installedNow).toContainText("since");
      await expect(history).toHaveCount(3);
      await expect(history.nth(0)).toHaveAttribute("data-action", "installed");
      await expect(history.nth(0)).toContainText(serialB);
      await expect(history.nth(0)).toContainText(woNumber);
      await expect(history.nth(1)).toHaveAttribute("data-action", "removed");
      await expect(history.nth(1)).toContainText(serialA);
      await expect(history.nth(1)).toContainText(woNumber);
      await expect(history.nth(1)).toContainText("Bearing noise");
      await expect(history.nth(2)).toHaveAttribute("data-action", "installed");
      await expect(history.nth(2)).toContainText(serialA);
      await expect(history.nth(2)).toContainText("Commissioned with the line");

      // 4. A's own page: its serial, removed, not installed anywhere, its two records.
      await history.nth(1).getByRole("link", { name: serialA }).click();
      await page.waitForURL(new RegExp(`/components/${motorA.entity_id}$`));
      await expect(page.getByTestId("component-serial")).toHaveText(serialA);
      await expect(page.getByTestId("component-status")).toHaveText("Removed");
      await expect(page.getByTestId("component-position")).toHaveText("Not installed");
      const own = page.getByTestId("component-history").getByRole("listitem");
      await expect(own).toHaveCount(2);
      await expect(own.nth(0)).toHaveAttribute("data-action", "removed");
      await expect(own.nth(0)).toContainText(positionName);
      await expect(own.nth(0)).toContainText(woNumber);
      await expect(own.nth(1)).toHaveAttribute("data-action", "installed");
      await expect(own.nth(1)).toContainText(positionName);

      // 5. A second replacement, B → C: two more records; the history now names all three.
      await page.goto(`/assets/${position.entity_id}?work_order=${wo.entity_id}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(positionName, {
        timeout: 20_000,
      });
      await block.getByTestId("cmp-replace").click();
      sheet = block.getByTestId("cmp-sheet");
      await expect(sheet).toContainText(`Installed now: ${serialB}`);
      await expect(sheet.getByLabel(/^Work order/)).toHaveValue(wo.entity_id);
      await sheet.getByLabel("Which component").selectOption("new");
      await sheet.getByLabel(/^Serial number/).fill(serialC);
      await sheet.getByLabel(/^Name/).fill("Motor 3 kW");
      await sheet.getByLabel(/^Note/).fill("Wrong frame size; swapped for the right one");
      const replacedAt2 = Date.now();
      await sheet.getByRole("button", { name: "Replace" }).click();
      await expect(installedNow).toContainText(serialC);
      await expect(history).toHaveCount(5);
      await expect(unsyncedBadge(page)).toHaveCount(0, { timeout: 30_000 });
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(positionName, {
        timeout: 20_000,
      });
      await expect(history).toHaveCount(5);
      const actions = await history.evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-action")),
      );
      expect(actions).toEqual(["installed", "removed", "installed", "removed", "installed"]);
      for (const [i, serial] of [serialC, serialB, serialB, serialA, serialA].entries()) {
        await expect(history.nth(i)).toContainText(serial);
      }

      // 6. The Components view: A and B removed, C installed in the position.
      await page.goto("/assets");
      await page.getByRole("button", { name: "Components" }).click();
      const view = page.getByTestId("components-view");
      await view.getByLabel("Search").fill(p.tag);
      const table = view.getByRole("table", { name: "Components" });
      const rows = table.getByRole("row");
      await expect(rows).toHaveCount(4); // the header and three components
      const rowOf = (serial: string) => rows.filter({ hasText: serial });
      await expect(rowOf(serialA)).toContainText("Removed");
      await expect(rowOf(serialB)).toContainText("Removed");
      await expect(rowOf(serialC)).toContainText("Installed");
      await expect(rowOf(serialC)).toContainText(positionName);
      await view.getByLabel("Status").selectOption("removed");
      await expect(rows).toHaveCount(3);
      await expect(rowOf(serialA)).toHaveCount(1);
      await expect(rowOf(serialB)).toHaveCount(1);
      await view.getByLabel("Status").selectOption("installed");
      await expect(rows).toHaveCount(2);
      await expect(rowOf(serialC)).toHaveCount(1);

      // 7. On the server: three instances, five records of the position in order, the four of
      // the swaps under the work order, B installed at the time of the first replacement.
      const states = await statesOf(manager);
      const instances = states.filter(
        (s) => s.entity === "component_instance" && String(s.fields.serial).startsWith(`${p.tag}-`),
      );
      const bySerial = new Map(instances.map((s) => [String(s.fields.serial), s]));
      expect([...bySerial.keys()].sort()).toEqual([serialA, serialB, serialC]);
      expect(bySerial.get(serialA)?.fields).toMatchObject({ status: "removed", position_id: null });
      expect(bySerial.get(serialB)?.fields).toMatchObject({ status: "removed", position_id: null });
      expect(bySerial.get(serialC)?.fields).toMatchObject({
        status: "installed",
        position_id: position.entity_id,
      });
      const records = states
        .filter(
          (s) => s.entity === "installation_record" && s.fields.position_id === position.entity_id,
        )
        // a replace writes "removed" and "installed" in one batch, often in the same millisecond:
        // at equal times the removal comes first
        .sort(
          (a, b) =>
            Number(a.fields.at) - Number(b.fields.at) ||
            Number(a.fields.action !== "removed") - Number(b.fields.action !== "removed"),
        );
      const idOf = (serial: string) => bySerial.get(serial)?.entity_id;
      expect(records.map((r) => [r.fields.action, r.fields.instance_id])).toEqual([
        ["installed", idOf(serialA)],
        ["removed", idOf(serialA)],
        ["installed", idOf(serialB)],
        ["removed", idOf(serialB)],
        ["installed", idOf(serialC)],
      ]);
      expect(records.slice(1).map((r) => r.fields.work_order_id)).toEqual(
        Array.from({ length: 4 }, () => wo.entity_id),
      );
      expect(records.slice(1).map((r) => r.fields.by)).toEqual(
        Array.from({ length: 4 }, () => techId),
      );
      // B was installed "since now" at the first replacement (its record's time; the instance's
      // own `installed_at` is cleared again when C takes its place), C at the second.
      const installedB = Number(records[2]?.fields.at);
      expect(Math.abs(installedB - replacedAt), "B installed since now").toBeLessThan(60_000);
      const installedC = Number(bySerial.get(serialC)?.fields.installed_at);
      expect(Math.abs(installedC - replacedAt2), "C installed since now").toBeLessThan(60_000);
    } finally {
      await tech.context.close();
    }
  });
});
