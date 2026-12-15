import { expect, type Page } from "@playwright/test";

/**
 * Opens a row of the machine's page (contracts §183.1): below 900 px every section is a folded row
 * with a head button (`asset-section-<key>-head`); from 900 px there is no head and every body
 * shows, so on a desktop this does nothing. Waits for the row, so it can follow a `goto`.
 */
export async function openRow(page: Page, key: string): Promise<void> {
  await expect(page.getByTestId(`asset-section-${key}`)).toBeAttached({ timeout: 30_000 });
  const head = page.getByTestId(`asset-section-${key}-head`);
  if ((await head.count()) === 0) return;
  if ((await head.getAttribute("aria-expanded")) === "false") await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
}

/**
 * Chooses a row of the page's «⋯» menu (contracts §182.7): the header's own menu from 900 px, the
 * rail's below. `testId` is the row's.
 */
export async function pickFromPageMenu(page: Page, testId: string): Promise<void> {
  await page
    .locator('[data-testid="page-menu"]:visible, [data-testid="rail-menu"]:visible')
    .first()
    .click();
  await page.getByTestId(testId).click();
}
