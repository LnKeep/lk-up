// Pending devices (plan 5.8 path b, contracts §26): a browser with neither a password nor an
// invite asks for access from `/sign-in`, keeps waiting across a reload, the administrator
// approves it as a new technician from Settings → Devices in another browser context, and the
// first browser lands signed in with that role — through the real server end to end. Contracts
// §47: the request rings the administrator's bell ("New device asks for access: <name>
// (browser)"), the notification opens Settings → Devices, and the approval marks it read.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

test.beforeEach(() => {
  serverOnly();
});

test("a browser asks for access, the admin approves it as a new technician, the browser is signed in", async ({
  page,
  browser,
}) => {
  // Two browser contexts, a reload and two sign-ins: more than the default 30 s on a busy machine.
  test.setTimeout(90_000);
  const name = `Asker ${Date.now().toString(36)}`;
  // The asking browser: a fresh context, so a fresh node key and an empty local database.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const device = await context.newPage();
  try {
    await device.goto("/sign-in");
    await expect(device.getByLabel("Email or name")).toBeEnabled({ timeout: 20_000 }); // the local database is open
    await device.getByRole("button", { name: "Ask for access" }).click();
    await expect(device.getByRole("heading", { level: 1 })).toHaveText("Ask for access");
    await device.getByLabel("Your name").fill(name);
    await device.getByLabel(/^Note for the administrator/).fill("e2e: night shift");
    await device.getByRole("button", { name: "Send request" }).click();
    await expect(device.getByRole("heading", { level: 1 })).toHaveText("Waiting for approval…");
    await expect(device.getByTestId("access-waiting")).toContainText(name);

    // a reload keeps waiting on the same request
    await device.reload();
    await expect(device.getByTestId("access-waiting")).toContainText(name, { timeout: 15_000 });

    // the administrator, elsewhere: the Settings card counts it, Devices lists it
    await signIn(page);
    await page.goto("/settings");
    await expect(page.getByTestId("pending-devices-count")).toContainText("waiting", {
      timeout: 15_000,
    });
    // contracts §47: the bell — the notification names the device and opens Settings → Devices
    await page.goto("/notifications");
    const bell = page
      .getByTestId("notification-list")
      .getByRole("link", { name: new RegExp(`New device asks for access: ${name} \\(browser\\)`) });
    await expect(bell).toHaveAttribute("data-unread", "true", { timeout: 15_000 });
    await bell.click();
    await expect(page).toHaveURL(/\/settings\/devices$/);
    const pending = page.getByRole("table", { name: "Pending devices" });
    const row = pending.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("e2e: night shift");
    await row.getByRole("button", { name: "Approve" }).click();
    const dialog = page.getByRole("dialog", { name: `Approve ${name}?` });
    await expect(dialog.getByLabel("Sign in as")).toHaveValue(""); // a new person
    await expect(dialog.getByLabel("Name")).toHaveValue(name);
    await dialog.getByLabel("Role").selectOption("technician");
    await dialog.getByRole("button", { name: "Approve" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: `Approved: ${name}` })).toBeVisible();
    await expect(row).toHaveCount(0);
    // contracts §47: the approval marked the notification read (an instance op, through sync)
    await page.goto("/notifications");
    await expect(
      page
        .getByTestId("notification-list")
        .getByRole("link", { name: new RegExp(`New device asks for access: ${name}`) }),
    ).toHaveAttribute("data-unread", "false", { timeout: 20_000 });

    // the asking browser signs in by itself as that technician
    await device.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
    // the technician's home greets them by the first word of the name they typed
    await expect(device.getByRole("heading", { level: 1 })).toHaveText("Hi, Asker");
    await expect(device.getByTestId("assigned-to-me")).toBeVisible({ timeout: 15_000 });
    const token = await device.evaluate(() => localStorage.getItem("lkup.session_token"));
    expect(token).toBeTruthy();
    const session = await device.request.get("/api/session", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(session.status()).toBe(200);
    const me = (await session.json()) as { role: string; person_id: string; node_id: string };
    expect(me.role).toBe("technician");

    // the server registered the browser's node for the new person
    const admin = smokeAdmin();
    const nodes = await page.request.get("/api/admin/nodes", {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    const listed = ((await nodes.json()) as { nodes: Array<Record<string, unknown>> }).nodes;
    expect(listed.find((n) => n.node_id === me.node_id)).toMatchObject({
      person_id: me.person_id,
      kind: "browser",
      revoked_at: null,
    });
  } finally {
    await context.close();
  }
});

test("a browser that cancels its request withdraws it on the server (contracts §32)", async ({
  browser,
  request,
}) => {
  test.setTimeout(60_000);
  const name = `Canceller ${Date.now().toString(36)}`;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const device = await context.newPage();
  try {
    await device.goto("/sign-in");
    await expect(device.getByLabel("Email or name")).toBeEnabled({ timeout: 20_000 });
    await device.getByRole("button", { name: "Ask for access" }).click();
    await device.getByLabel("Your name").fill(name);
    await device.getByRole("button", { name: "Send request" }).click();
    await expect(device.getByTestId("access-waiting")).toContainText(name);
    await device.getByRole("button", { name: "Cancel" }).click();
    await expect(device.getByRole("heading", { level: 1 })).toHaveText("Sign in");

    const admin = smokeAdmin();
    await expect
      .poll(async () => {
        const res = await request.get("/api/admin/pair-requests", {
          headers: { Authorization: `Bearer ${admin.token}` },
        });
        const rows = ((await res.json()) as { requests: Array<{ name: string; status: string }> })
          .requests;
        return rows.find((r) => r.name === name)?.status;
      })
      .toBe("cancelled");
  } finally {
    await context.close();
  }
});
