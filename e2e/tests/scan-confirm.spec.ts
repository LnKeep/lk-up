// Scan confirmation of presence (contracts §89) against the real server, in the smoke project with
// people of its own. The camera is a stub: the browser's `BarcodeDetector` reads whatever text the
// test "holds in front of it" (`window.__lkupScanText`) from a blank canvas stream — the same path
// as a real camera through `WebScanner`. A technician on a phone opens a work order that asks for a
// scan at start and at close: Start reads Scan to start, the label of another press is refused,
// the press's own label confirms and starts; Scan to close, then Done. A second work order is
// started and closed by a phone that knows nothing of scans (an old build, emulated): the card reads
// «Done without scan», Reports grows the Done without scan column, `work-orders.csv` says `no`; the
// manager confirms it by hand with a reason → «Close confirmed by hand», `manual` in the export.

import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, PHONE, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import { patch, workOrder } from "./sync/world.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("SCN", SMOKE_URL, SMOKE_ADMIN_FILE);

/** The camera stub: a detector that reads `window.__lkupScanText`, a blank stream for the video. */
async function stubCamera(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const w = window as unknown as { __lkupScanText: string | null; BarcodeDetector: unknown };
    w.__lkupScanText = null;
    class StubDetector {
      async detect(): Promise<Array<{ rawValue: string }>> {
        const text = w.__lkupScanText;
        return text ? [{ rawValue: text }] : [];
      }
    }
    Object.defineProperty(window, "BarcodeDetector", {
      value: StubDetector,
      configurable: true,
      writable: true,
    });
    if (navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        canvas.getContext("2d")?.fillRect(0, 0, 16, 16);
        return canvas.captureStream(4);
      };
    }
  });
}

/** Holds a label in front of the stub camera. */
async function show(page: Page, text: string): Promise<void> {
  await page.evaluate((t) => {
    (window as unknown as { __lkupScanText: string | null }).__lkupScanText = t;
  }, text);
}

function label(id: string, instance: string): string {
  return `https://qr.linekeeper.net/a/${id}?s=${instance}`;
}

/**
 * The `scan` cell of a work order's line in `work-orders.csv`, by the header's position (contracts
 * §97.3 put `parent` between `scan` and `id`).
 */
