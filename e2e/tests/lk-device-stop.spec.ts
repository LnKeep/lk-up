// Contracts §147 against the real server, in the smoke project, as the smoke admin (STATUS → Next
// H.3): a machine is linked to a device (the dialog's copied `lkup://device?…&key=lkdev_…`, the
// device's hello over the stand's request context), the device pushes `stopped` and `running`, and the
// machine's Downtime block shows the stop with «From the device» — also after it ended — while a stop
// the admin records by hand has no mark. History on each stop names the device on the lines the
// bridge wrote («Server · LineKeeper device <name>») and nothing on a person's stop. The key is never
// on the page. Contracts §181.3 (STATUS → Next G.6): a finding the device opens two minutes into a
// stop shows under that stop as «What the machine saw» («2 min after the stop began», the message,
// both ends, where to look), a second finding does not replace it, the work order made from the
// finding's request shows it under its description, and a finding carried by the `stopped` event
// itself says «at the stop» and reads in the machine feed as «Machine saw: …».

import { expect, type Page, test } from "@playwright/test";
import { pickFromPageMenu } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const MIN = 60_000;

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

/** A new machine, a link for it and the device bound by its first hello: the calls the device makes. */
async function linkedMachine(page: Page, name: string) {
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name, { timeout: 20_000 });
  await expect(page.getByTestId("asset-code")).toHaveText(/^[A-Z]+-\d+$/, { timeout: 20_000 });

  await pickFromPageMenu(page, "asset-connect-device");
  const dialog = page.getByTestId("connect-device-dialog");
  await dialog.getByTestId("connect-device-make").click();
  const made = page.getByTestId("connect-device-made");
  await expect(made.getByTestId("connect-device-link-made")).toBeVisible({ timeout: 20_000 });
  await made.getByTestId("connect-device-copy").click();
  await expect(made.getByTestId("connect-device-copy")).toHaveText("Copied");
  const key =
    new URL(await page.evaluate(() => navigator.clipboard.readText())).searchParams.get("key") ??
    "";
  expect(key).toMatch(/^lkdev_[A-Za-z0-9_-]{43}$/);
  await made.getByTestId("connect-device-done").click();

  const deviceName = `linekeeper-${RUN.toLowerCase()}`;
  const deviceId = `e2e-device-${RUN.toLowerCase()}`;
  const deviceCall = (path: string, data: unknown) =>
    page.request.post(path, { headers: { Authorization: `Bearer ${key}` }, data });
  const bound = await deviceCall("/api/lk/v1/hello", {
    contract: "lk-contract/1",
    device_id: deviceId,
    device_name: deviceName,
    software: "1.37.0",
    sent_at: Date.now(),
  });
  expect(bound.status(), await bound.text()).toBe(200);
  /** One event over the stand's request context; its result (every one is accepted here). */
  const send = async (event: Record<string, unknown>) => {
    const res = await deviceCall("/api/lk/v1/events", {
      contract: "lk-contract/1",
      device_id: deviceId,
      sent_at: Date.now(),
      events: [event],
    });
    expect(res.status(), await res.text()).toBe(200);
    const body = (await res.json()) as {
      results: Array<{ status: string; downtime_id?: string; request_id?: string }>;
    };
    expect(body.results.map((r) => r.status)).toEqual(["accepted"]);
    return body.results[0] ?? { status: "" };
  };
  return { assetId, key, deviceName, deviceCall, send };
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: SMOKE_URL,
  });
  await signIn(page);
});

