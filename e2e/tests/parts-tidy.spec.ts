// Parts tidy-up (plan 6.1 П2; contracts §94) as the smoke admin against the real server: a delivery
// received in packs (2 packs of 10 at $25.00 a pack → 20 pc at $2.50, the note says so); two copies
// of one bearing merged with Merge duplicates… — the stock adds up, the duplicate's page leads to
// the kept part and the server holds the merge (the duplicate removed, merged into the kept part,
// its stock 0 by a pair of adjustments, the kept part 25 — in the admin's parts.csv); an org-wide part's own limits at the
// site (Stock by site → Limits…) turn its lamp red with Reorder up to the site's maximum, in the
// part page and in the parts list filtered to the site.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

function adminToken(): string {
  return (JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode).token;
}

function idFromUrl(page: Page): string {
  const m = /\/parts\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(new URL(page.url()).pathname);
  if (!m?.[1]) throw new Error(`no /parts/<id> in ${page.url()}`);
  return m[1];
}

/** A new part through the form; `shared` picks «All sites». Returns its id. */
async function newPart(
  page: Page,
  name: string,
  opts: { cost?: string; shared?: boolean; min?: string; max?: string } = {},
): Promise<string> {
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(name);
  if (opts.cost) await form.getByLabel(/^Unit cost/).fill(opts.cost);
  if (opts.min) await form.getByLabel(/^Minimum/).fill(opts.min);
  if (opts.max) await form.getByLabel(/^Maximum/).fill(opts.max);
  if (opts.shared) await form.getByTestId("part-site").selectOption({ label: "All sites" });
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(page.getByTestId("part-code")).toHaveText(/^P-\d{4,}$/, { timeout: 30_000 });
  return idFromUrl(page);
}

async function receive(page: Page, qty: string): Promise<void> {
  await page.getByTestId("part-receive").click();
  const sheet = page.getByTestId("receive-sheet");
  await sheet.getByLabel(/^Quantity/).fill(qty);
  await sheet.getByRole("button", { name: "Receive" }).click();
  await expect(sheet).toHaveCount(0);
}

/** The server's parts.csv with removed parts: id → [stock, deleted_at] (the admin's export). */
async function serverParts(page: Page): Promise<Map<string, [string, string]>> {
  const res = await page.request.get("/api/export/parts.csv?deleted=1", {
    headers: { Authorization: `Bearer ${adminToken()}` },
  });
  expect(res.status(), "GET /api/export/parts.csv").toBe(200);
  const [head, ...lines] = (await res.text()).trim().split(/\r?\n/);
  const cols = (head ?? "").split(",");
  const at = (name: string) => cols.indexOf(name);
  const out = new Map<string, [string, string]>();
  for (const line of lines) {
    // this run's names carry no comma or quote: a plain split is enough
    const cells = line.split(",");
    out.set(cells[at("id")] ?? "", [cells[at("stock")] ?? "", cells[at("deleted_at")] ?? ""]);
  }
  return out;
}

test("a delivery in packs, then Merge duplicates…: the stock adds up and the duplicate leads to the kept part", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const kept = await newPart(page, `Bearing 6204 ${RUN}`, { cost: "2.5" });
  await receive(page, "5");
  await expect(page.getByTestId("part-stock")).toContainText("5 pc");

  // The duplicate: 2 packs of 10 at $25.00 a pack
  const dup = await newPart(page, `Brg 6204-2RS ${RUN}`, { cost: "3" });
  await page.getByTestId("part-receive").click();
  const sheet = page.getByTestId("receive-sheet");
  await sheet.getByTestId("receive-pack").fill("10");
  await sheet.getByLabel(/^Packs/).fill("2");
  await sheet.getByLabel(/^Price per pack/).fill("25");
  await expect(page.getByTestId("movement-preview")).toContainText("Receives 20 pc");
  await sheet.getByRole("button", { name: "Receive" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("part-stock")).toContainText("20 pc");
  const moved = page.getByTestId("part-movements").getByTestId("movement").first();
  await expect(moved).toContainText("2 packs of 10 pc");

  // Merge it into the first one
  await page.goto(`/parts/${kept}`);
  await page.getByTestId("part-merge").click();
  const merge = page.getByTestId("merge-sheet");
  await merge.getByTestId("merge-search").fill(`2RS ${RUN}`);
  await merge
    .locator(`[data-testid="merge-candidate"][data-part="${dup}"]`)
    .getByRole("button")
    .click();
  await expect(merge.getByTestId("merge-stock")).toHaveCount(1);
  await expect(merge.getByTestId("merge-stock-after")).toHaveText("25 pc");
  await merge.getByTestId("merge-confirm").click();
  await expect(merge).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("part-stock").first()).toContainText("25 pc");
  await expect(page.getByTestId("part-merged-item")).toHaveCount(1);

  // The duplicate's page says where it went
  await page.goto(`/parts/${dup}`);
  await expect(page.getByTestId("part-merged-into")).toHaveAttribute("href", `/parts/${kept}`, {
    timeout: 30_000,
  });

  // The server holds the merge: the duplicate removed with stock 0, the kept part 25
  await expect
    .poll(
      async () => {
        const rows = await serverParts(page);
        const d = rows.get(dup);
        return [rows.get(kept)?.[0], d?.[0], (d?.[1] ?? "") !== ""];
      },
      { timeout: 30_000 },
    )
    .toEqual(["25", "0", true]);
});

test("an org-wide part's own limits at the site: the lamp, Reorder and the list at the site read them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = await newPart(page, `V-belt A42 ${RUN}`, { shared: true, min: "2", max: "6" });
  await expect(page.getByTestId("part-org-wide")).toHaveText("All sites");
  await receive(page, "4");
  const line = page.getByTestId("part-sites").getByTestId("part-site").first();
  await expect(line.getByTestId("part-stock")).toHaveAttribute("data-level", "ok", {
    timeout: 30_000,
  });
  const siteId = (await line.getAttribute("data-site")) ?? "";
  await line.getByTestId("part-site-limits").click();
  const limits = page.getByTestId("site-limits-sheet");
  await limits.getByLabel(/^Minimum/).fill("5");
  await limits.getByLabel(/^Maximum/).fill("12");
  await limits.getByRole("button", { name: "Save" }).click();
  await expect(line.getByTestId("part-site-own")).toBeVisible({ timeout: 30_000 });
  await expect(line.getByTestId("part-stock")).toHaveAttribute("data-level", "stop");
  await expect(line.getByTestId("part-site-reorder")).toHaveText("Reorder 8 pc");

  // The list at the site reads the site's limits
  await page.goto(`/parts?site=${siteId}&q=${encodeURIComponent(`A42 ${RUN}`)}`);
  const row = page
    .getByRole("table", { name: "Parts" })
    .getByRole("row")
    .filter({
      has: page.getByRole("link", { name: `V-belt A42 ${RUN}` }),
    });
  await expect(row.getByTestId("part-stock")).toHaveAttribute("data-level", "stop", {
    timeout: 30_000,
  });
  await expect(row.getByTestId("part-row-reorder")).toHaveText("8 pc");
  expect(id).toBeTruthy();
});
