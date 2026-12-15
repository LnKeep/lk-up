// Custom roles (contracts §118) against the real server, on the pilot server (the `custom-roles`
// project of playwright.config.ts; the run brings its own tagged people and records). The money part
// of the section is not built in this wave («See costs» is not offered).
//
// 1. An administrator makes «Technician without parts» (a technician with «Use, return and reserve
//    parts» unticked) in Settings → Roles in the browser and gives it to Tom on his Person page.
//    Tom's browser — open on his work order the whole time — loses Use a part… and Reserve… after
//    its next sync, and keeps Start. Tom's other device, an old-style client that sends the
//    consumption itself, is refused `role_switch_off: use_parts`. The administrator ticks the
//    switch again: the browser gets the button back and the same op from a fresh id is accepted.
//    Remove role is refused while Tom holds the role, and names him.
// 2. A station carries the switch: a tablet made a station of the site; Tess, who holds the role,
//    signs in by PIN and finds no Use a part… on her work order; Tim, a plain technician, signs in
//    after her and has it.

import { expect, type Page, test } from "@playwright/test";
import {
  adminCall,
  browserFor,
  createPerson,
  nodeFor,
  type Pilot,
  pairPerson,
  statesOf,
  usePilot,
} from "./pilot/pilot.ts";
import { hooks, waitForConfirmed, waitForRecord } from "./sync/browser.ts";
import type { EmulatedNode } from "./sync/node.ts";
import { workOrder } from "./sync/world.ts";

const pilot = usePilot("CRL");

interface Stock {
  part_id: string;
  storeroom_id: string;
}

/** A part with ten in the site's storeroom, received by the manager `mia` (`who` keeps codes apart). */
async function stock(p: Pilot, mia: EmulatedNode, who: string): Promise<Stock> {
  const part = await mia.write({
    entity: "part",
    kind: "create",
    payload: { site_id: p.site_id, name: `Seal ${who} ${p.tag}`, code: `${p.tag}-${who}` },
  });
  const made = await mia.syncOnce();
  expect(made.push?.rejected ?? []).toEqual([]);
  const room = (await statesOf(mia)).find(
    (s) => s.entity === "storeroom" && s.fields.site_id === p.site_id && !s.fields.deleted_at,
  );
  expect(room, "the site's storeroom").toBeTruthy();
  const storeroom_id = String(room?.entity_id);
  await mia.write({
    entity: "inventory_movement",
    kind: "append",
    payload: {
      site_id: p.site_id,
      part_id: part.entity_id,
      storeroom_id,
      delta: 10,
      reason: "receipt",
      at: Date.now(),
      by: mia.person_id,
    },
  });
  const received = await mia.syncOnce();
  expect(received.push?.rejected ?? []).toEqual([]);
  return { part_id: part.entity_id, storeroom_id };
}

/** A work order of the site assigned to `assignee`, made by `by`; returns its id. */
async function workOrderFor(
  p: Pilot,
  by: EmulatedNode,
  title: string,
  assignee: string,
): Promise<string> {
  const wo = await by.write({
    entity: "work_order",
    kind: "create",
    payload: workOrder({ site_id: p.site_id, title, assignee_id: assignee }),
  });
  const out = await by.syncOnce();
  expect(out.push?.rejected ?? []).toEqual([]);
  return wo.entity_id;
}

/** The page's outbox is empty and nothing it sent was refused. */
async function accepted(page: Page): Promise<void> {
  await waitForConfirmed(page);
  expect(await hooks(page).attention(), "nothing refused").toEqual([]);
}

async function siteName(p: Pilot): Promise<string> {
  const plant = await adminCall<{ sites: Array<{ id: string; name: string }> }>(
    p,
    "GET",
    "/api/admin/plant",
  );
  return plant.sites.find((s) => s.id === p.site_id)?.name ?? "";
}