test("a stop the device recorded carries «From the device» and names the device in its history; a person's stop does not", async ({
  page,
}) => {
  test.setTimeout(150_000);

  // ----- a machine, a link for it, and the device bound by its first hello -----
  const { assetId, key, deviceName, send } = await linkedMachine(page, `E2E ${RUN} Capper`);
  const runState = async (state: "stopped" | "running", at: number, id: string) => {
    await send({ event_id: id, kind: "run_state", at, state });
  };

  // ----- the device's stop: down, with the mark -----
  await runState("stopped", Date.now() - 10 * MIN, `e2e-stop-${RUN}`);
  await page.goto(`/assets/${assetId}`);
  const block = page.getByTestId("downtime");
  await expect(block).toHaveAttribute("data-down", "true", { timeout: 20_000 });
  const last = block.getByTestId("downtime-last");
  await expect(last.getByRole("listitem")).toHaveCount(1);
  await expect(last.getByTestId("downtime-source")).toHaveText("From the device");
  await expect(last).toContainText("Not specified");

  // ----- the device ends it by itself; the mark stays -----
  await runState("running", Date.now() - 1 * MIN, `e2e-run-${RUN}`);
  await page.reload();
  await expect(block).toHaveAttribute("data-down", "false", { timeout: 20_000 });
  await expect(last.getByTestId("downtime-source")).toHaveText("From the device");

  // ----- a stop the admin records by hand has no mark -----
  await block.getByTestId("downtime-stop").click();
  await block
    .getByTestId("downtime-sheet")
    .getByRole("button", { name: "Record the stop" })
    .click();
  await expect(block).toHaveAttribute("data-down", "true", { timeout: 20_000 });
  await expect(last.getByRole("listitem")).toHaveCount(2);
  const byHand = last.getByRole("listitem").nth(0);
  const byDevice = last.getByRole("listitem").nth(1);
  await expect(byHand.getByTestId("downtime-source")).toHaveCount(0);
  await expect(byDevice.getByTestId("downtime-source")).toHaveText("From the device");

  // ----- History of the device's stop names the device, on the line it made and the one it ended -----
  await byDevice.getByTestId("downtime-history").click();
  const sheet = page.getByTestId("history-sheet");
  const marks = sheet.getByTestId("history-device");
  await expect(marks).toHaveCount(2, { timeout: 20_000 });
  for (const mark of await marks.all()) {
    await expect(mark).toHaveText(`Server · LineKeeper device ${deviceName}`);
  }
  await expect(sheet.getByTestId("history-what").filter({ hasText: "Created" })).toHaveCount(1);
  await expect(
    sheet.getByTestId("history-field").filter({ hasText: "Source: LineKeeper device" }),
  ).toHaveCount(1);
  await page.getByTestId("history-close").click();

  // ----- History of the hand-made stop has no device -----
  // History is read from the server once, so the stop has to be there first: on a busy Mac the sheet opened
  // before the push and said "The server has no history for this record yet" (full gates of 22.11 and 27.12).
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 30_000 });
  await byHand.getByTestId("downtime-history").click();
  await expect(sheet.getByTestId("history-line")).toHaveCount(1, { timeout: 20_000 });
  await expect(sheet.getByTestId("history-device")).toHaveCount(0);
  await expect(sheet.getByTestId("history-who")).not.toContainText("LineKeeper device");
  await page.getByTestId("history-close").click();

  // the key never reached the page
  await expect(page.locator("body")).not.toContainText(key);
});

