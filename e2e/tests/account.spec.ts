// The administrator's account and first-run setup (plan 5.5; contracts "Password sign-in"):
// `/sign-in?code=` signs the browser in by itself (the macOS app's "Open web app") and lands on the
// dashboard — the setup wizard lives in the desktop app only — a password sign-in works in a fresh
// browser context, revoking a session
// from Settings → People throws that context out, and a manager never sees Settings → Server.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn, signInWith, signInWithPassword, signOutRow } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const ADMIN_EMAIL = "admin@plant.example";
const ADMIN_PASSWORD = "first password";

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

async function inviteFor(page: Page, personId: string, expiresInS?: number): Promise<string> {
  const admin = smokeAdmin();
  const res = await page.request.post("/api/admin/invites", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data:
      expiresInS === undefined
        ? { person_id: personId }
        : { person_id: personId, expires_in_s: expiresInS },
  });
  expect(res.status(), "POST /api/admin/invites").toBe(201);
  return ((await res.json()) as { code: string }).code;
}

test.beforeEach(() => {
  serverOnly();
});

test("the link with ?code= signs in by itself and lands on the dashboard; then the password works in a new context", async ({
  page,
  browser,
}) => {
  // Two browser contexts and several full page loads, each one reopening the local database: run
  // next to the other smoke tests on a busy machine, that alone can take the default 30 s.
  test.slow();
  const admin = smokeAdmin();
  const code = await inviteFor(page, admin.person_id, 600);
  const health = (await (await page.request.get("/api/health")).json()) as {
    fingerprint: string;
    instance_id: string;
  };
  await page.goto(`/sign-in?code=${code}`);
  // The first-run setup lives in the server's desktop app; the web goes straight home.
  await page.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dashboard");

  // An old /setup link goes home too, and Settings has no wizard.
  await page.goto("/setup");
  await page.waitForURL((url) => url.pathname === "/");
  await page.goto("/settings");
  const hub = page.getByRole("navigation", { name: "Administration" });
  await expect(hub.getByRole("link", { name: /^Server/ })).toBeVisible();
  await expect(hub.getByRole("link", { name: /^Setup wizard|^Finish the setup/ })).toHaveCount(0);
  // Contracts §185: the plant's pages in groups under a search, the person's own rows last.
  await expect(page.getByTestId("settings-search")).toBeVisible();
  await expect(hub.getByRole("region")).toHaveCount(5);
  await expect(page.getByRole("navigation", { name: "Me" })).toBeVisible();
  await page.getByTestId("settings-search").fill("webhook");
  await expect(hub.getByRole("link")).toHaveCount(1);
  await expect(hub.getByRole("link", { name: /^Webhooks/ })).toBeVisible();
  await expect(page).toHaveURL(/\/settings\?q=webhook$/);
  await page.getByTestId("settings-search").fill("zzqx");
  await expect(page.getByTestId("settings-search-empty")).toHaveText("No setting matches “zzqx”.");
  await page.getByTestId("settings-search").fill("");
  await expect(hub.getByRole("link", { name: /^Server/ })).toBeVisible();

  // The login the desktop app's assistant would set: email and password through the admin API.
  const auth = { Authorization: `Bearer ${admin.token}` };
  const email = await page.request.patch(`/api/admin/people/${admin.person_id}`, {
    headers: auth,
    data: { email: ADMIN_EMAIL },
  });
  expect(email.ok(), "PATCH /api/admin/people/:id").toBe(true);
  const password = await page.request.post(`/api/admin/people/${admin.person_id}/password`, {
    headers: auth,
    data: { new_password: ADMIN_PASSWORD },
  });
  // A first password (204); on a rerun against the same server it is already set and the route
  // refuses to replace one's own (409 own_password, contracts §121.8).
  expect([204, 409], "POST /api/admin/people/:id/password").toContain(password.status());
  const snapshot = await page.request.post("/api/admin/snapshot", { headers: auth });
  expect(snapshot.ok(), "POST /api/admin/snapshot").toBe(true);

  // sign out of the web, then the password in a fresh browser context (new node key, new OPFS).
  // With a non-empty queue Sign out asks what to do with it (plan 5.11) instead of signing out.
  await expect(page.getByTestId("avatar-menu")).toBeVisible();
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await (await signOutRow(page)).click();
  await page.waitForURL((url) => url.pathname === "/sign-in");
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await context.newPage();
  try {
    await signInWithPassword(other, ADMIN_EMAIL, ADMIN_PASSWORD);
    await expect(other.getByRole("heading", { level: 1 })).toHaveText("Dashboard");
    await other.goto("/settings/server");
    await expect(other.getByRole("heading", { level: 1 })).toHaveText("Server", {
      timeout: 20_000,
    });
    const version = (await (await other.request.get("/api/health")).json()) as { version: string };
    await expect(other.getByText(version.version, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(other.getByTestId("server-fingerprint")).toHaveText(health.fingerprint);
    await expect(other.getByRole("link", { name: /^https:\/\/.*:\d+\/$/ }).first()).toBeVisible();
    await expect(other.getByRole("table", { name: "Snapshots" }).getByRole("row")).not.toHaveCount(
      1,
    );
    await expect(other.getByRole("button", { name: "Backup now" })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("a wrong password is refused; the refusal lands in the audit log", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Password", exact: true }).click();
  const login = page.getByLabel("Email or name");
  await expect(login).toBeEnabled();
  await login.fill("nobody@plant.example");
  await page.getByLabel("Password", { exact: true }).fill("not a password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong login or password.");

  await signIn(page);
  await page.goto("/settings/security");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security", { timeout: 20_000 });
  const log = page.getByRole("table", { name: "Audit log" });
  await expect(log.getByRole("row").filter({ hasText: "Sign-in refused" }).first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId("policy-board")).toContainText("≥ 8");
});

test("revoking a session from Settings → People throws that browser out", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts, like the first test
  const admin = smokeAdmin();
  await signIn(page);
  // The second browser signs in as a person of its own: every test signs in as the smoke admin,
  // so the admin's session list holds the browsers of the tests running alongside, and "the
  // newest session that is not mine" may be one of theirs.
  const name = `Rex ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/admin/people", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { name, role: "manager" },
  });
  expect(created.status()).toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await context.newPage();
  try {
    await signInWith(other, await inviteFor(page, person_id));
    await expect(other.getByRole("heading", { level: 1 })).toHaveText("Dashboard");
    const token = await other.evaluate(() => localStorage.getItem("lkup.session_token"));

    await page.goto(`/settings/people/${person_id}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name, { timeout: 15_000 });
    const sessions = page.getByRole("table", { name: "Sessions of this person" });
    const revoke = sessions.getByRole("button", { name: "Revoke" });
    await expect(revoke).toHaveCount(1, { timeout: 15_000 });
    await revoke.click();
    await expect(sessions).toContainText("No live sessions.");
    const refused = await other.request.get("/api/session", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(refused.status(), "the revoked token").toBe(401);

    // The reload opens the local database and starts the sync loop, whose first round runs at
    // once; its 401 signs the browser out and the gate shows sign-in.
    await other.goto("/work-orders");
    await other.waitForURL((url) => url.pathname === "/sign-in", { timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test("a manager sees Organization and People under Settings, never Server or Security", async ({
  page,
  browser,
}) => {
  test.slow(); // two browser contexts, like the first test
  const admin = smokeAdmin();
  const created = await page.request.post("/api/admin/people", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { name: `Mia ${Date.now().toString(36)}`, role: "manager" },
  });
  expect(created.status()).toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const manager = await context.newPage();
  try {
    await signInWith(manager, await inviteFor(page, person_id));
    await manager.goto("/settings");
    const hub = manager.getByRole("navigation", { name: "Administration" });
    await expect(hub.getByRole("link", { name: /^Organization/ })).toBeVisible({ timeout: 15_000 });
    await expect(hub.getByRole("link", { name: /^People/ })).toBeVisible();
    await expect(hub.getByRole("link", { name: /^Server/ })).toHaveCount(0);
    await expect(hub.getByRole("link", { name: /^Security/ })).toHaveCount(0);
    // Contracts §185: a manager's Server group is Electronic records and Export; Notifications is the admin's
    await expect(manager.getByTestId("settings-group-server").getByRole("link")).toHaveCount(2);
    await expect(manager.getByTestId("settings-group-notifications")).toHaveCount(0);
    await expect(manager.getByRole("navigation", { name: "Me" })).toBeVisible();
    await manager.goto("/settings/server");
    await expect(manager.getByText("Admins only")).toBeVisible({ timeout: 20_000 });
    // the API refuses too
    const token = await manager.evaluate(() => localStorage.getItem("lkup.session_token"));
    const res = await manager.request.get("/api/admin/server", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status()).toBe(403);
  } finally {
    await context.close();
  }
});
