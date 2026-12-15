// The plant's Wi-Fi and the notification channel line (contracts §177), against the real server, in
// the smoke project with people of its own: an administrator Ada (a desktop browser) and a technician
// Tom (a phone-sized browser profile).
//
// 1. Tom opens Settings → My notifications. Under «How this device is reached» his page says «In this
//    browser while it is open» (the server lists his open page as an `app` stream and the page
//    reads it back), and under «Plant Wi-Fi» that no network is named yet.
// 2. Ada opens Settings → Organization, edits the site and adds a network with Add network (a second
//    one with Enter, then removes it), and saves. The Sites table shows the name in its Wi-Fi column
//    and the edit form shows it again as a chip.
// 3. Tom's page, without a reload, names the network under «Plant Wi-Fi», beside the site, and still
//    says «In this browser while it is open» — a phone service (J.4 / J.5) and the relay (J.7) do not
//    exist yet, so no line says local push or internet push.
// 4. The technician's own replica holds the list on the site, as written.

import { expect, test } from "@playwright/test";
import {
  adminCall,
  browserFor,
  createPerson,
  PHONE,
  sessionToken,
  usePilot,
} from "./pilot/pilot.ts";
import { SMOKE_ADMIN_FILE } from "./smoke-env.ts";
import { hooks, waitForConfirmed } from "./sync/browser.ts";

/** The smoke server (playwright.config.ts moves it with `LKUP_E2E_PORT`). */
const SMOKE_URL = `https://127.0.0.1:${Number(process.env.LKUP_E2E_PORT ?? 8420)}`;
const rig = usePilot("SWF", SMOKE_URL, SMOKE_ADMIN_FILE);

interface Plant {
  sites: Array<{ id: string; name: string }>;
}

test("an administrator names the plant's Wi-Fi in Sites; the technician's My notifications names it and reads how the browser is reached", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = rig();
  const tag = p.tag;
  const plant = await adminCall<Plant>(p, "GET", "/api/admin/plant");
  const siteName = plant.sites.find((s) => s.id === p.site_id)?.name;
  if (!siteName) throw new Error("the pilot site has no name");
  const ssid = `Plant-${tag}`;
  const discarded = `Guest-${tag}`;
  const adaId = await createPerson(p, `Ada ${tag}`, "admin");
  const tomId = await createPerson(p, `Tom ${tag}`, "technician");
  const ada = await browserFor(browser, p, adaId);
  const tom = await browserFor(browser, p, tomId, PHONE);
  try {
    // 1. Tom's page: reached while it is open; no network named yet.
    await tom.page.goto("/settings/my-notifications");
    const section = tom.page.getByTestId("notify-channel-section");
    await expect(section.getByRole("heading", { name: "How this device is reached" })).toBeVisible({
      timeout: 30_000,
    });
    const line = section.getByTestId("notify-channel");
    await expect(line).toHaveText("In this browser while it is open", { timeout: 30_000 });
    await expect(line).toHaveAttribute("data-kind", "none");
    await expect(section.getByRole("heading", { name: "Plant Wi-Fi" })).toBeVisible();
    await expect(section.getByTestId("plant-wifi")).toHaveCount(0);
    await expect(section.getByTestId("plant-wifi-none")).toContainText(
      "An administrator adds it under Settings → Organization → Sites.",
    );
    // the server agrees: one stream of his, an open page
    const token = await sessionToken(tom.page);
    const res = await tom.page.request.get("/api/session/notifications", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status(), "GET /api/session/notifications").toBe(200);
    expect(
      ((await res.json()) as { streams: Array<{ via: string }> }).streams.map((s) => s.via),
    ).toEqual(["app"]);

    // 2. Ada names the network in Settings → Organization → Sites.
    await ada.page.goto("/settings/organization");
    const sites = ada.page.getByRole("table", { name: "Sites" });
    const row = sites.getByRole("row").filter({
      has: ada.page.getByRole("cell", { name: siteName, exact: true }),
    });
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await row.getByRole("button", { name: "Edit" }).click();
    const form = ada.page.getByRole("form", { name: "Edit site" });
    const box = form.getByTestId("site-wifi");
    const input = box.getByLabel(/^Plant Wi-Fi networks/);
    await input.fill(ssid);
    await box.getByRole("button", { name: "Add network" }).click();
    await expect(box.getByTestId("site-wifi-chip")).toHaveText([`${ssid}×`]);
    await input.fill(discarded);
    await input.press("Enter");
    await expect(box.getByTestId("site-wifi-chip")).toHaveCount(2);
    await expect(form).toBeVisible(); // Enter added the name; it did not save the form
    await box.getByRole("button", { name: `Remove ${discarded}` }).click();
    await expect(box.getByTestId("site-wifi-chip")).toHaveText([`${ssid}×`]);
    await form.getByRole("button", { name: "Save site" }).click();
    await expect(ada.page.getByTestId("site-form")).toHaveCount(0);
    await waitForConfirmed(ada.page);
    await expect(row).toContainText(ssid);
    // the form shows it again as a chip
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(
      ada.page.getByRole("form", { name: "Edit site" }).getByTestId("site-wifi-chip"),
    ).toHaveText([`${ssid}×`]);

    // 3. Tom's page names it, with no reload, and still reads the browser line.
    const named = tom.page.getByTestId("notify-channel-section").getByTestId("plant-wifi");
    await expect(named).toContainText(ssid, { timeout: 30_000 });
    await expect(named).toContainText(siteName);
    await expect(named).not.toContainText(discarded);
    await expect(tom.page.getByTestId("plant-wifi-none")).toHaveCount(0);
    await expect(tom.page.getByTestId("notify-channel")).toHaveText(
      "In this browser while it is open",
    );

    // 4. His own replica holds the list on the site.
    const held = await hooks(tom.page).get("site", p.site_id);
    expect(held, "the site in Tom's replica").toMatchObject({ fields: { wifi_ssids: [ssid] } });
  } finally {
    await ada.context.close();
    await tom.context.close();
  }
});