test("a finding the device opens a few minutes into a stop shows under that stop and on the work order made from its request; a finding on the stop event itself says «at the stop» and reads in the feed", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { assetId, key, deviceName, send } = await linkedMachine(page, `E2E ${RUN} Sealer`);

  // ----- the device stops the machine; two minutes in, a finding opens (M6's way: no word at the stop) -----
  const stopAt = Date.now() - 4 * MIN;
  const stop = await send({
    event_id: `e2e-saw-stop-${RUN}`,
    kind: "run_state",
    at: stopAt,
    state: "stopped",
  });
  expect(stop.downtime_id).toBeTruthy();
  const message = `E2E ${RUN} The clamp never closed after the cycle start.`;
  const finding = await send({
    event_id: `e2e-saw-find-${RUN}`,
    kind: "finding_opened",
    at: stopAt + 2 * MIN,
    key: `f1:${RUN.toLowerCase()}`,
    code: "expected_transition_missing",
    severity: "warning",
    message,
    upstream: "Cycle start",
    downstream: "Clamp closed",
    candidates: ["Limit switch", "Cable"],
    check_first: "The limit switch",
    graph_summary: "between Cycle start → Clamp closed, 1.2 s late",
  });
  expect(finding.request_id).toBeTruthy();

  // ----- the stop shows what the machine saw: how long after the stop began, and the finding -----
  await page.goto(`/assets/${assetId}`);
  const last = page.getByTestId("downtime").getByTestId("downtime-last");
  const saw = last.getByTestId("machine-saw");
  await expect(saw).toHaveCount(1, { timeout: 20_000 });
  await expect(saw.getByTestId("machine-saw-from")).toHaveText(
    `LineKeeper device ${deviceName} · 2 min after the stop began`,
  );
  await expect(saw.getByTestId("machine-saw-message")).toHaveText(message);
  await expect(saw.getByTestId("machine-saw-between")).toHaveText(
    "Between: Cycle start → Clamp closed",
  );
  await expect(saw.getByTestId("machine-saw-look")).toHaveText("Look at: Limit switch; Cable");
  await expect(saw.getByTestId("machine-saw-check")).toHaveText("Check first: The limit switch");
  await expect(saw.getByTestId("machine-saw-summary")).toContainText("1.2 s late");

  // ----- a second finding during the same stop does not take its place -----
  await send({
    event_id: `e2e-saw-find2-${RUN}`,
    kind: "finding_opened",
    at: stopAt + 3 * MIN,
    key: `f1:other${RUN.toLowerCase()}`,
    code: "no_motion",
    severity: "warning",
    message: `E2E ${RUN} Nothing moves at the infeed.`,
    candidates: [],
  });
  await page.reload();
  await expect(last.getByTestId("machine-saw-message")).toHaveText(message, { timeout: 20_000 });
  await expect(last.getByTestId("machine-saw")).toHaveCount(1);

  // ----- the work order made from the finding's request shows it under its description -----
  await page.goto(`/requests/${finding.request_id}`);
  const bar = page.getByTestId("req-actions");
  await bar.getByRole("button", { name: "Accept" }).click();
  await bar.getByRole("button", { name: "Create work order" }).click();
  await page.waitForURL(ULID_PATH("work-orders"));
  await expect(page.getByTestId("wo-number")).toHaveText(/^WO-\d+$/, { timeout: 15_000 });
  const onOrder = page.getByTestId("wo-machine-saw");
  await expect(onOrder.getByTestId("machine-saw-message")).toHaveText(message, {
    timeout: 20_000,
  });
  await expect(onOrder.getByTestId("machine-saw-from")).toHaveText(
    `LineKeeper device ${deviceName} · 2 min after the stop began`,
  );

  // ----- a later stop whose own event carries the finding says «at the stop» -----
  await send({
    event_id: `e2e-saw-run-${RUN}`,
    kind: "run_state",
    at: Date.now() - 2 * MIN,
    state: "running",
  });
  const second = `E2E ${RUN} Overtemperature at the drive.`;
  await send({
    event_id: `e2e-saw-stop2-${RUN}`,
    kind: "run_state",
    at: Date.now() - MIN,
    state: "stopped",
    finding: { code: "overtemp", message: second, candidates: ["Drive fan"] },
  });
  await page.goto(`/assets/${assetId}`);
  await expect(last.getByTestId("machine-saw")).toHaveCount(2, { timeout: 20_000 });
  const newest = last.getByRole("listitem").nth(0);
  await expect(newest.getByTestId("machine-saw-from")).toHaveText(
    `LineKeeper device ${deviceName} · at the stop`,
  );
  await expect(newest.getByTestId("machine-saw-message")).toHaveText(second);
  await expect(newest.getByTestId("machine-saw-between")).toHaveCount(0);

  // ----- the machine feed says it in a line -----
  await page.goto(`/assets/${assetId}?from=scan`);
  const feed = page.getByTestId("landing-feed");
  await expect(feed.getByTestId("feed-stop-saw").first()).toHaveText(`Machine saw: ${second}`, {
    timeout: 20_000,
  });
  await expect(feed.getByTestId("feed-stop-saw")).toHaveCount(2);

  // the key never reached the page
  await expect(page.locator("body")).not.toContainText(key);
});
