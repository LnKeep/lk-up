// The owner's acceptance path on a real installation (plan 5.5): the link from the macOS app signs
// the browser in and lands on the dashboard (the first-run setup is the app's assistant, not the
// web), sign out, sign in with the password the assistant set in a fresh context, Settings → Server
// shows the server with a snapshot.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const link = process.env.LKUP_ACCEPT_URL ?? "";
const email = process.env.LKUP_ACCEPT_EMAIL ?? "admin@plant.example";
const password = process.env.LKUP_ACCEPT_PASSWORD ?? "first password";
const shots = resolve(import.meta.dirname, "../test-results/acceptance/shots");

test("Mac app link → dashboard → password sign-in → Settings → Server", async ({
  page,
  browser,
}) => {
  mkdirSync(shots, { recursive: true });
  await page.goto(link);
  await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dashboard");
  await page.screenshot({ path: `${shots}/01-dashboard.png`, fullPage: true });

  // sign out of the web, then in with the password from a fresh context
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/sign-in");
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await context.newPage();
  try {
    await other.goto("/sign-in");
    await other.getByRole("button", { name: "Password" }).click();
    const login = other.getByLabel("Email or name");
    await expect(login).toBeEnabled({ timeout: 20_000 });
    await login.fill(email);
    await other.getByLabel("Password", { exact: true }).fill(password);
    await other.getByRole("button", { name: "Sign in" }).click();
    await other.waitForURL((url) => url.pathname === "/");
    await other.goto("/settings/server");
    await expect(other.getByRole("heading", { level: 1 })).toHaveText("Server");
    const health = (await (await other.request.get("/api/health")).json()) as {
      version: string;
      fingerprint: string;
    };
    await expect(other.getByText(health.version, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(other.getByTestId("server-fingerprint")).toHaveText(health.fingerprint);
    await expect(other.getByRole("link", { name: /^https:\/\/.*:\d+\/$/ }).first()).toBeVisible();
    await expect(
      other.getByRole("table", { name: "Snapshots" }).getByRole("row").nth(1),
    ).toBeVisible();
    await other.screenshot({ path: `${shots}/06-server.png`, fullPage: true });
  } finally {
    await context.close();
  }
});
