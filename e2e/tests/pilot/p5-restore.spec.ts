// Pilot scenario 5 (plan 4.3 item 7, 5.2; contracts §2.1, §17, §34): restore through the admin's
// Settings → Server, on a server of its own (an in-process restore would roll back the scenarios
// running beside it). With the journal — the stand's scenario 4 through the page — the export lag
// is on the page, the snapshot plus the journal lose nothing and the numbers stay. Without it —
// scenario 5's report on the page — the admin sees what came back from the devices and the known
// gap, an operation only a device that has not returned yet holds, until that device returns.

import { expect, type Page, test } from "@playwright/test";
import { waitForRecord } from "../sync/browser.ts";
import { EmulatedNode } from "../sync/node.ts";
import type { HealthResponse, JournalStatusResponse } from "../sync/types.ts";
import { expectConverged, fieldOf, patch, site, syncAll, workOrder } from "../sync/world.ts";
import { RESTORE_ADMIN_FILE, RESTORE_URL } from "./env.ts";
import { adminCall, browserFor, createPerson, type Pilot, pairPerson, usePilot } from "./pilot.ts";

test.use({ baseURL: RESTORE_URL });
// Both tests restore the same server, one after the other.
test.describe.configure({ mode: "serial" });

const pilot = usePilot("P5", RESTORE_URL, RESTORE_ADMIN_FILE);

/** Everything the seeded admin reads: the server's projection, fresh. */
async function projection(p: Pilot) {
  const node = await EmulatedNode.resume(p.stand, p.admin, "p5 observer");
  return (await node.bootstrap()).states;
}

/**
 * Backup now on the page; returns the new snapshot's name as the table lists it — read from the
 * page's own notice, since the server's catch-up nightly snapshot may land beside it.
 */
async function backupNow(page: Page): Promise<string> {
  await page.getByRole("button", { name: "Backup now" }).click();
  const notice = page.getByRole("status").filter({ hasText: "Snapshot written:" });
  await expect(notice).toBeVisible();
  const file = ((await notice.textContent()) ?? "").replace(/^.*Snapshot written:\s*/, "").trim();
  const name = file.split(/[\\/]/).pop() ?? "";
  expect(name).toMatch(/^[^/\\]+\.db$/);
  await expect(
    page.getByRole("table", { name: "Snapshots" }).getByRole("row").filter({ hasText: name }),
  ).toHaveCount(1);
  return name;
}

/**
 * Restore… on the snapshot's row, with or without the journal; `replayed` matches the count of
 * journal entries the notice reports. The page stays while the app re-syncs into the new epoch
 * (the settings gate keeps the admin's role through the emptied replica), so the notice does too.
 */
async function restoreFrom(
  page: Page,
  name: string,
  journal: boolean,
  replayed: RegExp,
): Promise<void> {
  const row = page
    .getByRole("table", { name: "Snapshots" })
    .getByRole("row")
    .filter({ hasText: name });
  await row.getByRole("button", { name: "Restore…" }).click();
  const dialog = page.getByTestId("restore-dialog");
  const replay = dialog.getByLabel("Replay the exported journal after the snapshot (recommended)");
  await expect(replay).toBeChecked(); // the default
  if (!journal) await replay.uncheck();
  await dialog.getByRole("button", { name: "Restore" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: `Restored from ${name}: new epoch` })
      .filter({ hasText: replayed }),
  ).toBeVisible();
}

