// The machine Case PDF (contracts §155) against the real server, in the smoke project with people
// of its own. A manager's phone seeds a machine with a breakdown of four hours, a corrective work
// order fixed three days ago (a problem code, 1:30 of labour at 40 an hour and another cost of 25).
// An administrator opens Settings → Document theme, sets the cost of a downtime hour and, on the
// machine's page, presses **Case PDF**: a `%PDF-` file named `lkup-case-<code>-….pdf` downloads and
// carries the stops, the maintenance cost and — because the rate is set — the cost of the downtime.
// Clearing the rate on the same screen takes that line out of the next file.

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { asset, browserFor, createPerson, nodeFor, statesOf, usePilot } from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { waitForConfirmed, waitForRecord } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("CAS", SMOKE_URL, SMOKE_ADMIN_FILE);
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** The lines a Helvetica PDF draws: every `<hex> Tj` of every deflated stream, as WinAnsi. */
function pdfLines(bytes: Buffer): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const marker = bytes.indexOf("stream", at, "latin1");
    if (marker < 0) break;
    let begin = marker + 6;
    if (bytes[begin] === 0x0d) begin += 1;
    if (bytes[begin] === 0x0a) begin += 1;
    const end = bytes.indexOf("endstream", begin, "latin1");
    if (end < 0) break;
    at = end + 9;
    let text: string;
    try {
      text = inflateSync(bytes.subarray(begin, end)).toString("latin1");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
      out.push(new TextDecoder("windows-1252").decode(Buffer.from(m[1] ?? "", "hex")));
    }
  }
  return out;
}

test("an administrator sets the cost of a downtime hour and downloads a machine's Case PDF with it; clearing it takes the line out", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const managerId = await createPerson(p, `Case manager ${p.tag}`, "manager");
  const adminId = await createPerson(p, `Case admin ${p.tag}`, "admin");
  const seeder = await nodeFor(p, managerId, `Case manager ${p.tag} phone`);

  const code = `${p.tag}-M`;
  const machine = await seeder.write({
    entity: "asset",
    kind: "create",
    payload: asset(p.site_id, `Capper ${p.tag}`, code, { kind: "machine" }),
  });
  await seeder.write({
    entity: "downtime_event",
    kind: "create",
    payload: {
      site_id: p.site_id,
      asset_id: machine.entity_id,
      started_at: Date.now() - 2 * DAY,
      ended_at: Date.now() - 2 * DAY + 4 * HOUR,
      reason: "breakdown",
      reported_by: managerId,
    },
  });
  const problem = await seeder.write({
    entity: "failure_code",
    kind: "create",
    payload: { kind: "problem", code: `BRD${p.tag}`.slice(0, 20), name: "Breakdown", active: true },
  });
  const wo = await seeder.write({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: p.site_id,
      title: `Capper jam ${p.tag}`,
      status: "open",
      priority: "medium",
      type: "corrective",
      asset_id: machine.entity_id,
      problem_code_id: problem.entity_id,
    },
  });
  await seeder.write({
    entity: "work_order",
    entity_id: wo.entity_id,
    kind: "update",
    payload: { status: "in_progress" },
  });
  await seeder.write({
    entity: "labor_entry",
    kind: "append",
    payload: {
      site_id: p.site_id,
      work_order_id: wo.entity_id,
      person_id: managerId,
      minutes: 90,
      rate_at: 40,
      worked_on: Date.now() - 3 * DAY,
    },
  });
  await seeder.write({
    entity: "additional_cost",
    kind: "append",
    payload: {
      site_id: p.site_id,
      work_order_id: wo.entity_id,
      amount: 25,
      label: `Crane ${p.tag}`,
    },
  });
  await seeder.write({
    entity: "work_order",
    entity_id: wo.entity_id,
    kind: "update",
    payload: { status: "done", closed_at: Date.now() - 3 * DAY },
  });
  expect((await seeder.syncOnce()).push?.rejected ?? [], "the setup was refused").toEqual([]);
  expect(
    (await statesOf(seeder)).some((r) => r.entity === "asset" && r.entity_id === machine.entity_id),
  ).toBe(true);

  const admin = await browserFor(browser, p, adminId);
  try {
    const page = admin.page;
    const download = async (): Promise<{ name: string; bytes: Buffer }> => {
      const started = page.waitForEvent("download");
      await page.getByTestId("case-pdf").click();
      const file = await started;
      return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
    };

    // Settings → Document theme → Machine case sheet: the cost of a downtime hour
    await page.goto("/settings/documents");
    const box = page.getByTestId("case-cost");
    await expect(box).toBeVisible({ timeout: 20_000 });
    await box.fill("100");
    await page.getByTestId("case-cost-save").click();
    await waitForConfirmed(page);
    await expect(page.getByTestId("case-cost-save")).toBeDisabled();

    // the machine's page: Case PDF
    await page.goto(`/assets/${machine.entity_id}`);
    await waitForRecord(page, "asset", machine.entity_id);
    await expect(page.getByTestId("case-pdf-block")).toBeVisible({ timeout: 20_000 });
    const withRate = await download();
    expect(withRate.name).toMatch(
      new RegExp(`^lkup-case-${code}-\\d{4}-\\d\\d-\\d\\d-\\d{4}-\\d\\d-\\d\\d\\.pdf$`),
    );
    expect(withRate.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const lines = pdfLines(withRate.bytes);
    expect(lines).toContain(code);
    expect(lines).toContain("Maintenance cost");
    expect(lines.some((l) => l.includes("85.00"))).toBe(true);
    expect(lines).toContain("Cost of downtime");
    expect(lines.some((l) => l.startsWith("4 h of breakdown ×") && l.includes("100.00"))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes("400.00"))).toBe(true);
    await expect(page.getByTestId("case-pdf-note")).toHaveCount(0);

    // an empty box takes the line out of the next file
    await page.goto("/settings/documents");
    await expect(page.getByTestId("case-cost")).toHaveValue("100.00", { timeout: 20_000 });
    await page.getByTestId("case-cost").fill("");
    await page.getByTestId("case-cost-save").click();
    await waitForConfirmed(page);
    await page.goto(`/assets/${machine.entity_id}`);
    await expect(page.getByTestId("case-pdf-block")).toBeVisible({ timeout: 20_000 });
    const without = await download();
    expect(without.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const bare = pdfLines(without.bytes);
    expect(bare).toContain("Maintenance cost");
    expect(bare).not.toContain("Cost of downtime");
  } finally {
    await admin.context.close();
  }
});
