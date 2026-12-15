// A second factor for password sign-ins (contracts §121, pass 1: an authenticator app's codes and
// recovery codes), against a real server of its own (`second-factor-env.ts`) — the policy is the
// whole organization's. Codes are computed here from the key the page shows (`totp.ts`); the code
// of the next step is good at once, so nothing waits 30 seconds.
//
//   A  a manager sets up under Sign-in security, saves the codes, signs in from a new browser with
//      the password and a code, then with a recovery code (9 left);
//   B  the administrator asks the policy «Managers and administrators» (enrol_first until the
//      administrator has set up), a technician still signs in without a step, a second manager is
//      taken through the set-up at sign-in;
//   C  the lost phone: a recovery code with «set up a new phone» (the other sessions of the person
//      end once the new phone is confirmed); E: a client that cannot take the step is told to
//      update (426); then ten wrong codes over the two routes lock the codes, the administrator's
//      table says so, Reset asks the administrator's own proof (password and code), has the box
//      «Sign this person out on every device» ticked, clears it and the audit has the rows;
//   D  passkeys (pass 2): the administrator names `localhost` the Passkey address; at the passkey
//      address a person adds a passkey (a virtual authenticator over CDP), signs out and in with it;
//      at the IP address the same person's step has no button and Sign-in security says where
//      passkeys work.
//
// The run's order is the contract's A, B, C1, E, D, C2 with C2's lock last. The wrong codes at the sign-in
// step count per address under a limiter of their own (20 per 5 minutes) and against the person
// (ten in seven days lock the codes; a right code does not reset the count), and the account
// routes keep a budget of 5 wrong proofs in 5 minutes per session: no wrong proof comes before C2.

import { generateKeyPair, ulid } from "@lkup/sync";
import { expect, type Page, test } from "@playwright/test";
import { signInWith, signOutRow } from "./helpers.ts";
import { SF_INVITE, SF_PASSKEY_URL, SF_URL } from "./second-factor-env.ts";
import { Authenticator, secretOf } from "./totp.ts";

const ADMIN_PASSWORD = "admin password 121";
const MONA = { name: "Mona Manager", email: "mona@plant.example", password: "mona password 121" };
const TOM = { name: "Tom Technician", email: "tom@plant.example", password: "tom password 121" };
const MAX = { name: "Max Manager", email: "max@plant.example", password: "max password 121" };

test.describe.configure({ mode: "serial" });

let adminPage: Page;
/** Mona's browser from flow A: her session stays open for the lock-out of the last flow. */
let monaPage: Page;
let adminToken = "";
const ids: Record<string, string> = {};
/** The authenticators and codes the flows hand on to each other. */
const state: { mona: Authenticator | null; monaCodes: string[]; admin: Authenticator | null } = {
  mona: null,
  monaCodes: [],
  admin: null,
};

/** A browser that has never seen the server: a new device, a new key, a new local database. */
async function freshPage(
  browser: import("@playwright/test").Browser,
  baseURL: string = SF_URL,
): Promise<Page> {
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
    locale: "en-US",
  });
  return context.newPage();
}

/** The password form of `/sign-in`, sent; it does not wait for the page the sign-in lands on. */
async function submitPassword(page: Page, login: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Password", exact: true }).click();
  const loginField = page.getByLabel("Email or name");
  await expect(loginField).toBeEnabled({ timeout: 20_000 });
  await loginField.fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

const home = (page: Page) => page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });

