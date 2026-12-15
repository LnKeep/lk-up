// Reservations of parts for a work order (plan 6.1 П3; contracts §105), against the real server:
// the smoke admin makes a part with 10 on hand, minimum 4, maximum 10, and a work order; Reserve a
// part… holds 7 — the part page shows Available 3, Reorder 7 (on available, while on-hand 10 is
// above the minimum) and the work order under Reserved by work order; Issue 2 from the reserved
// line → on hand 8, held 5, available 3; Done releases the rest without a write — available is
// on-hand again and Reorder is gone, the line reads «Released».

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { waitForConfirmed } from "./sync/browser.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

function idFromUrl(page: Page, prefix: string): string {
  const m = new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`).exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /${prefix}/<id> in ${page.url()}`);
  return m[1];
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  // The sync hooks (`waitForConfirmed`) for this signed-in browser, as `openBrowser` sets them.
  await page.context().addInitScript(() => {
    localStorage.setItem("lkup.test_hooks", "1");
  });
  await signIn(page);
});

test("a work order reserves 7 of 10: available 3 and Reorder 7 on the part page; Issue 2 consumes the reservation; Done releases the rest", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // The part: 10 on hand, minimum 4, maximum 10.
  const name = `Bearing ${RUN}`;
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel(/^Minimum/).fill("4");
  await form.getByLabel(/^Maximum/).fill("10");
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const partId = idFromUrl(page, "parts");
  await expect(page.getByTestId("part-code")).toHaveText(/^P-\d{4,}$/, { timeout: 30_000 });
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("10");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText("10 pc");
  await expect(page.getByTestId("part-reorder")).toHaveCount(0);

  // The work order, and Reserve a part… 7 of it.
  const title = `Gearbox ${RUN}`;
  await page.goto("/work-orders/new");
  const woForm = page.getByRole("form", { name: "Work order" });
  await woForm.getByLabel("Title").fill(title);
  await woForm.getByRole("button", { name: "Create work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/[0-9A-HJKMNP-TV-Z]{26}$/);
  const woId = idFromUrl(page, "work-orders");
  const parts = page.getByTestId("wo-parts");
  await parts.getByTestId("wo-parts-reserve").click();
  const sheet = parts.getByTestId("use-part-sheet");
  await sheet.getByTestId("use-part-search").fill(name);
  await sheet
    .getByTestId("use-part-pick")
    .filter({ hasText: name })
    .getByRole("button", { name: "Reserve" })
    .click();
  const reserveForm = parts.getByTestId("reserve-form");
  await expect(reserveForm.getByTestId("reserve-stock")).toContainText(
    "On hand 10 pc · available 10 pc",
  );
  await reserveForm.getByTestId("reserve-qty").fill("7");
  await reserveForm.getByTestId("reserve-confirm").click();
  const line = parts.getByTestId("wo-reserved-line").filter({ hasText: name });
  await expect(line.getByTestId("wo-reserved-held")).toHaveAttribute("data-held", "7");
  await waitForConfirmed(page);

  // The part page: available 3, Reorder 7 (10 − 3), the work order under Reserved by work order.
  await page.goto(`/parts/${partId}`);
  await expect(page.getByTestId("part-available")).toHaveText("Available 3 pc · reserved 7 pc", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("part-reorder")).toContainText("Reorder 7 pc");
  const reserved = page.getByTestId("part-reserved-line");
  await expect(reserved).toHaveCount(1);
  await expect(reserved).toHaveAttribute("data-wo", woId);
  await expect(reserved).toContainText(title);
  await expect(reserved.getByTestId("part-reserved-held")).toHaveText("7 pc");
  // The parts list's Reorder reads available too.
  await page.goto(`/parts?q=${encodeURIComponent(name)}`);
  await expect(
    page.getByRole("row").filter({ hasText: name }).getByTestId("part-row-reorder"),
  ).toHaveText("7 pc", { timeout: 20_000 });

  // Issue 2 from the reserved line: on hand 8, held 5, available still 3.
  await page.goto(`/work-orders/${woId}`);
  await line.getByTestId("wo-reserved-change").click();
  const change = line.getByTestId("reserve-form");
  await expect(change.getByTestId("reserve-qty")).toHaveValue("7");
  await change.getByTestId("reserve-qty").fill("2");
  await change.getByTestId("reserve-confirm").click();
  await expect(line.getByTestId("wo-reserved-held")).toHaveAttribute("data-held", "2");
  await line.getByTestId("wo-reserved-issue").click();
  await expect(parts.getByTestId("wo-parts-line")).toHaveCount(1);
  await expect(line.getByTestId("wo-reserved-held")).toHaveAttribute("data-held", "0");
  await line.getByTestId("wo-reserved-change").click();
  await line.getByTestId("reserve-qty").fill("7");
  await line.getByTestId("reserve-confirm").click();
  await expect(line.getByTestId("wo-reserved-held")).toHaveAttribute("data-held", "5");
  await expect(line).toContainText("Reserved 7 pc · issued 2 pc · held 5 pc");
  await waitForConfirmed(page);
  await page.goto(`/parts/${partId}`);
  await expect(page.getByTestId("part-stock")).toContainText("8 pc", { timeout: 20_000 });
  await expect(page.getByTestId("part-available")).toHaveText("Available 3 pc · reserved 5 pc");

  // Done: the rest is released without a write — available is on-hand, no Reorder.
  await page.goto(`/work-orders/${woId}`);
  const bar = page.getByRole("group", { name: "Status actions" });
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await bar.getByRole("button", { name: "Done" }).click();
  await bar.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(line.getByTestId("wo-reserved-held")).toHaveText("Released");
  await expect(parts.getByTestId("wo-parts-reserve")).toHaveCount(0);
  await waitForConfirmed(page);
  await page.goto(`/parts/${partId}`);
  await expect(page.getByTestId("part-stock")).toContainText("8 pc", { timeout: 20_000 });
  await expect(page.getByTestId("part-available")).toHaveCount(0);
  await expect(page.getByTestId("part-reserved")).toHaveCount(0);
  await expect(page.getByTestId("part-reorder")).toHaveCount(0);
});