async function scanCell(page: Page, workOrderId: string): Promise<string | undefined> {
  const token = await page.evaluate(() => localStorage.getItem("lkup.session_token"));
  const res = await page.request.get("/api/export/work-orders.csv", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  const lines = (await res.text()).split("\r\n");
  const header = (lines[0] ?? "").replace(/^﻿/, "").split(",");
  const column = header.indexOf("scan");
  expect(column).toBeGreaterThan(0);
  expect(header.indexOf("parent")).toBe(column + 1);
  // counted from the end: a title before it may hold a quoted comma (the id is no longer the
  // last cell — contracts §122.13 put `gl_code` after it)
  const fromEnd = (cells: string[], name: string) =>
    cells[cells.length - (header.length - header.indexOf(name))];
  const line = lines.find((l) => fromEnd(l.split(","), "id") === workOrderId);
  return fromEnd(line?.split(",") ?? [], "scan");
}

test("Scan to start refuses another press, starts on its own label; Scan to close; an old phone's Done without scan is confirmed by hand", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const p = rig();
  const managerId = await createPerson(p, `Manager ${p.tag}`, "manager");
  const techId = await createPerson(p, `Tech ${p.tag}`, "technician");
  const seeder = await nodeFor(p, managerId, `Manager ${p.tag} phone`);
  const presses: string[] = [];
  for (const n of [1, 2]) {
    const op = await seeder.write({
      entity: "asset",
      kind: "create",
      payload: asset(p.site_id, `Press ${n} ${p.tag}`, `${p.tag}-P${n}`),
    });
    presses.push(op.entity_id);
  }
  const [press1, press2] = presses as [string, string];
  const scanned = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: {
      ...workOrder({
        site_id: p.site_id,
        title: `Die change ${p.tag}`,
        asset_id: press1,
        assignee_id: techId,
      }),
      require_scan: "both",
    },
  });
  const unscanned = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: {
      ...workOrder({
        site_id: p.site_id,
        title: `Guard check ${p.tag}`,
        asset_id: press1,
        assignee_id: techId,
      }),
      require_scan: "close",
    },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? []).toEqual([]);

  const tech = await browserFor(browser, p, techId, PHONE);
  const desk = await browserFor(browser, p, managerId);
  try {
    await stubCamera(tech.context);
    const health = await tech.page.request.get("/api/health");
    const { instance_id: instance } = (await health.json()) as { instance_id: string };

    // The technician: Start reads Scan to start.
    await waitForRecord(tech.page, "work_order", scanned.entity_id);
    await tech.page.goto(`/work-orders/${scanned.entity_id}`);
    const bar = tech.page.getByRole("group", { name: "Status actions" });
    const start = bar.getByTestId("wo-scan-start");
    await expect(start).toHaveText("Scan to start");
    await expect(bar.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);

    // Press 2's label: refused, nothing written.
    await show(tech.page, label(press2, instance));
    await start.click();
    const refused = bar.getByTestId("wo-scan-start-error");
    await expect(refused).toContainText("This is the label of another asset. Scan the label of");
    await expect(refused).toContainText(`Press 1 ${p.tag}`);
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Open");

    // Press 1's label: confirmed and started.
    await show(tech.page, label(press1, instance));
    await start.click();
    await expect(tech.page.getByTestId("wo-status")).toHaveText("In progress");
    const fact = tech.page.getByTestId("wo-scan-fact");
    await expect(fact.locator("[data-moment=start]")).toHaveAttribute("data-state", "scan");

    // Scan to close → the Done sheet → Done.
    const close = bar.getByTestId("wo-scan-close");
    await expect(close).toHaveText("Scan to close");
    await close.click();
    await bar.getByRole("button", { name: "Confirm done" }).click();
    await expect(tech.page.getByTestId("wo-status")).toHaveText("Done");
    await expect(fact.locator("[data-moment=close]")).toHaveAttribute("data-state", "scan");
    await waitForConfirmed(tech.page);

    // An old phone starts and closes the second one without any scan (the authority refuses nothing).
    const oldPhone = await nodeFor(p, techId, `Tech ${p.tag} old phone`);
    await oldPhone.syncOnce();
    const id = unscanned.entity_id;
    for (const [from, to] of [
      ["open", "in_progress"],
      ["in_progress", "done"],
    ] as const) {
      await oldPhone.write({
        entity: "work_order",
        entity_id: id,
        kind: "update",
        payload: patch({ status: to }),
      });
      await oldPhone.write({
        entity: "wo_status_transition",
        kind: "append",
        payload: {
          by: oldPhone.person_id,
          at: Date.now(),
          work_order_id: id,
          from_status: from,
          to_status: to,
        },
      });
    }
    expect((await oldPhone.syncOnce()).push?.rejected ?? []).toEqual([]);

    // The manager: «Done without scan» on the card, in Reports and in the export.
    await waitForRecord(desk.page, "work_order", id);
    await desk.page.goto(`/work-orders/${id}`);
    await expect(desk.page.getByTestId("wo-status")).toHaveText("Done", { timeout: 15_000 });
    const deskFact = desk.page.getByTestId("wo-scan-fact");
    const closeMoment = deskFact.locator("[data-moment=close]");
    await expect(closeMoment).toHaveAttribute("data-state", "missing");
    await expect(closeMoment).toContainText("Done without scan");
    expect(await scanCell(desk.page, id)).toBe("no");
    expect(await scanCell(desk.page, scanned.entity_id)).toBe("yes");
    await desk.page.goto("/reports");
    await expect(
      desk.page.getByRole("columnheader", { name: "Done without scan" }).first(),
    ).toBeVisible({ timeout: 15_000 });

    // Confirm without scan…, with a reason.
    await desk.page.goto(`/work-orders/${id}`);
    await closeMoment.getByTestId("scan-by-hand-close").click();
    await deskFact.getByTestId("scan-by-hand-reason").fill("Label torn off");
    await deskFact.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(closeMoment).toHaveAttribute("data-state", "manual");
    await expect(closeMoment).toContainText("Close confirmed by hand · Label torn off");
    await waitForConfirmed(desk.page);
    await expect.poll(() => scanCell(desk.page, id), { timeout: 15_000 }).toBe("manual");
  } finally {
    await tech.context.close();
    await desk.context.close();
  }
});