test.describe("4.3 item 7 — restore from the admin's page: snapshot + journal loses nothing; without the journal the gaps are named", () => {
  let desk: { page: Page; close: () => Promise<void> } | undefined;
  let manager: EmulatedNode;
  let technician: EmulatedNode;

  test.beforeAll(async ({ browser }) => {
    const p = pilot();
    // Every node pairs before the first snapshot: sessions are restored with it.
    manager = await pairPerson(p, `Manager ${p.tag}`, "manager");
    technician = await pairPerson(p, `Technician ${p.tag}`, "technician");
    const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
    const person = await browserFor(browser, p, adminId);
    desk = { page: person.page, close: () => person.context.close() };
  });

  test.afterAll(async () => {
    await desk?.close();
  });

  test("with the journal: the lag on the page, nothing lost, the same numbers", async () => {
    test.setTimeout(150_000);
    const p = pilot();
    const page = desk?.page as Page;
    const w1 = await manager.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: p.site_id, title: `before the snapshot ${p.tag}` }),
    });
    await syncAll([manager, technician]);
    await page.goto("/settings/server");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Server", { timeout: 20_000 });
    await expect(page.getByTestId("recovery-report")).toHaveCount(0);
    const snapshot = await backupNow(page);
    const health0 = await p.stand.expect<HealthResponse>("GET", "/api/health");

    // After the snapshot: a numbered create, a status change, a comment.
    const w2 = await manager.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: p.site_id, title: `after the snapshot ${p.tag}` }),
    });
    await technician.syncOnce();
    await technician.write({
      entity: "work_order",
      entity_id: w1.entity_id,
      kind: "update",
      payload: patch({ status: "in_progress" }),
    });
    await technician.write({
      entity: "comment",
      kind: "append",
      payload: {
        by: technician.person_id,
        at: Date.now(),
        entity: "work_order",
        entity_id: w1.entity_id,
        body: "started after the snapshot",
      },
    });
    await syncAll([manager, technician]);

    // The page shows how far the journal export has come; it catches up with the log.
    const journal = await adminCall<JournalStatusResponse>(p, "GET", "/api/admin/journal");
    const cell = page.getByTestId("journal-cell");
    await expect(cell).toContainText(/#\d+, \d+ s ago/);
    await expect(cell).toContainText(`0 operations waiting; ${journal.seq_high} accepted in all`, {
      timeout: 30_000,
    });
    await expect(cell).toContainText(`#${journal.seq_high},`);
    const before = await projection(p);
    const numbers = [w1, w2].map((op) =>
      fieldOf(
        before.find((s) => s.entity_id === op.entity_id),
        "number",
      ),
    );
    for (const n of numbers) expect(n).toMatch(/^WO-\d+$/);

    // Restore with the journal from the page.
    await restoreFrom(page, snapshot, true, /new epoch, [1-9]\d* journal entries replayed/);
    const health = await p.stand.expect<HealthResponse>("GET", "/api/health");
    expect(health.epoch).not.toBe(health0.epoch);
    expect(await projection(p), "snapshot + journal: nothing lost").toEqual(before);
    const report = page.getByTestId("recovery-report");
    await expect(report).toBeVisible();
    await expect(page.getByTestId("recovery-gaps")).toHaveText("None so far");
    await expect(page.getByTestId("recovery-returned")).toContainText(
      `(up to #${journal.seq_high})`,
    );

    // The devices notice the new epoch, find everything there and converge.
    for (const n of [manager, technician]) {
      const out = await n.syncOnce();
      expect(out.recovered?.restored, `${n.label}: nothing to bring back`).toBe(0);
      expect(out.recovered?.known_gaps.count).toBe(0);
    }
    await syncAll([manager, technician]);
    await expectConverged([manager, technician]);
    const after = await projection(p);
    expect(
      [w1, w2].map((op) =>
        fieldOf(
          after.find((s) => s.entity_id === op.entity_id),
          "number",
        ),
      ),
    ).toEqual(numbers);
  });

  test("without the journal: the page names the known gap until the device that holds it returns", async () => {
    test.setTimeout(150_000);
    const p = pilot();
    const page = desk?.page as Page;
    // Site 2 and its manager, whom the admin (a member of site 1 only) never sees working.
    const siteAdmin = await pairPerson(p, `Site admin ${p.tag}`, "admin");
    const site2 = await siteAdmin.write({
      entity: "site",
      kind: "create",
      payload: site(p.org_id, `Site 2 ${p.tag}`, `S2${p.tag.slice(-4)}`),
    });
    expect((await siteAdmin.syncOnce()).push?.rejected ?? []).toEqual([]);
    const manager2 = await pairPerson(p, `Manager 2 ${p.tag}`, "manager", {
      site_id: site2.entity_id,
    });
    await syncAll([manager, technician]);
    await page.goto("/settings/server");
    const snapshot = await backupNow(page);

    // Lost with the disk: first a work order on site 2 (only its manager holds it), then one on
    // site 1 that the admin's browser receives.
    const lost2 = await manager2.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: site2.entity_id, title: `site 2 ${p.tag}` }),
    });
    const pushed2 = (await manager2.syncOnce()).push?.receipts[0];
    const gap = pushed2?.server_seq;
    expect(gap).toBeGreaterThan(0);
    const number2 = pushed2?.result.assigned?.number;
    expect(number2).toMatch(/^WO-\d+$/);
    const lost1 = await manager.write({
      entity: "work_order",
      kind: "create",
      payload: workOrder({ site_id: p.site_id, title: `site 1 ${p.tag}` }),
    });
    const last = (await manager.syncOnce()).push?.receipts[0]?.server_seq ?? 0;
    expect(last).toBeGreaterThan(gap ?? 0);
    await waitForRecord(page, "work_order", lost1.entity_id);
    const before = await projection(p);
    const numberOf = (id: string) =>
      fieldOf(
        before.find((s) => s.entity_id === id),
        "number",
      );

    // Restore without the journal from the page: the tail is gone from the server.
    await restoreFrom(page, snapshot, false, /new epoch, 0 journal entries replayed/);
    // Site 2's work order is gone from the server until its manager's phone returns (the
    // admin's browser may already have brought back site 1's by now).
    const gone = (await manager2.bootstrap()).states;
    expect(gone.some((s) => s.entity_id === lost2.entity_id)).toBe(false);

    // The admin's browser comes back by itself and returns what it holds: #last. #gap is below
    // it and no returning device has it — the page names it.
    const refresh = page.getByRole("button", { name: "Refresh" });
    await expect
      .poll(
        async () => {
          await refresh.click();
          return page.getByTestId("recovery-gaps").getAttribute("data-count");
        },
        { timeout: 45_000, message: "the page never showed the known gap" },
      )
      .toBe("1");
    await expect(page.getByTestId("recovery-gaps")).toHaveText(
      "1 operation that no returning device holds yet",
    );
    await expect(page.getByTestId("recovery-gap")).toHaveText([`#${gap}`]);
    await expect(page.getByTestId("recovery-returned")).toContainText(`(up to #${last})`);

    // Site 2's manager returns: the gap closes, both work orders are back with their numbers.
    const back = await manager2.syncOnce();
    expect(back.recovered?.restored).toBeGreaterThanOrEqual(1);
    expect(back.recovered?.known_gaps.count).toBe(0);
    await expect
      .poll(
        async () => {
          await refresh.click();
          return page.getByTestId("recovery-gaps").getAttribute("data-count");
        },
        { timeout: 20_000 },
      )
      .toBe("0");
    await expect(page.getByTestId("recovery-gaps")).toHaveText("None so far");
    await expect(page.getByTestId("recovery-gap")).toHaveCount(0);
    for (const n of [manager, technician, siteAdmin]) await n.syncOnce();
    const after = await projection(p);
    expect(
      fieldOf(
        after.find((s) => s.entity_id === lost1.entity_id),
        "number",
      ),
    ).toBe(numberOf(lost1.entity_id));
    // Site 2 is not the admin's: its manager's own view has the work order with its number.
    const site2View = (await manager2.bootstrap()).states;
    expect(
      fieldOf(
        site2View.find((s) => s.entity_id === lost2.entity_id),
        "number",
      ),
    ).toBe(number2);
  });
});
