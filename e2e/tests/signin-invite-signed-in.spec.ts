// Contracts §136.3: `/sign-in?code=` opened by a browser that already has a session asks first —
// Keep working goes home with the session untouched; Sign out signs out and the same address then
// pairs with the invite by itself (here the same person: no re-bind, no node proof needed).

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

/** A fresh invite for the smoke admin (`POST /api/admin/invites`), single-use. */
async function mintInvite(page: Page): Promise<string> {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  const res = await page.request.post("/api/admin/invites", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { person_id: admin.person_id },
  });
  expect(res.status(), "POST /api/admin/invites").toBe(201);
  return ((await res.json()) as { code: string }).code;
}

test("an invite opened while signed in asks first; Keep working keeps the session", async ({
  page,
}) => {
  serverOnly();
  await signIn(page);
  const code = await mintInvite(page);
  await page.goto(`/sign-in?code=${code}`);
  const notice = page.getByTestId("signin-already");
  await expect(notice).toContainText("already signed in");
  await notice.getByTestId("signin-keep").click();
  await page.waitForURL((url) => url.pathname === "/");
  // the invite was not used: it still pairs after a sign-out
  await page.goto(`/sign-in?code=${code}`);
  await expect(page.getByTestId("signin-already")).toBeVisible();
  await page.getByTestId("signin-already").getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});
