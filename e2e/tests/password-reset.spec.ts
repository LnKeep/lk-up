// Password reset by email (contracts §65.1) against the real server and a fake SMTP server (§42's
// test mailer): the admin points the email channel at it; on `/sign-in` "Forgot password?" takes a
// technician's address and answers the same words an unknown address gets; the emailed link opens
// `/sign-in/reset`, the new password signs in, the link works once; with the channel off the sheet
// says to ask the administrator. The steps share the server's email settings, so they run serially.

import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { type FakeSmtp, startFakeSmtp } from "./fake-smtp.ts";
import { serverOnly, signInWithPassword } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36);

function adminHeaders(): Record<string, string> {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

test.describe.configure({ mode: "serial" });

let smtp: FakeSmtp | null = null;

test.beforeEach(() => {
  serverOnly();
});

test.afterAll(async ({ request }) => {
  // the channel off again, whatever happened above
  await request.delete("/api/admin/email", { headers: adminHeaders() });
  await smtp?.close();
});

test("Forgot password? mails a link that sets a new password once", async ({ page, browser }) => {
  test.slow(); // two browser contexts, an SMTP round trip and a full sign-in
  smtp = await startFakeSmtp();
  const headers = adminHeaders();
  const set = await page.request.put("/api/admin/email", {
    headers,
    data: {
      host: "127.0.0.1",
      port: smtp.port,
      security: "none",
      user: null,
      from_address: "cmms@plant.example",
      from_name: null,
    },
  });
  expect(set.status(), "PUT /api/admin/email").toBe(200);
  const email = `rita.${RUN}@plant.example`;
  const created = await page.request.post("/api/admin/people", {
    headers,
    data: { name: `Rita ${RUN}`, role: "technician", email },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);

  // no enumeration: an unknown address gets exactly the answer a person's address gets
  const unknown = await page.request.post("/api/sign-in/forgot", {
    data: { email: `nobody.${RUN}@plant.example` },
  });
  expect(unknown.status()).toBe(202);
  expect(await unknown.text()).toBe("");

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const anon = await context.newPage();
  try {
    await anon.goto("/sign-in");
    await anon.getByRole("button", { name: "Password", exact: true }).click();
    await expect(anon.getByLabel("Email or name")).toBeEnabled();
    await anon.getByRole("button", { name: "Forgot password?" }).click();
    const sheet = anon.getByTestId("forgot-password");
    await sheet.getByLabel(/^Email/).fill(email);
    await sheet.getByRole("button", { name: "Send link" }).click();
    await expect(sheet.getByTestId("forgot-sent")).toHaveText(
      "If this address belongs to an account, we've sent a link. It works for 30 minutes.",
    );

    // the message: to the person, with the link to the reset page
    await expect.poll(() => smtp?.received.filter((m) => m.to.includes(email)).length).toBe(1);
    const message = smtp.received.find((m) => m.to.includes(email));
    expect(message?.subject).toBe("Reset your LineKeeper Up password");
    const link = /(https?:\/\/\S+\/sign-in\/reset\?token=[A-Za-z0-9_-]+)/.exec(
      message?.text ?? "",
    )?.[1];
    expect(link, message?.text).toBeTruthy();
    const target = new URL(link ?? "");
    // nothing was mailed for the unknown address
    expect(smtp.received.some((m) => m.to.some((to) => to.startsWith("nobody.")))).toBe(false);

    // the link: the new password twice, then sign in with it
    await anon.goto(`${target.pathname}${target.search}`);
    await expect(anon.getByRole("heading", { level: 1 })).toHaveText("Choose a new password");
    await anon.getByLabel(/^New password$/).fill("rita new password");
    await anon.getByLabel("New password again").fill("rita new password");
    await anon.getByRole("button", { name: "Set password" }).click();
    await expect(anon.getByTestId("password-reset-done")).toContainText(
      "Password changed. Sign in with it.",
    );
    // signed in with it: the sign-in page lands on the home screen
    await signInWithPassword(anon, email, "rita new password");

    // once: the same link is dead now
    const again = await page.request.post("/api/sign-in/reset", {
      data: {
        token: target.searchParams.get("token"),
        new_password: "another password",
      },
    });
    expect(again.status()).toBe(400);
    expect(await again.json()).toEqual({ error: "reset_link_invalid" });
  } finally {
    await context.close();
  }
});

test("without the email channel the sheet says to ask the administrator", async ({ page }) => {
  const off = await page.request.delete("/api/admin/email", { headers: adminHeaders() });
  expect(off.status(), "DELETE /api/admin/email").toBe(204);
  const options = await page.request.get("/api/sign-in/options");
  expect(await options.json()).toEqual({ reset_by_email: false });
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Password", exact: true }).click();
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await expect(page.getByTestId("forgot-ask-admin")).toHaveText(
    "Ask your administrator to reset your password.",
  );
  await page.getByRole("button", { name: "Back to sign-in" }).click();
  await expect(page.getByLabel("Email or name")).toBeVisible();
});
