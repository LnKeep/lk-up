// Pilot scenario 10 (plan 4.3 items 3 and 6; contracts §35, §36, §43): the last unit of a part
// taken twice offline. A part with one on the shelf and a minimum of two is already listed below
// its minimum. Two technicians' phones open the same work order, lose the network, and each uses
// one: each queue holds one movement. Back online both land — the server holds exactly two
// movements, each op id once — and the part reads −1 in red; the manager's bell shows the
// `stock_negative` notice for the part. The manager corrects the count to 3 with a note: a new
// movement, the below-minimum list no longer names the part, Movements lists the adjustment. A
// push retried after a lost response (the stand's dropped answer) adds nothing.

import type { AcceptedOp } from "@lkup/sync";
import { expect, type Page, test } from "@playwright/test";
import { hooks, unsyncedBadge, waitForConfirmed, waitForRecord } from "../sync/browser.ts";
import { now } from "../sync/world.ts";
import { asset, browserFor, createPerson, nodeFor, PHONE, statesOf, usePilot } from "./pilot.ts";

const pilot = usePilot("P10");

/** Offline on the work order page: Use a part… → the run's part by search → 1 → confirm. */
async function useOneOffline(page: Page, partName: string): Promise<void> {
  const section = page.getByTestId("wo-parts");
  await section.getByTestId("wo-parts-use").click();
  const sheet = section.getByTestId("use-part-sheet");
  await sheet.getByTestId("use-part-search").fill(partName);
  const pick = sheet.getByTestId("use-part-pick").filter({ hasText: partName });
  await expect(pick).toHaveCount(1);
  // each phone still sees the one unit: the other's movement waits on the other phone
  await expect(pick.getByTestId("part-stock")).toContainText("1 pc");
  await pick.getByRole("button", { name: "Use" }).click();
  const form = section.getByTestId("use-part-form");
  await expect(form.getByTestId("use-part-qty")).toHaveValue("1");
  await expect(form.getByTestId("use-part-warning")).toHaveCount(0);
  await form.getByTestId("use-part-confirm").click();
  await expect(section.getByTestId("wo-parts-line")).toHaveCount(1);
  await expect(section.getByTestId("wo-parts-line").first()).toContainText("-1 pc");
}

