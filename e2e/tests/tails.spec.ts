// The tails of part XIII (contracts §96) against the real server, in the smoke project with people of
// its own. A manager's emulated phone seeds a configurable hold reason of the site (§78.5), a
// vendor, an asset template naming it (§96.2), a work order template asking for a scan at close
// (§96.4), a press and two work orders — one of them asking for a close scan. In the browser the
// manager: New work order From template… gets «Before Done» in Scan at the machine; New asset From
// template… gets the vendor; on the Work orders list both work orders are started, then held with
// the site's own hold reason in one bulk change (§96.3) — the list shows its label — resumed and
// done in bulk; the one that asked for a close scan carries the «Without scan» chip (§96.4).

import { expect, type Page, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, statesOf, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForRecord } from "./sync/browser.ts";
import { now, workOrder } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("TAIL", SMOKE_URL, SMOKE_ADMIN_FILE);

/** Change… → Status on the picked rows; the hold reason by its label when given. */
async function bulkStatus(
  page: Page,
  to: string,
  count: number,
  holdLabel?: string,
): Promise<void> {
  await page.getByTestId("bulk-change").click();
  const dialog = page.getByTestId("bulk-wo-dialog");
  await dialog.getByTestId("bulk-field").selectOption("status");
  await dialog.getByTestId("bulk-value").selectOption(to);
  if (holdLabel) await dialog.getByTestId("bulk-hold-reason").selectOption({ label: holdLabel });
  await expect(dialog.getByTestId("bulk-changes")).toHaveAttribute("data-count", String(count));
  await dialog.getByTestId("bulk-apply").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("toast")).toHaveText(`Changed ${count}, skipped 0`);
}

test("templates carry the vendor and the scan; a bulk hold takes the site's own reason; a work order done without its scan shows the chip", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const t = now();
  const stamp = { created_at: t, updated_at: t };
  const holdLabel = `Waiting for the crane ${p.tag}`;
  const vendorName = `Krones ${p.tag}`;
  const assetTemplateName = `Filler ${p.tag}`;
  const woTemplateName = `Guard check ${p.tag}`;

  const hold = await seeder.write({
    entity: "hold_reason_def",
    kind: "create",
    payload: { ...stamp, site_id: p.site_id, label: holdLabel },
  });
  const vendor = await seeder.write({
    entity: "vendor",
    kind: "create",
    payload: { ...stamp, site_id: p.site_id, name: vendorName },
  });
  const assetTemplate = await seeder.write({
    entity: "asset_template",
    kind: "create",
    payload: {
      ...stamp,
      site_id: p.site_id,
      name: assetTemplateName,
      model: "Modulfill",
      vendor_id: vendor.entity_id,
    },
  });
  const woTemplate = await seeder.write({
    entity: "work_order_template",
    kind: "create",
    payload: {
      ...stamp,
      site_id: p.site_id,
      name: woTemplateName,
      title: `Guard check ${p.tag}`,
      require_scan: "close",
    },
  });
  const press = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Press ${p.tag}`, `${p.tag}-P1`),
  });
  const plain = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: p.site_id, title: `Belt ${p.tag} plain` }),
  });
  const scanned = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: {
      ...workOrder({
        site_id: p.site_id,
        title: `Belt ${p.tag} scanned`,
        asset_id: press.entity_id,
      }),
      require_scan: "close",
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the seed was refused").toEqual([]);

  const desk = await browserFor(browser, p, managerId);
  const page = desk.page;
  try {
    // §96.4: From template… fills Scan at the machine.
    await page.goto("/work-orders/new");
    await waitForRecord(page, "work_order_template", woTemplate.entity_id);
    const form = page.getByRole("form", { name: "Work order" });
    await expect(form.getByTestId("wo-template-open")).toBeVisible({ timeout: 30_000 });
    await form.getByTestId("wo-template-open").click();
    await form.getByTestId("wo-template-search").fill(p.tag);
    await form.getByTestId("wo-template-option").filter({ hasText: woTemplateName }).click();
    await expect(form.getByLabel("Title")).toHaveValue(`Guard check ${p.tag}`);
    await expect(form.getByTestId("require-scan")).toHaveValue("close");

    // §96.2: From template… fills the vendor of a new asset.
    await waitForRecord(page, "asset_template", assetTemplate.entity_id);
    await page.goto("/assets/new");
    const assetForm = page.getByTestId("asset-form");
    await assetForm.getByTestId("asset-template-open").click();
    await assetForm.getByTestId("asset-template-search").fill(p.tag);
    await assetForm
      .getByTestId("asset-template-option")
      .filter({ hasText: assetTemplateName })
      .click();
    await expect(assetForm.getByTestId("asset-vendor")).toHaveValue(vendor.entity_id);

    // §96.3: a bulk hold with the site's own reason.
    await waitForRecord(page, "work_order", scanned.entity_id);
    await page.goto(`/work-orders?q=${encodeURIComponent(`Belt ${p.tag}`)}`);
    await page.getByTestId("wo-scope").getByRole("button", { name: "All" }).click();
    await expect(page.getByTestId("wo-count")).toHaveText("2 work orders", { timeout: 30_000 });
    await page.getByTestId("select-toggle").click();
    for (const id of [plain.entity_id, scanned.entity_id]) {
      await page.locator(`[data-testid="row-select"][data-id="${id}"]`).check();
    }
    await expect(page.getByTestId("selection-count")).toHaveText("2 selected");
    await bulkStatus(page, "in_progress", 2);
    await bulkStatus(page, "on_hold", 2, holdLabel);
    await expect(page.getByTestId("wo-list-hold")).toHaveText([holdLabel, holdLabel]);

    // §96.4: resumed and done in bulk; only the one that asked for a close scan shows the chip.
    await bulkStatus(page, "in_progress", 2);
    await bulkStatus(page, "done", 2);
    const row = (title: string) => page.getByRole("row").filter({ hasText: title });
    await expect(row(`Belt ${p.tag} scanned`).getByTestId("wo-list-without-scan")).toHaveText(
      "Without scan",
    );
    await expect(row(`Belt ${p.tag} plain`).getByTestId("wo-list-without-scan")).toHaveCount(0);
    await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
    // the server took every op: both done, the hold's def cleared on resume
    await seeder.syncOnce();
    const states = await statesOf(seeder);
    for (const id of [plain.entity_id, scanned.entity_id]) {
      const wo = states.find((s) => s.entity === "work_order" && s.entity_id === id);
      expect(wo?.fields.status).toBe("done");
      expect(wo?.fields.hold_reason_def_id ?? null).toBeNull();
    }
    const transitions = states.filter(
      (s) =>
        s.entity === "wo_status_transition" &&
        s.fields.to_status === "on_hold" &&
        [plain.entity_id, scanned.entity_id].includes(String(s.fields.work_order_id)),
    );
    expect(transitions.map((s) => s.fields.reason)).toEqual(["other", "other"]);
    expect(hold.entity_id).toBeTruthy();
  } finally {
    await desk.context.close();
  }
});
