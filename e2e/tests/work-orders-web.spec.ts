// Work orders from the web (plan 4.2; contracts §20), against the real server as the smoke admin:
// "New work order" on the list → the form → one create; the page shows "Number pending" until
// the authority's receipt brings `WO-n`. The edit form sends one update whose payload carries only
// the changed field (read off the `/sync/push` requests). The page's timeline takes a comment, and
// Done's sheet writes cause and action with the status. From 1280 px the page has two columns
// (contracts §184.3): the facts on the left, the timeline with its composer first on the right.

import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";

interface PushedOp {
  op_id: string;
  entity: string;
  entity_id: string;
  kind: string;
  payload: Record<string, unknown>;
}

/** Every op the page pushes to `/sync/push`, deduplicated (the outbox is pushed whole). */
function recordPushes(page: Page): () => PushedOp[] {
  const seen = new Map<string, PushedOp>();
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/sync/push")) return;
    const body = request.postDataJSON() as { ops?: PushedOp[] } | null;
    for (const op of body?.ops ?? []) if (!seen.has(op.op_id)) seen.set(op.op_id, op);
  });
  return () => [...seen.values()];
}

/** Payload keys without the op metadata (`_base`) and the stamp every update carries. */
function fieldsOf(op: PushedOp): string[] {
  return Object.keys(op.payload)
    .filter((k) => !k.startsWith("_") && k !== "updated_at")
    .sort();
}

async function createFromTheList(page: Page, title: string): Promise<string> {
  await page.goto("/work-orders");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Work orders", {
    timeout: 20_000,
  });
  await page.getByRole("link", { name: "New work order" }).click();
  await expect(page).toHaveURL(/\/work-orders\/new$/);
  const form = page.getByRole("form", { name: "Work order" });
  await form.getByLabel("Title").fill(title);
  await form
    .getByLabel("Description")
    .fill("Guard door switch does not latch; line stops at random.");
  await form.getByLabel("Priority").selectOption("high");
  await form.getByRole("button", { name: "Create work order" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  const match = /\/work-orders\/([0-9A-HJKMNP-TV-Z]{26})$/.exec(page.url());
  expect(match, `the page of the new work order, got ${page.url()}`).not.toBeNull();
  return match?.[1] ?? "";
}

test.beforeEach(() => {
  serverOnly();
});

test("create from the web: one create, the page, and the number the authority assigned", async ({
  page,
}) => {
  const pushed = recordPushes(page);
  await signIn(page);
  const title = `Guard door switch ${Date.now().toString(36)}`;
  const id = await createFromTheList(page, title);

  // "Number pending" until the receipt comes back, then WO-n
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  await expect(page.getByTestId("wo-status")).toHaveText("Open");
  await expect(page.getByText("High", { exact: true })).toBeVisible();
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0);
  const number = (await page.getByTestId("wo-number").textContent()) ?? "";

  const creates = pushed().filter((op) => op.entity_id === id && op.kind === "create");
  expect(creates).toHaveLength(1);
  expect(creates[0]?.payload).toMatchObject({
    title,
    status: "open",
    priority: "high",
    type: "corrective",
  });
  expect(creates[0]?.payload).not.toHaveProperty("number");

  // the list has it with its number
  await page.goto("/work-orders");
  await page.getByRole("button", { name: "All" }).click();
  const row = page.getByRole("table", { name: "Work orders" }).getByRole("row").filter({
    hasText: title,
  });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(number);
  await expect(row).toContainText("High");
});

test("edit writes one update with only the changed field", async ({ page }) => {
  const pushed = recordPushes(page);
  await signIn(page);
  const title = `Hydraulic hose ${Date.now().toString(36)}`;
  const id = await createFromTheList(page, title);
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });

  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${id}/edit$`));
  const form = page.getByRole("form", { name: "Work order" });
  await expect(form.getByLabel("Title")).toHaveValue(title);
  await expect(form.getByLabel("Priority")).toHaveValue("high");
  await form.getByLabel("Priority").selectOption("critical");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${id}$`));
  await expect(page.getByText("Critical", { exact: true })).toBeVisible();
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  const updates = pushed().filter((op) => op.entity_id === id && op.kind === "update");
  expect(updates).toHaveLength(1);
  expect(fieldsOf(updates[0] as PushedOp)).toEqual(["priority"]);
  expect(updates[0]?.payload.priority).toBe("critical");

  // what the server holds: a fresh load reads the confirmed replica
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title, { timeout: 20_000 });
  await expect(page.getByText("Critical", { exact: true })).toBeVisible();
});

