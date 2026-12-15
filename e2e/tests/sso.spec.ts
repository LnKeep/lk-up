// Single sign-on against a fake IdP over TLS (contracts §120, pass B3), on a server of its own
// (`sso-env.ts`) — the provider and «required» are the whole plant's. `beforeAll` spawns
// `bun apps/server/scripts/fake-idp.ts` (a CA and a leaf for 127.0.0.1 made with `certs.ts`, the
// testkit's OIDC protocol on an ephemeral port) and reads `{ issuer, ca_pem, … }` from its first
// stdout line; the administrator pastes that CA into Settings → Sign-in, so the server's own
// requests to the IdP verify its certificate through Bun's `tls.ca` for real. The next identity the
// IdP signs in is queued with `POST /_test/next` right before each click.
//
//   1  provider: Test fails without the CA, passes with it; Turn on; `GET /api/sign-in/options`
//      carries `sso` only from then on
//   2  Tom (an address the administrator wrote on his card) signs in with the button, is linked by
//      address at the finish, lands home as the technician; Devices lists the browser, Linked
//      people the link
//   3  an unverified unknown address → the `not_linked` text      4  `wrong_nonce` → `token_invalid`
//   5  Require: Tom's password shows the `sso_required` text, the administrator's still works
//   6  Unlink: the same `sub` without a verified address is refused
//   7  the administrator is never linked by address (`admin_must_link`)
//   8  linking asks for the password: a session older than the password is refused
//      (`password_too_new`, so the session that set the password cannot link), a wrong password is
//      refused, the right one links; then the administrator signs in by SSO
//   9  Stop requiring + Turn off: `sso` leaves the options, Tom's password signs in again; Delete
//
// Adaptations to the amended rules (reviews of 2026-10-04; the section's bullet was written before):
// the technician's address is written by the administrator (`POST /api/admin/people`), the only
// kind that links by address (120.7 step 3); the administrator's own link asks for the password
// (120.8) and needs a session newer than the password he set (`password_too_new`), so it is made
// from a second sign-in; the administrator has an address on his card on purpose — refused at 7
// whatever the card says, as 120.7 step 3 says «not an admin at any site».

import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { signInWith } from "./helpers.ts";
import { SSO_INVITE, SSO_URL } from "./sso-env.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const PROVIDER_NAME = "Acme ID";
const ADMIN = {
  name: "Ada Administrator",
  email: "ada@plant.example",
  password: "ada password 120",
  sub: "idp-sub-ada",
};
const TOM = {
  name: "Tom Technician",
  email: "tom@plant.example",
  password: "tom password 120",
  sub: "idp-sub-tom",
};

test.describe.configure({ mode: "serial" });

interface FakeIdp {
  issuer: string;
  ca_pem: string;
  client_id: string;
  client_secret: string;
}

let child: ChildProcess | null = null;
let idp: FakeIdp;
let adminPage: Page;
let adminToken = "";
const ids: Record<string, string> = {};

/** Spawns the fake IdP and waits for its one line of JSON; it stops when this process's pipe closes. */
async function startFakeIdp(): Promise<FakeIdp> {
  const proc = spawn("bun", ["apps/server/scripts/fake-idp.ts"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "inherit"],
  });
  child = proc;
  const line = await new Promise<string>((done, fail) => {
    let buffered = "";
    const timer = setTimeout(() => fail(new Error("the fake IdP did not start in 30 s")), 30_000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const end = buffered.indexOf("\n");
      if (end >= 0) {
        clearTimeout(timer);
        done(buffered.slice(0, end));
      }
    });
    proc.once("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the fake IdP exited with ${code} before it was ready`));
    });
  });
  return JSON.parse(line) as FakeIdp;
}

async function stopFakeIdp(): Promise<void> {
  const proc = child;
  child = null;
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise<void>((done) => proc.once("exit", () => done()));
  proc.stdin?.end();
  proc.kill("SIGTERM");
  await exited;
}

/** A browser that has never seen the server: a new device, a new key, a new local database. */
async function freshPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    baseURL: SSO_URL,
    ignoreHTTPSErrors: true,
    locale: "en-US",
  });
  return context.newPage();
}