test("an admin makes «Technician without parts» and gives it to Tom; his browser and an old phone lose parts, ticking it gives them back, Remove role names him", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = pilot();
  const roleName = `Technician without parts ${p.tag}`;
  const tomName = `Tom ${p.tag}`;

  const adminId = await createPerson(p, `Ada ${p.tag}`, "admin");
  const mia = await pairPerson(p, `Mia ${p.tag}`, "manager");
  const tomId = await createPerson(p, tomName, "technician");
  const tomPhone = await nodeFor(p, tomId, "Tom's old phone");
  const goods = await stock(p, mia, "TOM");
  const wo = await workOrderFor(p, mia, `Gearbox ${p.tag}`, tomId);

  // Tom's browser, on his work order: he has Use a part… and Reserve… (the control)
  const tom = await browserFor(browser, p, tomId);
  const admin = await browserFor(browser, p, adminId);
  try {
    await waitForRecord(tom.page, "work_order", wo);
    await tom.page.goto(`/work-orders/${wo}`);
    const parts = tom.page.getByTestId("wo-parts");
    await expect(parts.getByTestId("wo-parts-use")).toBeVisible({ timeout: 30_000 });
    await expect(parts.getByTestId("wo-parts-reserve")).toBeVisible();
    const startBar = tom.page.getByRole("group", { name: "Status actions" });
    await expect(startBar.getByRole("button", { name: "Start", exact: true })).toBeVisible();

    // The administrator: Settings → Roles → Add role, «Use, return and reserve parts» unticked
    await admin.page.goto("/settings/roles/new");
    await admin.page.getByTestId("role-name").fill(roleName);
    await admin.page.getByTestId("switch-use_parts").uncheck();
    await admin.page.getByTestId("role-save").click();
    await expect(admin.page).toHaveURL(/\/settings\/roles$/);
    await expect(admin.page.getByRole("link", { name: roleName })).toBeVisible({
      timeout: 20_000,
    });
    await accepted(admin.page);

    // …and Tom's Person page: the role select lists it under Technician; one membership op
    await admin.page.goto(`/settings/people/${tomId}`);
    const select = admin.page.getByLabel(`Role on ${await siteName(p)}`);
    await select.selectOption({ label: `Technician › ${roleName}` }, { timeout: 30_000 });
    await accepted(admin.page);

    // Tom's browser follows after its next sync: no Use, no Reserve; Start is still there
    await expect(parts.getByTestId("wo-parts-use")).toHaveCount(0, { timeout: 40_000 });
    await expect(parts.getByTestId("wo-parts-reserve")).toHaveCount(0);
    await expect(startBar.getByRole("button", { name: "Start", exact: true })).toBeVisible();

    // An old-style client that sends the consumption itself: refused by the server, with the key
    const consume = () =>
      tomPhone.write({
        entity: "inventory_movement",
        kind: "append",
        payload: {
          site_id: p.site_id,
          part_id: goods.part_id,
          storeroom_id: goods.storeroom_id,
          delta: -1,
          reason: "consumption",
          work_order_id: wo,
          at: Date.now(),
          by: tomId,
        },
      });
    await consume();
    const refused = await tomPhone.syncOnce();
    expect(refused.push?.rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining(
        "role_switch_off: use_parts: this role may not use, return or reserve parts",
      ),
    ]);

    // Remove role is refused while Tom holds it, and names him
    await admin.page.goto("/settings/roles");
    await admin.page.getByRole("link", { name: roleName }).click();
    await admin.page.getByTestId("role-remove").click();
    const sheet = admin.page.getByTestId("role-remove-sheet");
    await expect(sheet.getByTestId("role-in-use")).toContainText(tomName);
    await expect(sheet.getByTestId("role-remove-confirm")).toHaveCount(0);
    await sheet.getByRole("button", { name: "Close" }).first().click();

    // The administrator ticks «Use, return and reserve parts» again
    await admin.page.getByTestId("switch-use_parts").check();
    await admin.page.getByTestId("role-save").click();
    await expect(admin.page).toHaveURL(/\/settings\/roles$/);
    await accepted(admin.page);

    // The device follows after its sync, and the same op from a fresh id is accepted
    await expect(parts.getByTestId("wo-parts-use")).toBeVisible({ timeout: 40_000 });
    await expect(parts.getByTestId("wo-parts-reserve")).toBeVisible();
    await consume();
    const again = await tomPhone.syncOnce();
    expect(again.push?.rejected ?? []).toEqual([]);
  } finally {
    await tom.context.close();
    await admin.context.close();
  }
});

