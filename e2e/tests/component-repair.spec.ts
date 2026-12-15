// A component sent out for repair and brought back (contracts §164) as the smoke admin against the
// real server: a machine with a position and two spare units; the first is installed and then
// replaced by the second, so it is a removed unit. On its page: Send for repair… with a vendor, an RMA
// number and a date → At repair, the note's first line, History headed Sent for repair; Install and
// Replace do not offer it. Back in stock → Spare with the same serial, a Back in stock line in
// History, and Replace on the position offers it again — and takes it.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})`);

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

/** `YYYY-MM-DD` of today + `days` on this machine's calendar. */
function day(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

test("a removed unit goes out for repair with its RMA number and comes back as a spare that Replace offers again", async ({
  page,
}) => {
  test.setTimeout(180_000);

  // A machine with one position.
  await page.goto("/assets/new");
  let form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(`E2E ${RUN} Mixer`);
  await form.getByLabel(/^Kind/).selectOption("machine");
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const machineId = idFrom(page, "assets");

  await page.goto(`/assets/new?parent=${machineId}`);
  form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(`E2E ${RUN} Mixer motor`);
  await form.getByLabel(/^Kind/).selectOption("position");
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const positionId = idFrom(page, "assets");

  // Two spare units.
  const serials = [`R-${RUN}-1`, `R-${RUN}-2`];
  const unitIds: string[] = [];
  for (const serial of serials) {
    await page.goto("/components/new");
    form = page.getByTestId("component-form");
    await form.getByLabel(/^Serial number/).fill(serial);
    await form.getByLabel(/^Name/).fill("Motor 2.2 kW");
    await form.getByRole("button", { name: "Add component" }).click();
    await page.waitForURL(ULID_PATH("components"));
    unitIds.push(idFrom(page, "components"));
  }
  const [firstId = "", secondId = ""] = unitIds;
  const [first = "", second = ""] = serials;

  // Install the first, then replace it with the second: the first is a removed unit.
  await page.goto(`/assets/${positionId}`);
  const block = page.getByTestId("position-component");
  await block.getByTestId("cmp-install").click();
  let sheet = block.getByTestId("cmp-sheet");
  // The spare pool is the server's, shared with components.spec running beside this one: pick the
  // unit by id, never take the first offer.
  await expect(
    sheet.getByLabel("Which component").locator(`option[value="${firstId}"]`),
  ).toHaveCount(1);
  await sheet.getByLabel("Which component").selectOption(firstId);
  await sheet.getByRole("button", { name: "Install" }).click();
  await expect(block.getByTestId("installed-now")).toContainText(first);
  await block.getByTestId("cmp-replace").click();
  sheet = block.getByTestId("cmp-sheet");
  await sheet.getByLabel("Which component").selectOption(secondId);
  await sheet.getByRole("button", { name: "Replace" }).click();
  await expect(block.getByTestId("installed-now")).toContainText(second);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // The removed unit: an installed one would offer nothing, a removed one offers Send for repair…
  await page.goto(`/components/${firstId}`);
  await expect(page.getByTestId("component-status")).toHaveText("Removed");
  await expect(page.getByTestId("cmp-back-in-stock")).toBeVisible();
  await page.getByTestId("cmp-send-repair").click();
  const repair = page.getByTestId("cmp-repair-sheet");
  // the vendor is required
  await repair.getByTestId("cmp-repair-submit").click();
  await expect(repair.getByText("Enter where it was sent.")).toBeVisible();
  await repair.getByLabel(/^Sent to/).fill("Acme Drives");
  await repair.getByLabel(/^RMA number/).fill(`RMA-${RUN}`);
  await repair.getByLabel(/^Expected back/).fill(day(20));
  await repair.getByTestId("cmp-repair-submit").click();
  await expect(page.getByTestId("component-status")).toHaveText("At repair");
  await expect(page.getByTestId("component-position")).toHaveText("At repair, not installed");
  const note = page.getByTestId("component-note");
  await expect(note).toContainText(`Acme Drives · RMA RMA-${RUN} · back by ${day(20)}`);
  await expect(note).toContainText(`Sent for repair ${day(0)}`);
  await expect(page.getByTestId("cmp-send-repair")).toHaveCount(0);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  // History: a line headed Sent for repair, from the server's change log.
  await page.getByTestId("record-history").click();
  const history = page.getByTestId("history-sheet");
  const sent = history.getByTestId("history-line").filter({ hasText: "Sent for repair" });
  await expect(sent).toHaveCount(1, { timeout: 20_000 });
  await expect(sent).toContainText("Status: Removed → At repair");
  await history.getByTestId("history-close").click();

  // Install and Replace do not offer it: the position holds the second unit, so Replace's choice has
  // «New component…» but neither of ours (another spec's spare may be on offer: ours only is checked).
  await page.goto(`/assets/${positionId}`);
  await block.getByTestId("cmp-replace").click();
  const choices = block.getByTestId("cmp-sheet").getByLabel("Which component");
  await expect(choices.locator('option[value="new"]')).toHaveCount(1);
  await expect(choices.locator(`option[value="${firstId}"]`)).toHaveCount(0);
  await expect(choices.locator(`option[value="${secondId}"]`)).toHaveCount(0);

  // Back in stock: a spare again with its own serial.
  await page.goto(`/components/${firstId}`);
  await page.getByTestId("cmp-back-in-stock").click();
  const back = page.getByTestId("cmp-back-sheet");
  await back.getByLabel(/^What was done/).fill("Rebuilt, new bearings");
  await back.getByTestId("cmp-back-submit").click();
  await expect(page.getByTestId("component-status")).toHaveText("Spare");
  await expect(page.getByTestId("component-serial")).toHaveText(first);
  await expect(page.getByTestId("component-note")).toContainText(
    `Back in stock ${day(0)} · Rebuilt, new bearings`,
  );
  await expect(page.getByTestId("component-note")).toContainText("Sent for repair");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await page.getByTestId("record-history").click();
  await expect(
    page
      .getByTestId("history-sheet")
      .getByTestId("history-line")
      .filter({ hasText: "Back in stock" }),
  ).toHaveCount(1, { timeout: 20_000 });
  await page.getByTestId("history-close").click();

  // Replace on the position offers it again, and takes it.
  await page.goto(`/assets/${positionId}`);
  await block.getByTestId("cmp-replace").click();
  sheet = block.getByTestId("cmp-sheet");
  await expect(
    sheet.getByLabel("Which component").locator(`option[value="${firstId}"]`),
  ).toHaveCount(1);
  await sheet.getByLabel("Which component").selectOption(firstId);
  await sheet.getByRole("button", { name: "Replace" }).click();
  await expect(block.getByTestId("installed-now")).toContainText(first);
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
});