async function api(
  method: "get" | "post" | "patch",
  path: string,
  data?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await adminPage.request[method](path, {
    headers: { Authorization: `Bearer ${adminToken}` },
    ...(data === undefined ? {} : { data }),
  });
  const text = await res.text();
  return { status: res.status(), body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** `GET /api/sign-in/options`: public; its keys are the point of some checks. */
async function signInOptions(): Promise<Record<string, unknown>> {
  const res = await adminPage.request.get("/api/sign-in/options");
  expect(res.status()).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

/** The identity the IdP signs in at the next `/authorize`. */
async function queueIdentity(identity: Record<string, unknown>): Promise<void> {
  const res = await adminPage.request.post(`${idp.issuer}/_test/next`, { data: identity });
  expect(res.status(), "queue an identity at the fake IdP").toBe(200);
}

const home = (page: Page) => page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });

/** `/sign-in` and the provider's button, pressed with `identity` queued; the page then goes to the IdP and back. */
async function startSso(page: Page, identity: Record<string, unknown>): Promise<void> {
  await page.goto("/sign-in");
  const button = page.getByTestId("signin-sso");
  await expect(button).toBeEnabled({ timeout: 20_000 }); // the local database is open
  await queueIdentity(identity);
  await button.click();
}

/** The password form of `/sign-in`, sent; it does not wait for the page the sign-in lands on. */
async function submitPassword(page: Page, login: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Password", exact: true }).click();
  const loginField = page.getByLabel("Email or name");
  await expect(loginField).toBeEnabled({ timeout: 20_000 });
  await loginField.fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function whoami(page: Page): Promise<{ person_id: string; role: string }> {
  const token = await page.evaluate(() => localStorage.getItem("lkup.session_token"));
  expect(token, "a session token").toBeTruthy();
  const res = await page.request.get("/api/session", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as { person_id: string; role: string };
}

const stateOf = (page: Page) => page.getByTestId("sso-state");

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  idp = await startFakeIdp();
  adminPage = await freshPage(browser);
  await signInWith(adminPage, SSO_INVITE);
  adminToken = (await adminPage.evaluate(() => localStorage.getItem("lkup.session_token"))) ?? "";
  expect(adminToken).not.toBe("");
  ids.admin = (await whoami(adminPage)).person_id;
  // The administrator's name, address and password (a password is what «required» keeps for him and
  // what linking asks for); then the technician, made WITH his address by the administrator.
  expect((await api("patch", `/api/admin/people/${ids.admin}`, { name: ADMIN.name })).status).toBe(
    204,
  );
  expect(
    (await api("patch", `/api/admin/people/${ids.admin}`, { email: ADMIN.email })).status,
  ).toBe(204);
  expect(
    (await api("post", "/api/session/password", { new_password: ADMIN.password })).status,
    "admin password",
  ).toBe(204);
  const made = await api("post", "/api/admin/people", {
    name: TOM.name,
    email: TOM.email,
    role: "technician",
  });
  expect(made.status, "create Tom").toBe(201);
  ids.tom = String(made.body.person_id);
  const pw = await api("post", `/api/admin/people/${ids.tom}/password`, {
    new_password: TOM.password,
  });
  expect(pw.status, "password of Tom").toBe(204);
});

test.afterAll(async () => {
  await adminPage?.context().close();
  await stopFakeIdp();
});

test("1: Test needs the provider's CA; Turn on; the sign-in options carry sso only while it is on", async () => {
  // Nothing configured: the public options say nothing of single sign-on.
  expect(Object.keys(await signInOptions())).toEqual(["reset_by_email"]);

  await adminPage.goto("/settings/sign-in");
  await expect(adminPage.getByTestId("sso-settings")).toBeVisible({ timeout: 20_000 });
  await adminPage.getByTestId("sso-name").fill(PROVIDER_NAME);
  await adminPage.getByTestId("sso-issuer").fill(idp.issuer);
  await adminPage.getByTestId("sso-client-id").fill(idp.client_id);
  await adminPage.getByTestId("sso-client-secret").fill(idp.client_secret);
  await adminPage.getByTestId("sso-redirect-base").fill(SSO_URL);
  await adminPage.getByTestId("sso-save").click();
  await expect(adminPage.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  // The secret is never shown again, not in a field and not as text.
  await expect(adminPage.getByTestId("sso-client-secret")).toHaveValue("");
  await expect(adminPage.locator("body")).not.toContainText(idp.client_secret);
  await expect(adminPage.getByTestId("sso-cert-warning")).toHaveCount(0);
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "off");
  expect(Object.keys(await signInOptions())).toEqual(["reset_by_email"]);

  // The IdP's certificate is signed by a CA nobody trusts yet: the server's request fails.
  await adminPage.getByTestId("sso-test").click();
  await expect(adminPage.getByTestId("sso-test-result")).toHaveAttribute("data-ok", "false");
  // …and it is the TLS failure that is shown, not another way of not reaching the provider.
  await expect(adminPage.getByTestId("sso-test-result")).toContainText(
    "The provider's certificate is not trusted.",
  );

  // The CA pasted (Bun's `tls.ca` for the provider's requests): Test passes.
  await adminPage.getByTestId("sso-ca").fill(idp.ca_pem);
  await adminPage.getByTestId("sso-save").click();
  await expect(adminPage.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  await adminPage.getByTestId("sso-test").click();
  await expect(adminPage.getByTestId("sso-test-result")).toHaveAttribute("data-ok", "true");

  await adminPage.getByTestId("sso-enable").click();
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "on");
  const options = await signInOptions();
  expect(options.sso).toEqual({ name: PROVIDER_NAME, redirect_origin: SSO_URL, app: false });
  expect(options.sso_required).toBe(false);
});

test("2: a technician whose card the administrator gave an address signs in with the button and is linked by address", async ({
  browser,
}) => {
  const tom = await freshPage(browser);
  await startSso(tom, {
    sub: TOM.sub,
    email: TOM.email,
    email_verified: true,
    name: TOM.name,
  });
  await home(tom);
  const me = await whoami(tom);
  expect(me.person_id).toBe(ids.tom);
  expect(me.role).toBe("technician");
  await tom.context().close();

  // Devices lists the browser Tom signed in on.
  await adminPage.goto("/settings/devices");
  const devices = adminPage.getByRole("table", { name: "Devices", exact: true });
  await expect(devices.getByRole("row").filter({ hasText: TOM.name })).toContainText("Active", {
    timeout: 20_000,
  });
  // Linked people: one row, made by address (written at the finish).
  await adminPage.goto("/settings/sign-in");
  const row = adminPage.getByTestId("sso-identity-row").filter({ hasText: TOM.name });
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await expect(row).toHaveAttribute("data-by", "email");
});

test("3: an unverified address nobody has is refused with the not_linked text", async ({
  browser,
}) => {
  const ghost = await freshPage(browser);
  await startSso(ghost, {
    sub: "idp-sub-ghost",
    email: "ghost@plant.example",
    email_verified: false,
    name: "Gus Ghost",
  });
  await expect(ghost.getByTestId("sso-return-error")).toContainText(
    `Your ${PROVIDER_NAME} account is not linked to anybody here`,
    { timeout: 30_000 },
  );
  expect(await ghost.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
  await ghost.getByTestId("sso-return-back").click();
  await expect(ghost).toHaveURL(/\/sign-in$/);
  await ghost.context().close();
});

test("4: a token with the wrong nonce is refused with the token_invalid text", async ({
  browser,
}) => {
  const page = await freshPage(browser);
  await startSso(page, {
    sub: TOM.sub,
    email: TOM.email,
    email_verified: true,
    misbehave: "wrong_nonce",
  });
  await expect(page.getByTestId("sso-return-error")).toContainText(
    `The answer from ${PROVIDER_NAME} failed the server's checks`,
    { timeout: 30_000 },
  );
  expect(await page.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
  await page.context().close();
});

test("5: Require: the technician's password shows the sso_required text, the administrator's still works", async ({
  browser,
}) => {
  await adminPage.goto("/settings/sign-in");
  await adminPage.getByTestId("sso-required").click();
  await adminPage.getByTestId("sso-required-confirm").click();
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "required");
  expect((await signInOptions()).sso_required).toBe(true);

  const tom = await freshPage(browser);
  await submitPassword(tom, TOM.email, TOM.password);
  await expect(
    tom.getByRole("alert").filter({ hasText: `Your organization signs in with ${PROVIDER_NAME}` }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(tom.getByTestId("signin-sso-required")).toBeVisible();
  expect(await tom.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
  await tom.context().close();

  // Break-glass: an administrator signs in with the password as before.
  const ada = await freshPage(browser);
  await submitPassword(ada, ADMIN.email, ADMIN.password);
  await home(ada);
  expect((await whoami(ada)).role).toBe("admin");
  await ada.context().close();
});

test("6: Unlink: the same sub without a verified address is refused", async ({ browser }) => {
  await adminPage.goto("/settings/sign-in");
  const row = adminPage
    .getByTestId("sso-identities")
    .getByRole("row")
    .filter({ hasText: TOM.name });
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await row.getByTestId("sso-unlink").click();
  await adminPage.getByTestId("sso-unlink-confirm").click();
  await expect(adminPage.getByTestId("sso-identity-row")).toHaveCount(0);

  const tom = await freshPage(browser);
  await startSso(tom, { sub: TOM.sub, name: TOM.name });
  await expect(tom.getByTestId("sso-return-error")).toContainText(
    `Your ${PROVIDER_NAME} account is not linked to anybody here`,
    { timeout: 30_000 },
  );
  expect(await tom.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
  await tom.context().close();
});

test("7: an administrator is never linked by address, whatever is on his card", async ({
  browser,
}) => {
  const page = await freshPage(browser);
  await startSso(page, {
    sub: ADMIN.sub,
    email: ADMIN.email,
    email_verified: true,
    name: ADMIN.name,
  });
  await expect(page.getByTestId("sso-return-error")).toContainText(
    `Your ${PROVIDER_NAME} account is not linked to anybody here`,
    { timeout: 30_000 },
  );
  expect(await page.evaluate(() => localStorage.getItem("lkup.session_token"))).toBeNull();
  // The audit says why: the address matched the administrator and was refused for that, not
  // because the address matched nobody (the same text on the page).
  const audit = await api("get", "/api/admin/audit?limit=100");
  expect(audit.status).toBe(200);
  const failures = (
    audit.body.events as { what: string; detail: Record<string, unknown> | null }[]
  ).filter((e) => e.what === "sso_sign_in_failed");
  expect(failures[0]?.detail).toMatchObject({ error: "not_linked", reason: "admin_must_link" });
  await page.context().close();
});

test("8: linking asks for the password: the session that set it is refused, a wrong password too, then the administrator links himself and signs in by SSO", async ({
  browser,
}) => {
  const personPage = `/settings/people/${ids.admin}`;

  // The session this run opened with an invite is older than the password set in it.
  await adminPage.goto(personPage);
  const link = adminPage.getByTestId("person-sso-link");
  await expect(link).toBeEnabled({ timeout: 20_000 });
  await link.click();
  await adminPage.getByTestId("person-sso-password").fill(ADMIN.password);
  await adminPage.getByTestId("person-sso-continue").click();
  await expect(adminPage.getByTestId("person-sso-error")).toContainText(
    "Your password was set or changed after you signed in here",
  );
  await adminPage.keyboard.press("Escape");

  // A new session (signed in with the password) is newer than it.
  const ada = await freshPage(browser);
  await submitPassword(ada, ADMIN.email, ADMIN.password);
  await home(ada);
  await ada.goto(personPage);
  const adaLink = ada.getByTestId("person-sso-link");
  await expect(adaLink).toBeEnabled({ timeout: 20_000 });
  await adaLink.click();
  await ada.getByTestId("person-sso-password").fill("not the password");
  await ada.getByTestId("person-sso-continue").click();
  await expect(ada.getByTestId("person-sso-error")).toContainText("That is not your password.");
  await ada.getByTestId("person-sso-password").fill(ADMIN.password);
  await queueIdentity({
    sub: ADMIN.sub,
    email: ADMIN.email,
    email_verified: true,
    name: ADMIN.name,
  });
  await ada.getByTestId("person-sso-continue").click();
  // To the IdP and back: the person page, «Linked.».
  await expect(ada.getByTestId("sso-linked")).toBeVisible({ timeout: 30_000 });
  await expect(ada.getByTestId("person-sso")).toContainText(`Linked as ${ADMIN.email}`);
  await ada.context().close();

  // The link is his own (written at the finish), listed with the people.
  await adminPage.goto("/settings/sign-in");
  const row = adminPage.getByTestId("sso-identity-row").filter({ hasText: ADMIN.name });
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await expect(row).toHaveAttribute("data-by", "self");

  // And now the administrator signs in with the button.
  const again = await freshPage(browser);
  await startSso(again, {
    sub: ADMIN.sub,
    email: ADMIN.email,
    email_verified: true,
    name: ADMIN.name,
  });
  await home(again);
  const me = await whoami(again);
  expect(me.person_id).toBe(ids.admin);
  expect(me.role).toBe("admin");
  await again.context().close();
});

test("9: Stop requiring and Turn off: sso leaves the options and a password signs in again; Delete", async ({
  browser,
}) => {
  await adminPage.goto("/settings/sign-in");
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "required", { timeout: 20_000 });
  await adminPage.getByTestId("sso-required").click(); // «Stop requiring it»
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "on");
  expect((await signInOptions()).sso_required).toBe(false);
  await adminPage.getByTestId("sso-enable").click(); // «Turn off»
  await expect(stateOf(adminPage)).toHaveAttribute("data-state", "off");
  expect(Object.keys(await signInOptions())).toEqual(["reset_by_email"]);

  const tom = await freshPage(browser);
  await submitPassword(tom, TOM.email, TOM.password);
  await home(tom);
  expect((await whoami(tom)).person_id).toBe(ids.tom);
  await tom.context().close();

  await adminPage.getByTestId("sso-delete").click();
  await adminPage.getByTestId("sso-delete-confirm").click();
  await expect(adminPage.getByTestId("sso-delete")).toHaveCount(0);
  await expect(adminPage.getByTestId("sso-identities")).toHaveCount(0);
  expect(Object.keys(await signInOptions())).toEqual(["reset_by_email"]);
});
