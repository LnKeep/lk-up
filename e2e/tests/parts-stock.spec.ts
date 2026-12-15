// Parts: maximum, stale stock and fuzzy search (contracts §72) as the smoke admin against the real
// server: a part with minimum 10 and maximum 50 made in the form, a receipt of 4 → Reorder 46, a
// receipt of 60 → «Over max»; a part whose only receipt is 200 days old (written by the smoke
// admin's emulated node, which may date a movement) is listed by Stock: Not moved for 180 days and
// the fresh one is not; the parts list and /search find «berring» and «6204 2rs»; the server's
// `GET /api/parts/search` answers the same typo with its FTS5 index.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { EmulatedNode } from "./sync/node.ts";
import { type SavedNode, Stand } from "./sync/stand.ts";

// One run writes everything under this tag, so the checks never meet another run's data.
const RUN = Date.now().toString(36).toUpperCase();
const DAY = 24 * 60 * 60 * 1000;

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

/** The parts list filtered to this run's parts (and more, by the URL's own query). */
async function partsList(page: Page, query: string): Promise<string[]> {
  await page.goto(`/parts?${query}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Parts", { timeout: 20_000 });
  const table = page.getByRole("table", { name: "Parts" });
  await expect(table).toBeVisible();
  return table.getByRole("link").allTextContents();
}

test("a part with min 10 and max 50: Reorder 46 at 4 on hand, «Over max» after a receipt of 60", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/parts/new");
  const form = page.getByTestId("part-form");
  await form.getByLabel(/^Name/).fill(`V-belt A42 ${RUN}`);
  await form.getByLabel(/^Minimum/).fill("10");
  await form.getByLabel(/^Maximum/).fill("5");
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(form.getByText("The maximum is below the minimum.")).toBeVisible();
  await form.getByLabel(/^Maximum/).fill("50");
  await form.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(/\/parts\/[0-9A-Z]{26}$/);
  await expect(page.getByTestId("part-max")).toHaveText("50 pc");
  await expect(page.getByTestId("part-reorder")).toHaveText("Reorder 50 pc");

  const receive = async (qty: string) => {
    await page.getByTestId("part-receive").click();
    const sheet = page.getByTestId("receive-sheet");
    await sheet.getByLabel(/^Quantity/).fill(qty);
    await sheet.getByRole("button", { name: "Receive" }).click();
    await expect(sheet).toHaveCount(0);
  };
  await receive("4");
  await expect(page.getByTestId("part-reorder")).toHaveText("Reorder 46 pc");
  await expect(page.getByTestId("part-over-max")).toHaveCount(0);
  await receive("60");
  await expect(page.getByTestId("part-over-max")).toHaveText("Over max");
  await expect(page.getByTestId("part-reorder")).toHaveCount(0);

  // the list: Over maximum lists it, with its maximum
  const names = await partsList(page, `stock=over&q=${RUN}`);
  expect(names).toEqual([`V-belt A42 ${RUN}`]);
  const row = page.getByRole("table", { name: "Parts" }).getByRole("row").filter({ hasText: RUN });
  await expect(row.getByTestId("part-over-max")).toBeVisible();
});

test("stale stock, the fuzzy search on the device and on the server", async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  // The smoke admin's emulated node: two parts and their receipts, one 200 days ago.
  const saved = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const stand = await Stand.open(baseURL);
  const node = await EmulatedNode.resume(stand, saved, "e2e parts-stock");
  try {
    await node.syncOnce();
    const states = node.client.replica.states();
    const siteId =
      saved.site_ids[0] ??
      states.find((s) => s.entity === "site" && s.cls === "editable")?.entity_id;
    const room = states.find(
      (s) =>
        s.entity === "storeroom" &&
        s.cls === "editable" &&
        s.fields.site_id === siteId &&
        s.fields.deleted_at == null,
    )?.entity_id;
    expect(siteId, "the smoke site").toBeTruthy();
    expect(room, "the site's storeroom").toBeTruthy();
    const part = async (name: string, mpn: string) =>
      (
        await node.write({
          entity: "part",
          kind: "create",
          payload: {
            site_id: siteId,
            name,
            manufacturer: "SKF",
            manufacturer_part_no: mpn,
            unit: "pc",
            unit_cost: 12.5,
          },
        })
      ).entity_id;
    const old = await part(`Ball bearing 6204-2RS ${RUN}`, `6204-2RSH-${RUN}`);
    const fresh = await part(`Shaft seal ${RUN}`, `BAUM-${RUN}`);
    const now = Date.now();
    for (const [partId, at] of [
      [old, now - 200 * DAY],
      [fresh, now - 2 * DAY],
    ] as const) {
      await node.write({
        entity: "inventory_movement",
        kind: "append",
        payload: {
          site_id: siteId,
          part_id: partId,
          storeroom_id: room,
          delta: 5,
          reason: "receipt",
          unit_cost_at: 12.5,
          note: "Opening stock",
          at,
          by: saved.person_id,
        },
      });
    }
    const out = await node.syncOnce();
    expect(out.push?.rejected ?? [], "parts and receipts accepted").toEqual([]);

    // Stock: Not moved for 180 days — the old receipt only; its last movement is 200 days ago
    await expect
      .poll(async () => partsList(page, `stock=stale-180&q=${RUN}`), { timeout: 30_000 })
      .toEqual([`Ball bearing 6204-2RS ${RUN}`]);
    expect(await partsList(page, `stock=stale-365&q=${RUN}`)).toEqual([]);
    // the quick filter button sets the same
    await page.goto(`/parts?q=${RUN}`);
    await page.getByTestId("parts-stale").click();
    await expect(page).toHaveURL(/stock=stale-180/);

    // the parts list: a typo and a code without its dash (the run's tag keeps other runs out)
    expect(await partsList(page, `q=${encodeURIComponent(`berring ${RUN}`)}`)).toEqual([
      `Ball bearing 6204-2RS ${RUN}`,
    ]);
    expect(await partsList(page, `q=${encodeURIComponent(`6204 2rs ${RUN}`)}`)).toEqual([
      `Ball bearing 6204-2RS ${RUN}`,
    ]);
    // /search on the device: the Parts group, «bearing» marked for «berring»
    await page.goto(`/search?q=${encodeURIComponent(`berring ${RUN}`)}`);
    const group = page.getByTestId("search-parts");
    await expect(group).toContainText(`Ball bearing 6204-2RS ${RUN}`);
    await expect(group.locator("mark").first()).toHaveText("bearing");
    await page.goto(`/search?q=${encodeURIComponent("6204 2rs")}`);
    await expect(page.getByTestId("search-parts")).toContainText(`Ball bearing 6204-2RS ${RUN}`, {
      timeout: 20_000,
    });

    // the server's FTS5 index answers the same typo (contracts §72.5)
    const r = await stand.call<{ engine: string; results: Array<{ id: string }> }>(
      "GET",
      `/api/parts/search?q=${encodeURIComponent(`berring ${RUN}`)}&limit=5`,
      { token: saved.token },
    );
    expect(r.status).toBe(200);
    expect(r.body?.engine).toBe("fts5");
    expect(r.body?.results.map((h) => h.id)).toContain(old);
  } finally {
    await stand.close();
  }
});
