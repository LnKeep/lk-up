// Contracts §181.1 against the real server, in the smoke project, as the smoke admin (STATUS → Next
// G.4): a machine is linked to a device (the dialog's copied `lkup://device?…&key=lkdev_…`, the
// device's hello over the stand's request context), the device pushes a `readiness` snapshot, and
// the machine's page shows Recovery readiness — a row per thing with its word — and the closed
// Control cabinet with its modules; a part made with the module's catalog number as its
// manufacturer part number, with 3 received, answers «In stock?» (also for the number with a series
// letter), a module nobody stocks says so. A newer snapshot replaces the older, an older one is
// ignored with `stale_snapshot`. The key is never on the page.

import { expect, type Page, test } from "@playwright/test";
import { pickFromPageMenu } from "./asset-rows.ts";
import { serverOnly, signIn } from "./helpers.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ULID_PATH = (prefix: string) => new RegExp(`/${prefix}/([0-9A-HJKMNP-TV-Z]{26})$`);
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function idFrom(page: Page, prefix: string): string {
  return ULID_PATH(prefix).exec(new URL(page.url()).pathname)?.[1] ?? "";
}

test.beforeEach(async ({ page }) => {
  serverOnly();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: SMOKE_URL,
  });
  await signIn(page);
});

test("a device's readiness snapshot shows on the machine's page with its control cabinet, and «In stock?» finds the part by its manufacturer part number", async ({
  page,
}) => {
  test.setTimeout(180_000);

  // ----- a part whose manufacturer part number is the first module's catalog number, 3 on hand -----
  const catalog = `1734-IB8-${RUN}`;
  await page.goto("/parts/new");
  const partForm = page.getByTestId("part-form");
  await partForm.getByLabel(/^Name/).fill(`Input card ${RUN}`);
  await partForm.getByLabel(/^Manufacturer part number/).fill(catalog.toLowerCase());
  await partForm.getByRole("button", { name: "Add part" }).click();
  await expect(page).toHaveURL(ULID_PATH("parts"));
  const partId = idFrom(page, "parts");
  await expect(page.getByTestId("part-code")).toHaveText(/^P-\d{4,}$/, { timeout: 30_000 });
  const partCode = (await page.getByTestId("part-code").textContent()) ?? "";
  await page.getByTestId("part-receive").click();
  const receive = page.getByTestId("receive-sheet");
  await receive.getByLabel(/^Quantity/).fill("3");
  await receive.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByTestId("part-stock")).toContainText("3 pc");

  // ----- a machine, a link for it, and the device bound by its first hello -----
  const machine = `E2E ${RUN} Packer`;
  await page.goto("/assets/new");
  const form = page.getByTestId("asset-form");
  await form.getByLabel(/^Name/).fill(machine);
  await form.getByRole("button", { name: "Add asset" }).click();
  await page.waitForURL(ULID_PATH("assets"));
  const assetId = idFrom(page, "assets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(machine, { timeout: 20_000 });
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
  const answer = (await bound.json()) as { accepts: string[] };
  expect(answer.accepts).toContain("readiness");

  const readiness = async (id: string, at: number, extra: Record<string, unknown> = {}) => {
    const res = await deviceCall("/api/lk/v1/events", {
      contract: "lk-contract/1",
      device_id: deviceId,
      sent_at: Date.now(),
      events: [
        {
          event_id: id,
          kind: "readiness",
          at,
          rows: [
            {
              key: "program",
              label: "PLC program",
              status: "saved",
              at: at - 2 * DAY,
              detail: "program.L5X, 1.2 MB",
            },
            { key: "hmi", label: "HMI project", status: "stale", at: at - 40 * DAY, detail: "" },
            { key: "drive", label: "Drive parameters", status: "missing", detail: "" },
            { key: "identity", label: "Controller identity", status: "unknown", detail: "" },
          ],
          cabinet: {
            counts: { controller: 1, io: 2, drive: 0, comm: 1, other: 0 },
            modules: [
              {
                name: "L1",
                catalog: "1769-L33ER",
                revision: "33.011",
                slot: "Slot 0",
                role: "controller",
              },
              { name: "In_0", catalog, revision: "3.1", slot: "Slot 1", role: "io" },
              { name: "In_1", catalog: `${catalog}/C`, slot: "Slot 2", role: "io" },
              { name: "Ethernet", catalog: "", role: "comm" },
            ],
            more: 2,
          },
          ...extra,
        },
      ],
    });
    expect(res.status(), await res.text()).toBe(200);
    return ((await res.json()) as { results: Array<{ status: string; reason?: string }> })
      .results[0];
  };
  const now = Date.now();
  expect(await readiness(`e2e-ready-${RUN}-1`, now - MIN)).toEqual({
    event_id: `e2e-ready-${RUN}-1`,
    status: "accepted",
  });

  // ----- the machine's page: the rows, each with its word -----
  await page.goto(`/assets/${assetId}`);
  const block = page.getByTestId("device-readiness");
  await expect(block).toBeVisible({ timeout: 20_000 });
  await expect(block.getByRole("heading", { name: "Recovery readiness" })).toBeVisible();
  await expect(block.getByTestId("readiness-from")).toContainText(
    `From LineKeeper device ${deviceName}`,
  );
  const rows = block.getByTestId("readiness-row");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText("PLC program");
  await expect(rows.nth(0).getByTestId("readiness-status")).toHaveText("Saved");
  await expect(rows.nth(0)).toContainText("program.L5X, 1.2 MB");
  await expect(rows.nth(1).getByTestId("readiness-status")).toHaveText("Out of date");
  await expect(rows.nth(2).getByTestId("readiness-status")).toHaveText("Missing");
  await expect(rows.nth(2).getByTestId("readiness-at")).toHaveText("No date");
  await expect(rows.nth(3).getByTestId("readiness-status")).toHaveText("Unknown");
  await expect(block.getByTestId("readiness-old")).toHaveCount(0);

  // ----- the control cabinet: closed, then its modules and «In stock?» -----
  const cabinet = block.getByTestId("cabinet");
  expect(await cabinet.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await cabinet.locator("summary").click();
  await expect(cabinet.getByTestId("cabinet-summary")).toHaveText(
    "Controller 1769-L33ER rev 33.011 · 2 I/O · 1 communication module",
  );
  const modules = cabinet.getByTestId("cabinet-row");
  await expect(modules).toHaveCount(4);
  await expect(cabinet.getByTestId("cabinet-more")).toHaveText("+2 more modules on the device");
  // a part with that manufacturer part number (any case): its code, a link, and 3 here
  const exact = modules.nth(1).getByTestId("cabinet-stock");
  await expect(exact.getByRole("link", { name: partCode })).toHaveAttribute(
    "href",
    `/parts/${partId}`,
  );
  await expect(exact.getByTestId("part-stock")).toContainText("3 pc");
  // the same number with the series letter finds it too
  const series = modules.nth(2).getByTestId("cabinet-stock");
  await expect(series.getByRole("link", { name: partCode })).toBeVisible();
  await expect(series.getByTestId("part-stock")).toContainText("3 pc");
  // a catalog nobody stocks, and a module with none
  await expect(modules.nth(0).getByTestId("cabinet-stock")).toHaveText("No part with this number");
  await expect(modules.nth(3).getByTestId("cabinet-stock")).toHaveText("No catalog number");
  // the link goes to the part
  await exact.getByRole("link", { name: partCode }).click();
  await expect(page).toHaveURL(new RegExp(`/parts/${partId}$`));

  // ----- a newer snapshot replaces the older one; an older one is ignored -----
  expect(
    await readiness(`e2e-ready-${RUN}-2`, now, {
      rows: [
        { key: "program", label: "PLC program", status: "missing", detail: "" },
        {
          key: "backup",
          label: "Device configuration backup",
          status: "saved",
          at: now,
          detail: "",
        },
      ],
      cabinet: undefined,
    }),
  ).toEqual({ event_id: `e2e-ready-${RUN}-2`, status: "accepted" });
  expect(await readiness(`e2e-ready-${RUN}-3`, now - 5 * MIN)).toEqual({
    event_id: `e2e-ready-${RUN}-3`,
    status: "ignored",
    reason: "stale_snapshot",
  });
  await page.goto(`/assets/${assetId}`);
  await expect(block.getByTestId("readiness-row")).toHaveCount(2, { timeout: 20_000 });
  await expect(
    block.getByTestId("readiness-row").nth(0).getByTestId("readiness-status"),
  ).toHaveText("Missing");
  await expect(block.getByTestId("readiness-row").nth(1)).toContainText(
    "Device configuration backup",
  );
  await expect(block.getByTestId("cabinet")).toHaveCount(0);

  // the key never reached the page
  await expect(page.locator("body")).not.toContainText(key);
});