test("the timeline takes a comment; Done's sheet writes cause and action with the status", async ({
  page,
}) => {
  const pushed = recordPushes(page);
  await signIn(page);
  const title = `Filler nozzle ${Date.now().toString(36)}`;
  const id = await createFromTheList(page, title);
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });

  const composer = page.getByTestId("wo-composer");
  await composer.getByLabel("Add a comment").fill("Nozzle 4 drips after the stop.");
  await composer.getByRole("button", { name: "Add comment" }).click();
  const timeline = page.getByTestId("wo-timeline");
  await expect(timeline.getByRole("listitem")).toHaveCount(1);
  await expect(composer.getByLabel("Add a comment")).toHaveValue("");

  const bar = page.getByTestId("wo-actions");
  await bar.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("In progress");
  await bar.getByRole("button", { name: "Done" }).click();
  const sheet = bar.getByTestId("wo-done");
  await sheet.getByLabel(/^Cause\s*(optional)?$/).fill("Worn O-ring");
  await sheet.getByLabel("Action taken").fill("Replaced the O-ring, tested 20 cycles.");
  await sheet.getByRole("button", { name: "Confirm done" }).click();
  await expect(page.getByTestId("wo-status")).toHaveText("Done");
  await expect(page.getByTestId("wo-cause")).toHaveText("Worn O-ring");

  // newest last: the comment, then Start, then Done
  const items = timeline.getByRole("listitem");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("Nozzle 4 drips after the stop.");
  await expect(items.nth(1)).toContainText("Open → In progress");
  await expect(items.nth(2)).toContainText("In progress → Done");
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });

  const done = pushed().find(
    (op) => op.entity_id === id && op.kind === "update" && op.payload.status === "done",
  );
  expect(done && fieldsOf(done)).toEqual(["action", "cause", "closed_at", "closed_by", "status"]);

  await page.reload();
  await expect(page.getByTestId("wo-status")).toHaveText("Done", { timeout: 20_000 });
  await expect(page.getByTestId("wo-action")).toHaveText("Replaced the O-ring, tested 20 cycles.");
  await expect(page.getByTestId("wo-timeline").getByRole("listitem")).toHaveCount(3);
});

test("from 1280 px two columns: the facts on the left, the timeline with the composer first on the right", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  const title = `Palletizer jam ${Date.now().toString(36)}`;
  await createFromTheList(page, title);
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });

  const columns = page.locator(".wo__cols > .wo__col");
  await expect(columns).toHaveCount(2);
  const facts = await page.locator(".wo__facts").boundingBox();
  const heading = await page.locator("#wo-timeline-title").boundingBox();
  const composer = await page.getByTestId("wo-composer").boundingBox();
  const empty = await page.getByText("No status changes, comments or photos yet.").boundingBox();
  expect(facts && heading && composer && empty).toBeTruthy();
  // side by side: the timeline starts to the right of where the facts end
  expect(heading?.x ?? 0).toBeGreaterThanOrEqual((facts?.x ?? 0) + (facts?.width ?? 0));
  // the composer sits under the heading and above the entries
  expect(composer?.y ?? 0).toBeGreaterThan(heading?.y ?? 0);
  expect(empty?.y ?? 0).toBeGreaterThan((composer?.y ?? 0) + (composer?.height ?? 0) - 1);
  // the tabs stay on top; a tap on Timeline still lands on its heading
  await expect(page.getByTestId("wo-tabs")).toBeVisible();
  await page.getByTestId("wo-tab-timeline").click();
  await expect(page.locator("#wo-timeline-title")).toBeInViewport();
});
