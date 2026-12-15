// Admin screens under Settings (plan 5.5, 5.8, 5.11): the admin adds a technician on the People
// screen, opens the person, creates an invite, and an emulated phone pairs with that code through
// the real `POST /api/pair`. The Devices screen then lists the phone — once the server has
// `GET /api/admin/nodes` (contracts §10, track S); until then that test skips with the reason.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { chooseLanguage, serverOnly, signIn } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { EmulatedNode } from "./sync/node.ts";
import { type SavedNode, Stand } from "./sync/stand.ts";

const INVITE_CODE = /^[A-Z2-7]{4}-[A-Z2-7]{4}$/;

test.beforeEach(async ({ page }) => {
  serverOnly();
  await signIn(page);
});

function smokeAdmin(): SavedNode {
  return JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
}

/**
 * Settings → People → Add person; returns the new person's id from the row link once the server
 * has the person and their role. The row shows as soon as the browser wrote the person locally;
 * the sync round that pushes it may still be under way, and until then the admin API answers
 * `person_not_found` for that id.
 */
async function addPerson(page: Page, name: string, role: string): Promise<string> {
  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: /^People/ })
    .click();
  await expect(page).toHaveURL(/\/settings\/people$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("People");
  await page.getByRole("button", { name: "Add person" }).click();
  const form = page.getByTestId("add-person");
  await form.getByLabel(/^Name/).fill(name);
  await form.getByLabel(/^Role/).selectOption(role);
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toHaveCount(0);
  const link = page.getByRole("table", { name: "People" }).getByRole("link", { name });
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  const id = href?.split("/").pop();
  if (!id) throw new Error(`no person id in ${href}`);
  const admin = smokeAdmin();
  await expect
    .poll(
      async () => {
        try {
          const res = await page.request.get("/api/admin/people", {
            headers: { Authorization: `Bearer ${admin.token}` },
          });
          if (res.status() !== 200) return `GET /api/admin/people: ${res.status()}`;
          const { people } = (await res.json()) as {
            people: { person_id: string; role: string | null }[];
          };
          return people.find((p) => p.person_id === id)?.role ?? null;
        } catch (e) {
          // expect.poll fails at once when the callback throws; a dropped request is one more poll
          return `GET /api/admin/people: ${e instanceof Error ? e.message.split("\n")[0] : e}`;
        }
      },
      { message: `the server has ${name} as ${role}`, timeout: 15_000 },
    )
    .toBe(role);
  return id;
}

test("add a technician, create an invite, pair a phone with the code", async ({
  page,
  baseURL,
}) => {
  const name = `Tech ${Date.now().toString(36)}`;
  const personId = await addPerson(page, name, "technician");
  const row = page
    .getByRole("table", { name: "People" })
    .getByRole("link", { name })
    .locator("xpath=ancestor::tr");
  // the site's name may have been changed by the setup wizard test running alongside
  await expect(row).toContainText(/Technician · /);

  // the person page: the invite button waits until the server has confirmed the person
  await page.getByRole("link", { name }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/people/${personId}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  const create = page.getByRole("button", { name: "Create invite" });
  await expect(create).toBeEnabled({ timeout: 15_000 });
  await create.click();
  const code = (await page.getByTestId("invite-code").textContent())?.trim() ?? "";
  expect(code).toMatch(INVITE_CODE);
  const openInvites = page.getByRole("table", { name: "Open invites" });
  await expect(openInvites.getByRole("button", { name: "Revoke" })).toHaveCount(1);

  // an emulated phone pairs with that code through the real /api/pair
  const stand = await Stand.open(baseURL);
  try {
    const phone = await EmulatedNode.pair(stand, code, { kind: "phone", label: "Tech phone" });
    expect(phone.person_id).toBe(personId);
    expect(phone.role).toBe("technician");
    const again = await stand.call("POST", "/api/pair", {
      body: {
        code,
        node: { node_id: phone.node_id, public_key: phone.keys.publicKeyB64, kind: "phone" },
      },
    });
    expect(again.status, "an invite pairs once").toBe(403);
  } finally {
    await stand.close();
  }

  // the used invite is no longer open
  await page.reload();
  await expect(page.getByRole("table", { name: "Open invites" })).toContainText("No open invites", {
    timeout: 20_000,
  });
});

test("Devices lists a paired phone; this browser is marked and cannot be forgotten", async ({
  page,
  baseURL,
}) => {
  const admin = smokeAdmin();
  const probe = await page.request.get("/api/admin/nodes", {
    headers: { Authorization: `Bearer ${admin.token}` },
  });
  test.skip(probe.status() === 404, "needs GET /api/admin/nodes (contracts §10, track S)");
  expect(probe.status()).toBe(200);

  const name = `Dev ${Date.now().toString(36)}`;
  const personId = await addPerson(page, name, "operator");
  const invite = await page.request.post("/api/admin/invites", {
    headers: { Authorization: `Bearer ${admin.token}` },
    data: { person_id: personId },
  });
  expect(invite.status()).toBe(201);
  const { code } = (await invite.json()) as { code: string };
  const stand = await Stand.open(baseURL);
  const label = `Phone ${Date.now().toString(36)}`;
  try {
    await EmulatedNode.pair(stand, code, { kind: "phone", label });
  } finally {
    await stand.close();
  }

  await page.goto("/settings/devices");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Devices", { timeout: 20_000 });
  const table = page.getByRole("table", { name: "Devices" });
  const phone = table.getByRole("row").filter({ hasText: label });
  await expect(phone).toContainText(name);
  await expect(phone).toContainText("Active");
  await expect(phone.getByRole("button", { name: "Forget" })).toBeVisible();
  const own = table.getByRole("row").filter({ hasText: "This device" });
  await expect(own).toHaveCount(1);
  await expect(own.getByRole("button", { name: "Forget" })).toHaveCount(0);
});

test("Organization shows the numbering hints with the {n} tokens as text, in English and Spanish", async ({
  page,
}) => {
  // The production bundle carries only message ids: a hint the catalog failed to compile would
  // show its id here instead of the text.
  await page.goto("/settings/organization");
  const form = page.getByRole("form", { name: "Organization" });
  await expect(
    form.getByText("Default WO-{n}; {n} is the running number, {n:4} pads it to four digits."),
  ).toBeVisible();
  await expect(
    form.getByText("Default A-{n:4}; used when an asset is created without a code."),
  ).toBeVisible();

  await chooseLanguage(page, "Español");
  const formEs = page.getByRole("form", { name: "Organización" });
  await expect(
    formEs.getByText(
      "Por defecto WO-{n}; {n} es el número correlativo, {n:4} lo rellena a cuatro dígitos.",
    ),
  ).toBeVisible();
  await expect(
    formEs.getByText("Por defecto A-{n:4}; se usa cuando un activo se crea sin código."),
  ).toBeVisible();
});
