// Configurable downtime reasons (contracts §86) against the real server: a manager adds a planned
// reason of the site in Settings → Downtime reasons; an operator on a phone-sized screen marks the
// machine stopped with it from the asset page (the dialog lists the built-in reasons, then the
// plant's own) and starts it again; the stop, the last stops and the history name it; the server
// keeps `other` + the def, the downtime export writes its label in `reason_label`; the manager's
// Reports group the downtime by reason and the block's CSV follows. The def is the site's, so the
// other smoke specs' dialogs only gain an option they never pick.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { openRow } from "./asset-rows.ts";
import {
  asset,
  browserFor,
  createPerson,
  nodeFor,
  PHONE,
  sessionToken,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("DTR", SMOKE_URL, SMOKE_ADMIN_FILE);

test("a manager adds a planned downtime reason, an operator stops a machine with it on a phone, the export and the report name it", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const adminId = await createPerson(p, `Admin ${p.tag}`, "admin");
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const operatorId = await createPerson(p, `Operator ${p.tag}`, "operator");
  const reason = `Mould change ${p.tag}`;
  const machine = `Moulder ${p.tag}`;

  const admin = await nodeFor(p, adminId, `Admin ${p.tag} phone`);
  const created = await admin.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, machine, `DTR-${p.tag}`),
  });
  const seeded = await admin.syncOnce();
  expect(seeded.push?.rejected ?? [], "the asset was refused").toEqual([]);
  const assetId = created.entity_id;

  const desk = await browserFor(browser, p, managerId);
  const floor = await browserFor(browser, p, operatorId, PHONE);
  try {
    // The manager: a planned reason of the site.
    await desk.page.goto("/settings/downtime-reasons");
    await expect(
      desk.page.getByTestId("downtime-reasons-builtin").getByRole("listitem"),
    ).toHaveCount(9, { timeout: 20_000 }); // §144: nine built in (unspecified first)
    await desk.page.getByTestId("downtime-reason-label").fill(reason);
    await desk.page.getByTestId("downtime-reason-scope").selectOption(p.site_id);
    await desk.page.getByTestId("downtime-reason-planned").check();
    await desk.page.getByTestId("downtime-reason-add").click();
    const row = desk.page
      .getByTestId("downtime-reasons")
      .getByRole("row")
      .filter({ has: desk.page.getByTestId("downtime-reason-row").filter({ hasText: reason }) });
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId("downtime-reason-row-planned")).toBeChecked();
    await waitForConfirmed(desk.page);

    // The operator on a phone: Machine stopped with the plant's own reason, then running again.
    await floor.page.goto(`/assets/${assetId}`);
    await waitForRecord(floor.page, "asset", assetId);
    await openRow(floor.page, "downtime");
    const block = floor.page.getByTestId("downtime");
    await block.getByTestId("downtime-stop").click();
    const select = block.getByTestId("downtime-reason-select");
    await expect(select.locator("option", { hasText: reason })).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(select).toHaveValue("unspecified"); // the default since §144
    await select.selectOption({ label: reason });
    await block.getByRole("button", { name: "Record the stop" }).click();
    await expect(block).toHaveAttribute("data-down", "true");
    await expect(block.getByTestId("downtime-reason").first()).toHaveText(reason);
    await waitForConfirmed(floor.page);
    await block.getByTestId("downtime-running").click();
    await expect(block).toHaveAttribute("data-down", "false");
    await waitForConfirmed(floor.page);
    await openRow(floor.page, "history");
    const history = floor.page.getByTestId("asset-history");
    await expect(history.getByTestId("history-items")).toContainText(reason);

    // The server: `other` + the def; the export names it.
    await admin.syncOnce();
    const all = (entity: string) =>
      admin.replicaIds(entity).flatMap((id) => {
        const s = admin.get(entity, id);
        return s?.cls === "editable" ? [s] : [];
      });
    const stop = all("downtime_event").find(
      (s) => s.fields.asset_id === assetId && s.fields.deleted_at == null,
    );
    expect(stop?.fields.reason).toBe("other");
    const def = all("downtime_reason_def").find((d) => d.fields.label === reason);
    expect(def?.fields.planned).toBe(true);
    expect(stop?.fields.reason_def_id).toBe(def?.entity_id);
    expect(typeof stop?.fields.ended_at).toBe("number");
    const token = await sessionToken(desk.page);
    const csv = await desk.page.request.get("/api/export/downtime.csv", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(csv.status()).toBe(200);
    const lines = (await csv.text()).replace(/^﻿/, "").split("\r\n");
    const header = lines[0]?.split(",") ?? [];
    expect(header.at(-1)).toBe("id");
    expect(header.at(-2)).toBe("reason_label");
    const line = lines.find((l) => l.endsWith(`,${stop?.entity_id}`))?.split(",") ?? [];
    expect(line[header.indexOf("reason")]).toBe("other");
    expect(line[header.indexOf("reason_label")]).toBe(reason);

    // The manager's Reports: downtime by reason, and its CSV.
    await desk.page.goto("/reports");
    const down = desk.page.getByTestId("report-downtime");
    await waitForRecord(desk.page, "downtime_event", stop?.entity_id ?? "");
    await down.getByTestId("report-downtime-group").selectOption("reason");
    await expect(down.getByRole("heading", { level: 2 })).toHaveText("Downtime by reason");
    await expect(down.getByRole("row").filter({ hasText: reason })).toHaveCount(1);
    const download = desk.page.waitForEvent("download");
    await down.getByRole("button", { name: "Export as CSV" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^lkup-report-downtime-by-reason-/);
    const text = readFileSync(await file.path(), "utf8").replace(/^﻿/, "");
    const rows = text.split("\r\n");
    expect(rows[0]).toBe("Reason,Downtime (h),Stops");
    expect(rows.some((r) => r.startsWith(`${reason},`))).toBe(true);
  } finally {
    await desk.context.close();
    await floor.context.close();
  }
});