/** The key the set-up shows, in a new authenticator. */
async function shownSecret(page: Page): Promise<Authenticator> {
  await expect(page.getByTestId("sf-qr")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("sf-otpauth")).toHaveAttribute("href", /^otpauth:\/\/totp\//);
  return new Authenticator(secretOf(await page.getByTestId("sf-secret").textContent()));
}

/** The codes screen: ten codes, saved; returns them. */
async function saveCodes(page: Page): Promise<string[]> {
  await expect(page.getByTestId("sf-codes")).toBeVisible();
  const codes = await page.getByTestId("sf-code-item").allTextContents();
  expect(codes).toHaveLength(10);
  for (const c of codes) expect(c).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  await page.getByTestId("sf-codes-saved").check();
  return codes;
}

async function api(
  page: Page,
  method: "get" | "post" | "patch",
  path: string,
  data?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await page.request[method](path, {
    headers: { Authorization: `Bearer ${adminToken}` },
    ...(data === undefined ? {} : { data }),
  });
  const text = await res.text();
  return { status: res.status(), body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  adminPage = await freshPage(browser);
  await adminPage.addInitScript(() => {
    localStorage.setItem("lkup.test_hooks", "1");
  });
  await signInWith(adminPage, SF_INVITE);
  adminToken = (await adminPage.evaluate(() => localStorage.getItem("lkup.session_token"))) ?? "";
  expect(adminToken).not.toBe("");
  // The administrator's password (a factor protects a password sign-in), then the people.
  const set = await api(adminPage, "post", "/api/session/password", {
    new_password: ADMIN_PASSWORD,
  });
  expect(set.status, "admin password").toBe(204);
  for (const [key, who, role] of [
    ["mona", MONA, "manager"],
    ["tom", TOM, "technician"],
    ["max", MAX, "manager"],
  ] as const) {
    const made = await api(adminPage, "post", "/api/admin/people", {
      name: who.name,
      email: who.email,
      role,
    });
    expect(made.status, `create ${who.name}`).toBe(201);
    ids[key] = String(made.body.person_id);
    const pw = await api(adminPage, "post", `/api/admin/people/${ids[key]}/password`, {
      new_password: who.password,
    });
    expect(pw.status, `password of ${who.name}`).toBe(204);
  }
});

test.afterAll(async () => {
  await adminPage?.context().close();
});

test("A: a manager sets up under Sign-in security, then signs in with a code and with a recovery code", async ({
  browser,
}) => {
  test.setTimeout(200_000);
  // Signed in without a step (the policy is «Optional»), on the page that stays open all run.
  const mona = await freshPage(browser);
  monaPage = mona;
  await submitPassword(mona, MONA.email, MONA.password);
  await home(mona);

  await mona.goto("/settings/my-security");
  await expect(mona.getByTestId("my-security-state")).toHaveAttribute("data-state", "off");
  await mona.getByTestId("my-security-setup").click();
  const dialog = mona.getByTestId("my-security-dialog");
  // The password shows the QR and the key. (No wrong password or wrong code, not even a wrong first
  // code of the set-up, in the flows before C2: they count against the 5-in-5-minutes budget of the
  // session that C2 spends on the lock — the unit tests refuse them and read the tries left.)
  await dialog.getByTestId("my-security-password").fill(MONA.password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const auth = await shownSecret(mona);
  await mona.getByTestId("sf-code").fill(auth.next());
  await mona.getByTestId("sf-confirm").click();
  state.monaCodes = await saveCodes(mona);
  await mona.getByRole("button", { name: "Done" }).click();
  await expect(mona.getByTestId("my-security-state")).toHaveAttribute("data-state", "on");
  await expect(mona.getByTestId("my-security-codes-left")).toContainText("Recovery codes left: 10");
  state.mona = auth;

  // A new browser: the password, then the code.
  const second = await freshPage(browser);
  await submitPassword(second, MONA.email, MONA.password);
  await expect(second.getByRole("heading", { name: "Two-step sign-in" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(second.getByTestId("sf-step")).toHaveAttribute("data-phase", "code");
  await second.getByTestId("sf-code").fill(auth.next());
  await second.getByTestId("sf-verify").click();
  await home(second);
  await second.context().close();

  // And with a recovery code: it signs in, and nine are left.
  const third = await freshPage(browser);
  await submitPassword(third, MONA.email, MONA.password);
  await third.getByTestId("sf-use-recovery").click();
  const recovery = state.monaCodes[0] ?? "";
  await third.getByTestId("sf-recovery-code").fill(recovery.toLowerCase().replace(/-/g, " "));
  await third.getByTestId("sf-recovery-sign-in").click();
  await home(third);
  await third.goto("/settings/my-security");
  await expect(third.getByTestId("my-security-codes-left")).toContainText(
    "Recovery codes left: 9",
    { timeout: 20_000 },
  );
  await third.context().close();
});

test("B: the policy «Managers and administrators»: enrol_first, a technician untouched, a second manager enrolled at sign-in", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await adminPage.goto("/settings/security");
  await expect(adminPage.getByTestId("sf-admin")).toBeVisible({ timeout: 20_000 });
  const policy = adminPage.getByTestId("sf-policy");
  await expect(policy).toBeEnabled();
  // The administrator has no factor yet: the policy would ask one of them.
  await policy.selectOption("managers");
  await expect(adminPage.getByTestId("sf-admin")).toContainText(
    "Set up two-step sign-in for yourself first (Sign-in security).",
  );

  // Set up for the administrator (Sign-in security), then the policy goes through.
  await adminPage.goto("/settings/my-security");
  await adminPage.getByTestId("my-security-setup").click();
  const dialog = adminPage.getByTestId("my-security-dialog");
  await dialog.getByTestId("my-security-password").fill(ADMIN_PASSWORD);
  await dialog.getByRole("button", { name: "Continue" }).click();
  const adminAuth = await shownSecret(adminPage);
  await adminPage.getByTestId("sf-code").fill(adminAuth.next());
  await adminPage.getByTestId("sf-confirm").click();
  await saveCodes(adminPage);
  await adminPage.getByRole("button", { name: "Done" }).click();
  await expect(adminPage.getByTestId("my-security-state")).toHaveAttribute("data-state", "on");
  state.admin = adminAuth;

  await adminPage.goto("/settings/security");
  await expect(adminPage.getByTestId("sf-policy")).toBeEnabled({ timeout: 20_000 });
  await adminPage.getByTestId("sf-policy").selectOption("managers");
  await expect(adminPage.getByTestId("sf-policy")).toHaveValue("managers");
  await expect(adminPage.getByTestId("sf-admin")).not.toContainText("yourself first");
  // The table: Mona has it, Tom does not and is not asked, Max is asked.
  const rowOf = (name: string) =>
    adminPage.locator('[data-testid="sf-person-row"]', { hasText: name });
  await expect(rowOf(MONA.name)).toHaveAttribute("data-state", "on");
  await expect(rowOf(TOM.name)).toHaveAttribute("data-state", "off");
  await expect(rowOf(MAX.name)).toHaveAttribute("data-state", "off");

  // A technician still signs in without a step.
  const tom = await freshPage(browser);
  await submitPassword(tom, TOM.email, TOM.password);
  await home(tom);
  await expect(tom.getByTestId("sf-step")).toHaveCount(0);
  await tom.context().close();

  // A second manager is taken through the set-up at sign-in.
  const max = await freshPage(browser);
  await submitPassword(max, MAX.email, MAX.password);
  await expect(max.getByRole("heading", { name: "Set up two-step sign-in" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    max.getByText("Your organization requires a second step for your role."),
  ).toBeVisible();
  const maxAuth = await shownSecret(max);
  await max.getByTestId("sf-code").fill(maxAuth.next());
  await max.getByTestId("sf-confirm").click();
  // The session is not applied before the codes are saved.
  await expect(max.getByTestId("sf-codes")).toBeVisible();
  await expect(max.getByTestId("sf-codes-continue")).toBeDisabled();
  expect(new URL(max.url()).pathname).toBe("/sign-in");
  await saveCodes(max);
  await max.getByTestId("sf-codes-continue").click();
  await home(max);
  await max.context().close();
  await adminPage.reload();
  await expect(rowOf(MAX.name)).toHaveAttribute("data-state", "on", { timeout: 20_000 });
  // The administrators are told which factor was set up at the password step, and from where.
  const maxRow = adminPage.getByRole("row", { name: new RegExp(MAX.name) });
  await expect(maxRow.getByTestId("sf-setup-at-sign-in")).toContainText(
    /Two-step sign-in set up at sign-in, from \S+/,
  );
  // … and not the one Mona set up under Sign-in security.
  const monaRow = adminPage.getByRole("row", { name: new RegExp(MONA.name) });
  await expect(monaRow.getByTestId("sf-setup-at-sign-in")).toHaveCount(0);
});

test("C1: the lost phone — a recovery code and «set up a new phone»", async ({ browser }) => {
  test.setTimeout(200_000);
  const sessionToken = (page: Page) =>
    page.evaluate(() => localStorage.getItem("lkup.session_token") ?? "");
  const sessionStatus = async (page: Page, token: string): Promise<number> =>
    (
      await page.request.get("/api/session", { headers: { Authorization: `Bearer ${token}` } })
    ).status();
  const oldToken = await sessionToken(monaPage);
  expect(await sessionStatus(monaPage, oldToken)).toBe(200);
  const lost = await freshPage(browser);
  await submitPassword(lost, MONA.email, MONA.password);
  await lost.getByTestId("sf-use-recovery").click();
  await lost.getByTestId("sf-recovery-code").fill(state.monaCodes[1] ?? "");
  await lost.getByTestId("sf-recovery-replace").click();
  // A new QR, a new key: the old authenticator is dead.
  await expect(lost.getByRole("heading", { name: "Set up two-step sign-in" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(lost.getByText("Set up the authenticator app on your new phone.")).toBeVisible();
  const fresh = await shownSecret(lost);
  expect(fresh.secret).not.toBe(state.mona?.secret);
  // Until the new phone is confirmed the other sessions of the person stay.
  expect(await sessionStatus(monaPage, oldToken)).toBe(200);
  await lost.getByTestId("sf-code").fill(fresh.next());
  await lost.getByTestId("sf-confirm").click();
  state.monaCodes = await saveCodes(lost);
  await lost.getByTestId("sf-codes-continue").click();
  await home(lost);
  state.mona = fresh;
  // The confirmed phone signed every other session of Mona out: the browser of flow A is one.
  expect(await sessionStatus(monaPage, oldToken)).toBe(401);
  expect(await sessionStatus(lost, await sessionToken(lost))).toBe(200);
  // The new browser is Mona's page from here on.
  await monaPage.context().close();
  monaPage = lost;
});

test("E: a client that cannot take the step is told to update, and gets no session", async ({
  page,
}) => {
  const keys = await generateKeyPair();
  const res = await page.request.post("/api/sign-in", {
    data: {
      login: MONA.email,
      password: MONA.password,
      node: {
        node_id: ulid(Date.now(), Math.random),
        public_key: keys.publicKeyB64,
        kind: "browser",
        label: "old client",
      },
    },
  });
  expect(res.status()).toBe(426);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ error: "client_too_old", min_client_version: "0.18.0" });
  expect(body.token).toBeUndefined();
  // a technician needs no step: the same request is a session
  const keys2 = await generateKeyPair();
  const tom = await page.request.post("/api/sign-in", {
    data: {
      login: TOM.email,
      password: TOM.password,
      node: {
        node_id: ulid(Date.now(), Math.random),
        public_key: keys2.publicKeyB64,
        kind: "browser",
        label: "old client",
      },
    },
  });
  expect(tom.status()).toBe(200);
});

test("D: passkeys — added at the passkey address, used to sign in; the IP address has no button and says where passkeys work", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const auth = state.mona;
  if (!auth) throw new Error("no authenticator from the earlier flows");

  // The administrator names `localhost` (a name of the server's certificate) the passkey address.
  await adminPage.goto("/settings/security");
  const address = adminPage.getByTestId("sf-passkey-address");
  await expect(address.locator('option[value="localhost"]')).toHaveCount(1, { timeout: 20_000 });
  await expect(address).toBeEnabled();
  await address.selectOption("localhost");
  await expect(address).toHaveValue("localhost");
  await adminPage.reload();
  await expect(adminPage.getByTestId("sf-passkey-address")).toHaveValue("localhost", {
    timeout: 20_000,
  });

  // Mona at the passkey address: another origin, so another browser storage and a sign-in of its own.
  const mona = await freshPage(browser, SF_PASSKEY_URL);
  await submitPassword(mona, MONA.email, MONA.password);
  await expect(mona.getByTestId("sf-step")).toHaveAttribute("data-phase", "code", {
    timeout: 20_000,
  });
  // She has no passkey yet: no button.
  await expect(mona.getByTestId("sf-use-passkey")).toHaveCount(0);
  await mona.getByTestId("sf-code").fill(auth.next());
  await mona.getByTestId("sf-verify").click();
  await home(mona);

  // A virtual authenticator (CTAP2, internal, user-verifying), answering every prompt.
  const cdp = await mona.context().newCDPSession(mona);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  // Add a passkey: password and a code, a name, the browser's prompt.
  await mona.goto("/settings/my-security");
  await expect(mona.getByTestId("my-security-state")).toHaveAttribute("data-state", "on", {
    timeout: 20_000,
  });
  await expect(mona.getByTestId("passkey-none")).toBeVisible();
  await expect(mona.getByTestId("passkey-elsewhere")).toHaveCount(0);
  await mona.getByTestId("passkey-add").click();
  const dialog = mona.getByTestId("my-security-dialog");
  await dialog.getByTestId("my-security-password").fill(MONA.password);
  await dialog.getByTestId("my-security-proof").fill(auth.next());
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(mona.getByTestId("passkey-name")).toBeVisible({ timeout: 20_000 });
  await mona.getByTestId("passkey-name").fill("E2E virtual key");
  await mona.getByTestId("passkey-create").click();
  const row = mona.getByTestId("passkey-row");
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await expect(row).toContainText("E2E virtual key");
  await expect(row).toContainText("Never used");
  await expect(mona.getByTestId("passkey-note")).toHaveText("Passkey added.");

  // Sign out, then the password and «Use a passkey» (no code typed).
  await expect(mona.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 15_000 });
  await (await signOutRow(mona)).click();
  await mona.waitForURL((url) => url.pathname === "/sign-in");
  await submitPassword(mona, MONA.email, MONA.password);
  const usePasskey = mona.getByTestId("sf-use-passkey");
  await expect(usePasskey).toBeVisible({ timeout: 20_000 });
  await usePasskey.click();
  await home(mona);
  await expect(mona.getByTestId("avatar-menu")).toBeVisible({ timeout: 20_000 });
  await mona.goto("/settings/my-security");
  await expect(mona.getByTestId("passkey-row")).not.toContainText("Never used", {
    timeout: 20_000,
  });

  // The audit says the sign-in was by passkey, and holds nothing of the passkey's key material.
  const audit = await api(adminPage, "get", "/api/admin/audit?limit=1000");
  const events = (audit.body.events ?? []) as Array<{ what: string; detail: unknown }>;
  const by = (factor: string) =>
    events.filter(
      (e) => e.what === "sign_in" && JSON.stringify(e.detail).includes(`"factor":"${factor}"`),
    );
  expect(by("passkey")).toHaveLength(1);
  expect(events.some((e) => e.what === "passkey_added")).toBe(true);
  await mona.context().close();

  // The same person at the IP address: the step has no button (passkeys cannot work there), and
  // Sign-in security says where they do, with a link to this page at that address.
  const ip = await freshPage(browser, SF_URL);
  await submitPassword(ip, MONA.email, MONA.password);
  await expect(ip.getByTestId("sf-step")).toHaveAttribute("data-phase", "code", {
    timeout: 20_000,
  });
  await expect(ip.getByTestId("sf-use-passkey")).toHaveCount(0);
  await ip.getByTestId("sf-code").fill(auth.next());
  await ip.getByTestId("sf-verify").click();
  await home(ip);
  await ip.goto("/settings/my-security");
  const elsewhere = ip.getByTestId("passkey-elsewhere");
  await expect(elsewhere).toBeVisible({ timeout: 20_000 });
  await expect(elsewhere).toContainText(`Passkeys work at ${SF_PASSKEY_URL};`);
  await expect(ip.getByTestId("passkey-elsewhere-link")).toHaveAttribute(
    "href",
    `${SF_PASSKEY_URL}/settings/my-security`,
  );
  await expect(ip.getByTestId("passkey-add")).toHaveCount(0);
  await expect(ip.getByTestId("passkey-row")).toHaveCount(1);
  await ip.context().close();
});

test("C2: ten wrong codes over the two routes lock the codes; the administrator sees it, Reset clears it, the audit has the rows", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const auth = state.mona;
  if (!auth) throw new Error("no authenticator from the earlier flows");

  // Five wrong codes from Mona's own session (Sign-in security → Replace authenticator): the per-
  // person limit of that route is 5 in 5 minutes.
  await monaPage.goto("/settings/my-security");
  await monaPage.getByTestId("my-security-replace").click();
  const dialog = monaPage.getByTestId("my-security-dialog");
  await dialog.getByTestId("my-security-password").fill(MONA.password);
  for (let i = 0; i < 5; i++) {
    await dialog.getByTestId("my-security-proof").fill(auth.wrong());
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(dialog.getByRole("alert")).toContainText("That code is not right");
  }
  await dialog.getByRole("button", { name: "Cancel" }).first().click();

  // Five more at the sign-in step: the tenth in a row locks the app's codes.
  const attacker = await freshPage(browser);
  await submitPassword(attacker, MONA.email, MONA.password);
  await expect(attacker.getByTestId("sf-step")).toHaveAttribute("data-phase", "code", {
    timeout: 20_000,
  });
  for (let i = 0; i < 5; i++) {
    await attacker.getByTestId("sf-code").fill(auth.wrong());
    await attacker.getByTestId("sf-verify").click();
    await expect(attacker.getByRole("alert")).toContainText("That code is not right");
  }
  await expect(attacker.getByRole("alert")).toContainText("(0 tries left)");
  await attacker.context().close();

  // Mona's page says so; the administrator's table too.
  await monaPage.goto("/settings/my-security");
  await expect(monaPage.getByTestId("my-security-state")).toHaveAttribute("data-state", "locked", {
    timeout: 20_000,
  });
  await expect(monaPage.getByTestId("my-security-locked")).toContainText("blocked");
  await adminPage.goto("/settings/security");
  const row = adminPage.locator('[data-testid="sf-person-row"]', { hasText: MONA.name });
  await expect(row).toHaveAttribute("data-state", "locked", { timeout: 20_000 });

  // Reset: asked first — the administrator's own password and code, the box ticked — then the row
  // goes off and Mona is signed out on every device.
  const monaToken = await monaPage.evaluate(() => localStorage.getItem("lkup.session_token") ?? "");
  expect(
    (
      await monaPage.request.get("/api/session", {
        headers: { Authorization: `Bearer ${monaToken}` },
      })
    ).status(),
  ).toBe(200);
  const adminAuth = state.admin;
  if (!adminAuth) throw new Error("no authenticator of the administrator");
  const tableRow = adminPage.getByRole("row", { name: new RegExp(MONA.name) });
  await tableRow.getByTestId("sf-reset").click();
  const confirm = adminPage.getByTestId("sf-reset-confirm");
  await expect(confirm).toContainText(`Reset two-step sign-in for ${MONA.name}?`);
  // «Sign this person out on every device» is ticked by default; Reset waits for the proof.
  await expect(confirm.getByTestId("sf-reset-signout")).toBeChecked();
  await expect(confirm.getByTestId("sf-reset-password")).toBeVisible({ timeout: 20_000 });
  await expect(confirm.getByTestId("sf-reset-proof")).toBeVisible();
  await expect(confirm.getByTestId("sf-reset-do")).toBeDisabled();
  // a wrong password is said inside the dialog and resets nothing
  await confirm.getByTestId("sf-reset-password").fill("not the password");
  await confirm.getByTestId("sf-reset-proof").fill(adminAuth.wrong());
  await confirm.getByTestId("sf-reset-do").click();
  await expect(confirm.getByRole("alert")).toContainText("That is not your password.");
  await expect(row).toHaveAttribute("data-state", "locked");
  await confirm.getByTestId("sf-reset-password").fill(ADMIN_PASSWORD);
  await confirm.getByTestId("sf-reset-proof").fill(adminAuth.next());
  await confirm.getByTestId("sf-reset-do").click();
  await expect(row).toHaveAttribute("data-state", "off", { timeout: 20_000 });
  expect(
    (
      await monaPage.request.get("/api/session", {
        headers: { Authorization: `Bearer ${monaToken}` },
      })
    ).status(),
  ).toBe(401);

  // The audit: the rows of the lock, the recovery codes and the reset, each in words.
  await adminPage.reload();
  const log = adminPage.getByRole("table", { name: "Audit log" });
  await expect(log).toContainText("Two-step codes blocked", { timeout: 20_000 });
  await expect(log).toContainText("Two-step sign-in reset");
  await expect(log).toContainText("Recovery code used");
  await expect(log).toContainText("Two-step sign-in set up");
  await expect(log).toContainText("Two-step code refused");
  await expect(log).toContainText("Two-step policy changed");
  // and no code, key or handle is in any detail
  const events = await api(adminPage, "get", "/api/admin/audit?limit=1000");
  const text = JSON.stringify(events.body);
  for (const code of state.monaCodes) expect(text).not.toContain(code);
  expect(text).not.toContain(auth.secret);
});
