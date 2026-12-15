import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

export const isPreview = process.env.E2E_TARGET === "preview";

/** Skips the current test when running against `vite preview` (no `/api/*`). */
export function serverOnly(): void {
  test.skip(isPreview, "needs the real server (/api/*); E2E_TARGET=preview has none");
}

/** A desktop has the sidebar and the avatar menu; below 900 px a phone has the bar and the More sheet. */
const isWide = (page: Page) => (page.viewportSize()?.width ?? 1280) >= 900;

/**
 * Contracts §182.6: Sign out is a row of the avatar menu on a desktop and of the More sheet on a
 * phone. Opens whichever holds it and returns the row; the caller clicks it.
 */
export async function signOutRow(page: Page): Promise<Locator> {
  if (isWide(page)) {
    await page.getByTestId("avatar-menu").click();
    return page.getByTestId("avatar-sign-out");
  }
  await page.locator(".ui-shell__tab-more").click();
  return page.getByTestId("sheet-sign-out");
}

/**
 * Contracts §182.6: the language is a row of the avatar menu (desktop) or of the More sheet
 * (phone). Opens it, picks the language, checks the choice took and closes the menu with Escape.
 */
export async function chooseLanguage(page: Page, name: "Español" | "English"): Promise<void> {
  if (isWide(page)) await page.getByTestId("avatar-menu").click();
  else await page.locator(".ui-shell__tab-more").click();
  const row = page.getByTestId(isWide(page) ? "avatar-language" : "sheet-language");
  await expect(row).toBeVisible();
  await row.getByRole("button", { name }).click();
  await expect(row.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(row).toBeHidden();
}

/**
 * Signs the page in for real (plan 5.8): a fresh invite for the admin paired by
 * `smoke.setup.ts` (`POST /api/admin/invites`), then the app's own `/sign-in`, which pairs the
 * browser's node key with `POST /api/pair` and stores the session. Ends on `/`. In preview mode
 * (no server) it falls back to `fakeSession`.
 */
export async function signIn(page: Page): Promise<void> {
  if (isPreview) {
    await fakeSession(page);
    return;
  }
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const invite = await page.request.post("/api/admin/invites", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { person_id: admin.person_id },
  });
  expect(invite.status(), "POST /api/admin/invites").toBe(201);
  const { code } = (await invite.json()) as { code: string };
  await signInWith(page, code);
}

/**
 * Drives the app's `/sign-in` with an invite code (the sync stand mints its own through
 * `Admin.createInvite`): the browser's node key is paired with `POST /api/pair`, the session is
 * stored, the shell lands on `/`. Invites are single-use.
 */
export async function signInWith(page: Page, code: string): Promise<void> {
  await page.goto("/sign-in");
  // The page opens on the password form on the web (plan 5.5); switch to the invite code.
  await page.getByRole("button", { name: "Invite code" }).click();
  const input = page.getByLabel("Invite code");
  await expect(input).toBeEnabled(); // disabled until the local database is open
  await input.fill(code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

/**
 * The password form of `/sign-in` (plan 5.5): `POST /api/sign-in` pairs the browser's node key
 * with the person the login names. Ends on `/`.
 */
export async function signInWithPassword(
  page: Page,
  login: string,
  password: string,
): Promise<void> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Password", exact: true }).click();
  const loginField = page.getByLabel("Email or name");
  await expect(loginField).toBeEnabled();
  await loginField.fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

/**
 * On `/sync`, no Needs attention card is there — asked once the page has its local database. A page
 * that is still «Opening the local database…» shows no cards either, and the Sync page itself
 * shows «Nothing needs attention» while it opens, so a bare count of zero right after `goto` proves
 * nothing. «Sync now» is off until the device is signed in on its opened replica; the heading and
 * that button are the positive signs, then the absence is asked.
 */
export async function expectNoAttentionCards(page: Page): Promise<void> {
  await page.goto("/sync");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sync", { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByTestId("attention-card")).toHaveCount(0);
}

/**
 * A signed-in shell without a server: a session token in localStorage and a mocked
 * `GET /api/session`, which the app uses to sign the person in on its node. The sync endpoints
 * are not mocked; the loop records their errors and the shell keeps working.
 */
export async function fakeSession(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem("lkup.session_token", "e2e-fake-token");
  });
  await page.route("**/api/session", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        person_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role: "admin",
        site_ids: [],
        node_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAX",
      }),
    }),
  );
}
