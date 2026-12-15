// The technician's first task (plan 4.1, 5.8; contracts §19): a work order assigned to the
// signed-in person is pushed as a signed op by an emulated node of the smoke admin (the same
// person the browser signs in as), shows up on /work-orders under Mine, opens as the long page,
// is started and finished from the sticky action bar, and the server holds `done` plus the two
// `wo_status_transition` rows afterwards. A 390 px variant checks the bar sits above the tab bar
// without scrolling, and that a section tab (contracts §184.2) brings its section into view under
// the tabs, which stay stuck under the rail.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { EmulatedNode } from "./sync/node.ts";
import { type SavedNode, Stand } from "./sync/stand.ts";

interface Seeded {
  stand: Stand;
  node: EmulatedNode;
  id: string;
  title: string;
}

/**
 * The smoke admin's emulated node (`SMOKE_ADMIN_FILE`, paired by smoke.setup.ts) creates a work
 * order on the seeded site, assigned to that same person, and syncs it to the server.
 */
async function seedWorkOrder(baseURL: string | undefined, title: string): Promise<Seeded> {
  const saved = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const stand = await Stand.open(baseURL);
  const node = await EmulatedNode.resume(stand, saved, "e2e smoke admin");
  await node.syncOnce(); // bootstrap: the epoch and the seeded site
  const siteId =
    saved.site_ids[0] ??
    node.client.replica
      .states()
      .find((s) => s.entity === "site" && s.cls === "editable" && s.fields.deleted_at == null)
      ?.entity_id;
  if (!siteId) throw new Error("the smoke admin has no site to create a work order on");
  const op = await node.write({
    entity: "work_order",
    kind: "create",
    payload: {
      site_id: siteId,
      title,
      description: "Belt slips under load on line 2. Check tension and the drive pulley.",
      status: "open",
      priority: "high",
      assignee_id: saved.person_id,
    },
  });
  const out = await node.syncOnce();
  expect(out.push?.rejected ?? [], "work_order create accepted").toEqual([]);
  return { stand, node, id: op.entity_id, title };
}

/** `[from, to]` of the confirmed transition rows of one work order, oldest first. */
function transitionsOf(node: EmulatedNode, workOrderId: string): Array<[unknown, unknown]> {
  return node.client.replica
    .states()
    .filter(
      (s) =>
        s.entity === "wo_status_transition" &&
        s.cls === "row" &&
        s.fields.work_order_id === workOrderId,
    )
    .sort((a, b) => Number(a.fields.at) - Number(b.fields.at))
    .map((s) => [s.fields.from_status, s.fields.to_status]);
}

async function openWorkOrder(page: Page, seeded: Seeded): Promise<void> {
  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });
  // Mine first: the smoke admin is the assignee.
  await expect(page.getByRole("button", { name: "Mine" })).toHaveAttribute("aria-pressed", "true");
  const table = page.getByRole("table", { name: "Work orders" });
  const row = table.getByRole("row").filter({ hasText: seeded.title });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(/WO-\d+/);
  await expect(row).toContainText("Open");
  await expect(row).toContainText("High");
  await row.getByRole("link", { name: seeded.title }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${seeded.id}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(seeded.title);
  await expect(page.getByTestId("wo-status")).toHaveText("Open");
}

// Both tests push as the smoke admin's node: one at a time, so the server never sees two pushes
// from the same node identity at once.
test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  serverOnly();
});