test("a station carries the switch: the technician who holds the role finds no Use a part…, a plain one does", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const p = pilot();
  const roleName = `Station without parts ${p.tag}`;
  const tessName = `Tess ${p.tag}`;
  const timName = `Tim ${p.tag}`;

  const boss = await pairPerson(p, `Boss ${p.tag}`, "admin");
  const mia = await pairPerson(p, `Mia2 ${p.tag}`, "manager");
  const tessId = await createPerson(p, tessName, "technician");
  const timId = await createPerson(p, timName, "technician");
  for (const [id, pin] of [
    [tessId, "2468"],
    [timId, "1357"],
  ] as const) {
    await adminCall(p, "POST", `/api/admin/people/${id}/pin`, { pin });
  }
  await stock(p, mia, "STN");
  await workOrderFor(p, mia, `Valve Tess ${p.tag}`, tessId);
  await workOrderFor(p, mia, `Valve Tim ${p.tag}`, timId);

  // the role, made and given by the administrator's phone (the browser path is test 1)
  const role = await boss.write({
    entity: "custom_role",
    kind: "create",
    payload: { name: roleName, base_role: "technician", switches: ["use_parts"] },
  });
  await boss.syncOnce();
  const memberships = (await statesOf(boss)).filter(
    (s) => s.entity === "membership" && s.fields.person_id === tessId && !s.fields.deleted_at,
  );
  expect(memberships).toHaveLength(1);
  await boss.write({
    entity: "membership",
    entity_id: memberships[0]?.entity_id,
    kind: "update",
    payload: { role: "technician", custom_role_id: role.entity_id },
  });
  const given = await boss.syncOnce();
  expect(given.push?.rejected ?? []).toEqual([]);

  // a tablet made a station of the site by an administrator
  const tabletAdmin = await createPerson(p, `Tablet admin ${p.tag}`, "admin");
  const tablet = await browserFor(browser, p, tabletAdmin);
  try {
    const page = tablet.page;
    await page.goto("/settings/devices");
    const own = page
      .getByRole("table", { name: "Devices" })
      .getByRole("row")
      .filter({ hasText: "This device" });
    await own.getByRole("button", { name: "Make this a station" }).click();
    const dialog = page.getByTestId("station-dialog");
    await dialog.getByTestId("station-site-select").selectOption(p.site_id);
    await dialog.getByTestId("station-confirm").click();
    await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });

    const pinIn = async (name: string, pin: string) => {
      await page.getByTestId("station-tile").filter({ hasText: name }).click();
      await expect(page.getByTestId("station-pad")).toContainText(name);
      await page.getByTestId("station-pin").fill(pin);
      await page.getByTestId("station-pin-ok").click();
      await page.waitForURL((url) => url.pathname === "/", { timeout: 20_000 });
      await expect(page.getByTestId("station-signed-in")).toContainText(name);
    };
    const openWorkOrder = async (title: string) => {
      await page.getByRole("link").filter({ hasText: title }).first().click({ timeout: 40_000 });
      await expect(page.getByTestId("wo-parts")).toBeVisible({ timeout: 30_000 });
    };

    // Tess holds «Technician without parts»: her work order has no Use, no Reserve; Start stays
    await pinIn(tessName, "2468");
    await openWorkOrder(`Valve Tess ${p.tag}`);
    const startBar = page.getByRole("group", { name: "Status actions" });
    await expect(startBar.getByRole("button", { name: "Start", exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("wo-parts-use")).toHaveCount(0);
    await expect(page.getByTestId("wo-parts-reserve")).toHaveCount(0);
    await page.getByTestId("station-sign-out").click();
    await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });

    // Tim, a plain technician, signs in next: Use a part… is there (the control)
    await pinIn(timName, "1357");
    await openWorkOrder(`Valve Tim ${p.tag}`);
    await expect(page.getByTestId("wo-parts-use")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("station-sign-out").click();
    await page.waitForURL((url) => url.pathname === "/station", { timeout: 20_000 });

    // Stop station mode so the pilot server's device list is as it was (the audit names the node)
    const audit = await adminCall<{
      events: Array<{ who: string | null; what: string; detail: Record<string, unknown> | null }>;
    }>(p, "GET", "/api/admin/audit?limit=1000");
    const made = audit.events.find((e) => e.what === "station_made" && e.who === tabletAdmin);
    if (made?.detail?.node_id) {
      await adminCall(p, "DELETE", `/api/admin/nodes/${String(made.detail.node_id)}/station`);
    }
  } finally {
    await tablet.context.close();
  }
});