test.describe("4.3 items 3 and 6 — two phones use the last unit offline: exactly once, −1 with the alert, the correction", () => {
  test("offline consumption lands once each; stock −1 in red and the manager's bell; Adjust to 3; a retried push adds nothing", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const p = pilot();
    const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
    const manager = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
    const storeroom = (await statesOf(manager)).find(
      (s) => s.entity === "storeroom" && s.fields.site_id === p.site_id,
    );
    if (!storeroom) throw new Error("the pilot site has no storeroom (contracts §35 decision 3)");
    const storeroomId = storeroom.entity_id;

    // The machine, the part (minimum 2) with one on the shelf, and the work order.
    const machine = await manager.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Rotor ${p.tag}`, `${p.tag}-ROT`, { kind: "machine" }),
    });
    const partName = `Bearing 6205 ${p.tag}`;
    const partCode = `${p.tag}-BRG`;
    const t = now();
    const part = await manager.write({
      entity: "part",
      kind: "create",
      payload: {
        created_at: t,
        updated_at: t,
        site_id: p.site_id,
        code: partCode,
        name: partName,
        unit: "pc",
        unit_cost: 12.5,
        min_qty: 2,
        bin: "B-07",
      },
    });
    await manager.write({
      entity: "part_compatibility",
      kind: "create",
      payload: {
        created_at: now(),
        updated_at: now(),
        site_id: p.site_id,
        part_id: part.entity_id,
        asset_id: machine.entity_id,
      },
    });
    await manager.write({
      entity: "inventory_movement",
      kind: "append",
      payload: {
        site_id: p.site_id,
        part_id: part.entity_id,
        storeroom_id: storeroomId,
        delta: 1,
        reason: "receipt",
        unit_cost_at: 12.5,
        note: "Opening stock",
      },
    });
    const tomId = await createPerson(p, `Tom ${p.tag}`, "technician");
    const luisId = await createPerson(p, `Luis ${p.tag}`, "technician");
    const woTitle = `Rotor bearing noise ${p.tag}`;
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
        assignee_id: tomId,
      },
    });
    const out = await manager.syncOnce();
    expect(out.push?.rejected ?? [], "the scenario's data was refused").toEqual([]);
    expect(manager.client.pendingOps()).toEqual([]);
    const woNumber = String(manager.get("work_order", wo.entity_id)?.fields.number ?? "");
    expect(woNumber).toMatch(/^WO-\d+$/);

    const desk = await browserFor(browser, p, managerId);
    const tom = await browserFor(browser, p, tomId, PHONE);
    const luis = await browserFor(browser, p, luisId, PHONE);
    try {
      // 0. Below its minimum already: the manager's list names it under the filter.
      await waitForRecord(desk.page, "part", part.entity_id);
      await desk.page.goto("/parts");
      await desk.page.getByRole("searchbox", { name: "Search" }).fill(partCode);
      await desk.page.getByTestId("parts-below").click();
      await expect(desk.page.getByTestId("parts-count")).toHaveText("1 part");
      const row = desk.page
        .locator("tr")
        .filter({ has: desk.page.getByRole("link", { name: partName }) });
      await expect(row.getByTestId("part-stock")).toHaveAttribute("data-level", "stop");
      await expect(row.getByTestId("part-stock")).toContainText("1 pc");

      // Both phones hold the part, the storeroom and the work order before the network goes.
      for (const tech of [tom, luis]) {
        await waitForRecord(tech.page, "part", part.entity_id);
        await waitForRecord(tech.page, "storeroom", storeroomId);
        await waitForRecord(tech.page, "work_order", wo.entity_id);
        await tech.page.goto(`/work-orders/${wo.entity_id}`);
        await expect(tech.page.getByRole("heading", { level: 1 })).toHaveText(woTitle, {
          timeout: 20_000,
        });
        await expect(tech.page.getByTestId("wo-parts").getByTestId("wo-parts-use")).toBeVisible();
      }

      // 1. Offline, each uses one: both queues hold exactly one movement.
      await tom.context.setOffline(true);
      await luis.context.setOffline(true);
      await useOneOffline(tom.page, partName);
      await useOneOffline(luis.page, partName);
      const queued: Array<{ op_id: string; entity_id: string }> = [];
      for (const tech of [tom, luis]) {
        await expect(unsyncedBadge(tech.page)).toBeVisible();
        const pending = await hooks(tech.page).pending();
        expect(pending.map((o) => `${o.entity}/${o.kind}`)).toEqual(["inventory_movement/append"]);
        const op = pending[0];
        if (!op) throw new Error("no queued op");
        queued.push({ op_id: op.op_id, entity_id: op.entity_id });
      }
      expect(new Set(queued.map((q) => q.op_id)).size).toBe(2);
      // nothing on the server yet
      expect(
        (await statesOf(manager)).filter(
          (s) => s.entity === "inventory_movement" && s.fields.part_id === part.entity_id,
        ),
      ).toHaveLength(1);

      // 2. Online: both land, each once; the server holds exactly two consumptions.
      await tom.context.setOffline(false);
      await luis.context.setOffline(false);
      await waitForConfirmed(tom.page);
      await waitForConfirmed(luis.page);
      const consumptions = (await statesOf(manager)).filter(
        (s) =>
          s.entity === "inventory_movement" &&
          s.fields.part_id === part.entity_id &&
          s.fields.reason === "consumption",
      );
      expect(consumptions.map((s) => s.entity_id).sort()).toEqual(
        queued.map((q) => q.entity_id).sort(),
      );
      expect(consumptions.map((s) => s.fields.work_order_id)).toEqual([wo.entity_id, wo.entity_id]);
      const log = await manager.pull(0, (await manager.bootstrap()).cursor);
      const movementOps = log.ops.filter(
        (o: AcceptedOp) =>
          o.entity === "inventory_movement" && o.payload.part_id === part.entity_id,
      );
      const opIds = movementOps.map((o) => o.op_id);
      expect(new Set(opIds).size, "no movement op twice in the log").toBe(opIds.length);
      expect(opIds.filter((id) => queued.some((q) => q.op_id === id)).sort()).toEqual(
        queued.map((q) => q.op_id).sort(),
      );
      // each phone's replica holds both rows, confirmed
      for (const q of queued) {
        expect(await hooks(tom.page).get("inventory_movement", q.entity_id)).not.toBeNull();
        expect(await hooks(luis.page).get("inventory_movement", q.entity_id)).not.toBeNull();
      }

      // 3. The part page: −1 in red; the work order's Parts used has two lines and the cost.
      await desk.page.goto(`/parts/${part.entity_id}`);
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(partName, {
        timeout: 20_000,
      });
      const stock = desk.page.getByTestId("part").getByTestId("part-stock").first();
      await expect(stock).toContainText("-1 pc", { timeout: 30_000 });
      await expect(stock).toHaveAttribute("data-negative", "true");
      const moves = desk.page.getByTestId("part-movements").getByTestId("movement");
      await expect(moves).toHaveCount(3);
      await expect(moves.filter({ hasText: "Used" })).toHaveCount(2);
      await expect(moves.filter({ hasText: woNumber })).toHaveCount(2);
      await tom.page.reload();
      await expect(tom.page.getByTestId("wo-parts").getByTestId("wo-parts-line")).toHaveCount(2, {
        timeout: 30_000,
      });
      await expect(tom.page.getByTestId("wo-parts-cost")).toHaveText("$25.00");

      // 4. The manager's bell: stock_negative for the part, opening its page.
      await desk.page.goto("/notifications");
      const alert = desk.page
        .getByTestId("notification-list")
        .getByRole("link")
        .filter({ hasText: `Stock of ${partCode} ${partName} is -1 after ${woNumber}` });
      await expect(alert).toHaveCount(1, { timeout: 30_000 });
      await expect(alert).toHaveAttribute("href", `/parts/${part.entity_id}`);
      const notices = (await statesOf(manager)).filter(
        (s) =>
          s.entity === "notification" &&
          s.fields.kind === "stock_negative" &&
          s.fields.entity_id === part.entity_id,
      );
      expect(notices, "one stock_negative notice for the manager").toHaveLength(1);
      expect(notices[0]?.fields.person_id).toBe(managerId);
      await alert.click();
      await expect(desk.page.getByRole("heading", { level: 1 })).toHaveText(partName);

      // 5. The correction: a new count of 3 with a note — a movement, never an edit.
      await desk.page.getByTestId("part-adjust").click();
      const adjust = desk.page.getByTestId("adjust-sheet");
      await adjust.getByLabel(/^Counted on the shelf/).fill("3");
      await adjust.getByLabel(/^Note/).fill("Found a box in the workshop");
      await adjust.getByRole("button", { name: "Adjust" }).click();
      await expect(stock).toContainText("3 pc");
      await expect(stock).toHaveAttribute("data-level", "ok");
      await expect(moves).toHaveCount(4);
      await expect(moves.first()).toContainText("Adjusted");
      await expect(moves.first()).toContainText("+4 pc");
      await expect(moves.first()).toContainText("Found a box in the workshop");
      await waitForConfirmed(desk.page);
      await desk.page.goto("/parts");
      await desk.page.getByRole("searchbox", { name: "Search" }).fill(partCode);
      await desk.page.getByTestId("parts-below").click();
      await expect(desk.page.getByTestId("parts-count")).toHaveText("0 parts");
      const adjustment = (await statesOf(manager)).filter(
        (s) =>
          s.entity === "inventory_movement" &&
          s.fields.part_id === part.entity_id &&
          s.fields.reason === "adjustment",
      );
      expect(adjustment).toHaveLength(1);
      expect(adjustment[0]?.fields).toMatchObject({
        delta: 4,
        note: "Found a box in the workshop",
        by: managerId,
      });

      // 6. A push whose answer is lost is retried and lands once (contracts §5 scenario 7):
      // Tom's other phone takes one more; the server holds that op once and the stock is 2.
      const phone = await nodeFor(p, tomId, `Tom ${p.tag} second phone`);
      const retried = await phone.write({
        entity: "inventory_movement",
        kind: "append",
        payload: {
          site_id: p.site_id,
          part_id: part.entity_id,
          storeroom_id: storeroomId,
          delta: -1,
          reason: "consumption",
          work_order_id: wo.entity_id,
          unit_cost_at: 12.5,
        },
      });
      await phone.syncOnce({ dropPushResponse: true, skipPull: true });
      expect(
        phone.client.pendingOps().map((o) => o.op_id),
        "the answer was lost",
      ).toEqual([retried.op_id]);
      const retry = await phone.push(phone.client.pendingOps());
      expect(retry.accepted).toEqual([retried.op_id]);
      expect(retry.rejected).toEqual([]);
      await phone.syncOnce();
      expect(phone.client.pendingOps()).toEqual([]);
      const after = await manager.pull(0, (await manager.bootstrap()).cursor);
      expect(after.ops.filter((o: AcceptedOp) => o.op_id === retried.op_id)).toHaveLength(1);
      expect(
        after.ops.filter(
          (o: AcceptedOp) =>
            o.entity === "inventory_movement" && o.payload.part_id === part.entity_id,
        ),
      ).toHaveLength(5);
      await desk.page.goto(`/parts/${part.entity_id}`);
      await expect(stock).toContainText("2 pc", { timeout: 30_000 });
      await expect(moves).toHaveCount(5);
    } finally {
      await tom.context.close();
      await luis.context.close();
      await desk.context.close();
    }
  });
});