test("a work order assigned to me: Mine on the list, Start then Done on its page, done on the server with two transitions", async ({
  page,
  baseURL,
}) => {
  const seeded = await seedWorkOrder(baseURL, `Conveyor belt slipping ${Date.now().toString(36)}`);
  try {
    await signIn(page);
    await openWorkOrder(page, seeded);

    const bar = page.getByTestId("wo-actions");
    await expect(bar.getByRole("button")).toHaveText(["Start"]);
    await bar.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.getByTestId("wo-status")).toHaveText("In progress");
    // from in_progress: on_hold, done, open — Close only comes after Done (WO_TRANSITIONS)
    await expect(bar.getByRole("button")).toHaveText(["Hold", "Done", "Reopen"]);
    await expect(page.getByTestId("wo-timeline").getByRole("listitem")).toHaveCount(1);

    // Done opens the sheet (contracts §20); cause and action are optional
    await bar.getByRole("button", { name: "Done" }).click();
    await bar.getByTestId("wo-done").getByRole("button", { name: "Confirm done" }).click();
    await expect(page.getByTestId("wo-status")).toHaveText("Done");
    await expect(page.getByTestId("wo-timeline").getByRole("listitem")).toHaveCount(2);
    await expect(page.getByTestId("wo-timeline").getByRole("listitem").last()).toContainText(
      "In progress → Done",
    );

    // The server's truth, through the emulated node's pull: done, closed by me, two transitions.
    // The browser pushes the update and the append in two rounds, so poll on both together.
    await expect
      .poll(
        async () => {
          await seeded.node.syncOnce();
          const status = seeded.node.get("work_order", seeded.id)?.fields.status;
          return `${String(status)}/${transitionsOf(seeded.node, seeded.id).length}`;
        },
        { timeout: 15_000 },
      )
      .toBe("done/2");
    const wo = seeded.node.get("work_order", seeded.id);
    expect(wo?.fields.closed_by).toBe(seeded.node.person_id);
    expect(typeof wo?.fields.closed_at).toBe("number");
    expect(transitionsOf(seeded.node, seeded.id)).toEqual([
      ["open", "in_progress"],
      ["in_progress", "done"],
    ]);

    // A fresh load reads the same from the local replica.
    await page.reload();
    await expect(page.getByTestId("wo-status")).toHaveText("Done", { timeout: 20_000 });
    await expect(bar.getByRole("button")).toHaveText(["Close", "Reopen"]);
  } finally {
    await seeded.stand.close();
  }
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("390 px: the action bar is visible above the tab bar without scrolling", async ({
    page,
    baseURL,
  }) => {
    const seeded = await seedWorkOrder(baseURL, `Press stuck ${Date.now().toString(36)}`);
    try {
      await signIn(page);
      await openWorkOrder(page, seeded);
      const bar = page.getByTestId("wo-actions");
      await expect(bar).toBeInViewport({ ratio: 1 });
      await expect(bar.getByRole("button", { name: "Start", exact: true })).toBeInViewport({
        ratio: 1,
      });
      const tabs = page.getByRole("navigation", { name: "Main navigation" });
      const barBox = await bar.boundingBox();
      const tabsBox = await tabs.boundingBox();
      expect(barBox).not.toBeNull();
      expect(tabsBox).not.toBeNull();
      // Above the fixed bottom tab bar, and nothing scrolled sideways.
      expect((barBox?.y ?? 0) + (barBox?.height ?? 0)).toBeLessThanOrEqual((tabsBox?.y ?? 0) + 1);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    } finally {
      await seeded.stand.close();
    }
  });

  test("390 px: the Timeline tab brings its section into view under the tabs (contracts §184.2)", async ({
    page,
    baseURL,
  }) => {
    const seeded = await seedWorkOrder(baseURL, `Guard sensor ${Date.now().toString(36)}`);
    try {
      await signIn(page);
      await openWorkOrder(page, seeded);
      const tabs = page.getByTestId("wo-tabs");
      await expect(tabs).toBeVisible();
      await expect(page.getByTestId("wo-tab-overview")).toHaveAttribute("aria-current", "true");
      await page.getByTestId("wo-tab-timeline").click();
      const title = page.locator("#wo-timeline-title");
      await expect(title).toBeInViewport({ ratio: 1 });
      // The scroll glides: wait for the heading to settle below the row, which stays stuck.
      await expect
        .poll(
          async () => {
            const [row, heading] = await Promise.all([tabs.boundingBox(), title.boundingBox()]);
            return (heading?.y ?? 0) - ((row?.y ?? 0) + (row?.height ?? 0));
          },
          { timeout: 5000 },
        )
        .toBeGreaterThanOrEqual(-1);
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await expect(page.getByTestId("wo-tab-timeline")).toHaveAttribute("aria-current", "true");
      await expect(page.getByTestId("wo-tab-overview")).not.toHaveAttribute("aria-current", "true");
    } finally {
      await seeded.stand.close();
    }
  });
});
