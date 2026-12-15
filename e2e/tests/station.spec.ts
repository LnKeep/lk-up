// Station mode (contracts §90) against the real server: an administrator signs in on a tablet and
// makes it a station of the site from Settings → Devices («Make this a station»); the tablet
// shows the station screen with the tiles of the site's people. Ann (technician) taps her tile,
// a wrong PIN is refused, the right one opens her simplified home with «Signed in: Ann»; she
// reports a problem and signs out. Bob (operator) signs in after her. The audit says who pressed
// on which station, the report is Ann's, and a refused PIN is there.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { serverOnly, signInWith } from "./helpers.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import type { SavedNode } from "./sync/stand.ts";

const RUN = Date.now().toString(36).toUpperCase();
const ANN = `Ann ${RUN}`;
const BOB = `Bob ${RUN}`;

function auth() {
  const admin = JSON.parse(readFileSync(SMOKE_ADMIN_FILE, "utf8")) as SavedNode;
  return { Authorization: `Bearer ${admin.token}` };
}

async function person(page: Page, name: string, role: string, pin?: string): Promise<string> {
  const created = await page.request.post("/api/admin/people", {
    headers: auth(),
    data: { name, role },
  });
  expect(created.status(), "POST /api/admin/people").toBe(201);
  const { person_id } = (await created.json()) as { person_id: string };
  if (pin) {
    const set = await page.request.post(`/api/admin/people/${person_id}/pin`, {
      headers: auth(),
      data: { pin },
    });
    expect(set.status(), "POST /api/admin/people/:id/pin").toBe(204);
  }
  return person_id;
}

interface AuditRow {
  who: string | null;
  what: string;
  node: string | null;
  detail: Record<string, unknown> | null;
}

async function audit(page: Page): Promise<AuditRow[]> {
  const res = await page.request.get("/api/admin/audit?limit=1000", { headers: auth() });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { events: AuditRow[] }).events;
}

async function pinIn(page: Page, name: string, pin: string): Promise<void> {
  await page.getByTestId("station-tile").filter({ hasText: name }).click();
  await expect(page.getByTestId("station-pad")).toContainText(name);
  await page.getByTestId("station-pin").fill(pin);
  await page.getByTestId("station-pin-ok").click();
}

test.beforeEach(() => {
  serverOnly();
});

test("an admin makes this tablet a station; two people sign in by PIN in turn; the audit says who pressed", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const ann = await person(page, ANN, "technician", "2468");
  const bob = await person(page, BOB, "operator", "1357");
  const tablet = await person(page, `Tablet admin ${RUN}`, "admin");
  const invite = await page.request.post("/api/admin/invites", {
    headers: auth(),
    data: { person_id: tablet },
  });
  expect(invite.status()).toBe(201);
  const people = (await (
    await page.request.get("/api/admin/people", { headers: auth() })
  ).json()) as { people: Array<{ person_id: string; site_ids: string[] }> };
  const site = people.people.find((p) => p.person_id === ann)?.site_ids[0] ?? "";

  // The administrator, signed in on the tablet, makes it a station of Ann's site.
  await signInWith(page, ((await invite.json()) as { code: string }).code);
  await page.goto("/settings/devices");
  const own = page.getByRole("table", { name: "Devices" }).getByRole("row").filter({
    hasText: "This device",
  });
  await own.getByRole("button", { name: "Make this a station" }).click();
  const dialog = page.getByTestId("station-dialog");
  await dialog.getByTestId("station-site-select").selectOption(site);
  await dialog.getByTestId("station-confirm").click();

  // The tablet is a station now: the tiles of the site's people with a PIN.
  await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });
  await expect(page.getByTestId("station-page")).toBeVisible();
  await expect(page.getByTestId("station-tile").filter({ hasText: ANN })).toBeVisible();
  await expect(page.getByTestId("station-tile").filter({ hasText: BOB })).toBeVisible();
  // the admin who made it has no tile (no PIN, not an operator or technician)
  await expect(page.getByTestId("station-tile").filter({ hasText: "Tablet admin" })).toHaveCount(0);

  // Ann: a wrong PIN, then hers.
  await pinIn(page, ANN, "0000");
  await expect(page.getByTestId("station-message")).toHaveText("That PIN is not right.");
  await page.getByTestId("station-pin").fill("2468");
  await page.getByTestId("station-pin-ok").click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
  await expect(page.getByTestId("station-signed-in")).toContainText(`Signed in: ${ANN}`);
  await expect(page.getByTestId("station-tile-work")).toBeVisible();
  await expect(page.getByTestId("station-tile-scan")).toBeVisible();

  // She reports a problem from the station; it is numbered by the server.
  const title = `E2E ${RUN} station leak`;
  await page.getByTestId("station-tile-report").click();
  const report = page.getByRole("form", { name: "Report a problem" });
  await report.getByLabel("What is wrong?").fill(title);
  await report.getByRole("button", { name: "Send report" }).click();
  await page.waitForURL(/\/requests\/[0-9A-HJKMNP-TV-Z]{26}$/);
  await expect(page.getByText(/^REQ-\d+$/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("unsynced-badge")).toHaveCount(0, { timeout: 20_000 });

  // Sign out: back to the tiles; Bob signs in next.
  await page.getByTestId("station-sign-out").click();
  await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });
  await pinIn(page, BOB, "1357");
  await page.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
  await expect(page.getByTestId("station-signed-in")).toContainText(`Signed in: ${BOB}`);
  await page.getByTestId("station-sign-out").click();
  await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });

  // The audit: the station made, a refused PIN, both sign-ins on the station's node, sign-outs.
  const events = await audit(page);
  const made = events.find(
    (e) => e.what === "station_made" && e.who === tablet && e.detail?.site_id === site,
  );
  expect(made, "station_made").toBeTruthy();
  const station = String(made?.detail?.node_id);
  expect(
    events.find(
      (e) =>
        e.what === "station_sign_in_failed" && e.node === station && e.detail?.person_id === ann,
    ),
    "the wrong PIN",
  ).toBeTruthy();
  for (const who of [ann, bob]) {
    expect(
      events.find((e) => e.what === "station_sign_in" && e.who === who && e.node === station),
      `station_sign_in ${who}`,
    ).toBeTruthy();
    expect(
      events.find(
        (e) =>
          e.what === "station_sign_out" &&
          e.who === who &&
          e.node === station &&
          e.detail?.reason === "button",
      ),
      `station_sign_out ${who}`,
    ).toBeTruthy();
  }

  // The report is Ann's.
  const exported = await page.request.get("/api/export/requests.json", { headers: auth() });
  expect(exported.status()).toBe(200);
  const rows = ((await exported.json()) as { rows: Array<Record<string, unknown>> }).rows;
  const row = rows.find((r) => r.title === title);
  expect(row?.reporter_id, "the report's reporter").toBe(ann);

  // Stop station mode: the device is ordinary again (the station screen says so).
  const stop = await page.request.delete(`/api/admin/nodes/${station}/station`, {
    headers: auth(),
  });
  expect(stop.status()).toBe(204);
  await page.reload();
  await expect(page.getByTestId("station-problem")).toContainText("This device is not a station", {
    timeout: 20_000,
  });
});
