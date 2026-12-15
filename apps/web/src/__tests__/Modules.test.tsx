// The Parts module switch (contracts §45 item 6): `org.settings.modules.parts` off hides the
// parts pages behind "Parts are turned off for this organization" (a manager gets the link to
// Settings), the Parts used and Spare parts sections of the work-order and asset pages, and the
// admin turns it off and on from Settings → Modules (contracts §95.1 moved the switches from the
// Organization page to a page of their own), each a `settings` write that keeps the other keys.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { ModulesPage } from "../pages/settings/ModulesPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

/** The stand's org row, as the authority holds it. */
function orgOf(rig: { authority: Rig["authority"] }) {
  const org = [...rig.authority.store.scan("org")][0];
  if (!org) throw new Error("the stand has no org");
  return org;
}

/** The system admin writes `org.settings` (the switch an admin flipped on another device). */
async function setSettings(rig: Rig, settings: Record<string, unknown>): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("org", orgOf(rig).entity_id, "update", { settings }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
    <Route path="/settings/modules" element={<h1>Module settings</h1>} />
  </Routes>
);

describe("Parts module (contracts §45)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("/parts says the module is off; a technician gets no link, a manager the way to Settings", async () => {
    const tech = await createRig(460, "technician");
    await setSettings(tech, { modules: { parts: false } });
    const first = render(<tech.App path="/parts">{ROUTES}</tech.App>);
    const off = await screen.findByTestId("parts-off", {}, SLOW);
    expect(off.textContent).toContain("Parts are turned off for this organization");
    expect(within(off).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "Parts" })).toBeNull();
    first.unmount();
    clearSessionToken();

    const manager = await createRig(461, "manager");
    await setSettings(manager, { modules: { parts: false }, anonymous_reports: false });
    render(<manager.App path="/parts">{ROUTES}</manager.App>);
    const link = await screen.findByRole("link", { name: "Turn Parts on in Settings" }, SLOW);
    expect(link.getAttribute("href")).toBe("/settings/modules");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "Module settings" })).toBeTruthy();
  });

  it("hides Parts used on the work order and Spare parts on the asset while off", async () => {
    const rig = await createRig(462, "technician");
    const assetId = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "A-0001",
      kind: "machine",
      status: "operational",
    });
    const woId = await seedWorkOrder(rig, { asset_id: assetId });
    const wo = render(<rig.App path={`/work-orders/${woId}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("work-order", {}, SLOW);
    expect(await screen.findByTestId("wo-parts", {}, SLOW)).toBeTruthy();
    // the switch flips on another device and syncs in (the page runs its own node over the
    // rig's database: wake its loop to pull)
    await setSettings(rig, { modules: { parts: false } });
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(screen.queryByTestId("wo-parts")).toBeNull(), SLOW);
    wo.unmount();

    render(<rig.App path={`/assets/${assetId}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("asset", {}, SLOW);
    expect(screen.queryByTestId("asset-parts")).toBeNull();
    // and it comes back when the module is on again
    await setSettings(rig, { modules: { parts: true } });
    window.dispatchEvent(new Event("online"));
    expect(await screen.findByTestId("asset-parts", {}, SLOW)).toBeTruthy();
  });

  it("Settings → Modules: the admin's Parts switch writes settings.modules.parts and keeps the other keys", async () => {
    const rig = await createAdminRig(463);
    const org = orgOf(rig);
    // another setting first, so the switch has something to keep
    await rig.node.localWrite({
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings: { anonymous_reports: false } },
    });
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    render(
      <rig.App
        path="/settings/modules"
        routes={<Route path="/settings/modules" element={<ModulesPage />} />}
      />,
    );
    const group = await screen.findByTestId("modules-setting", {}, SLOW);
    const parts = within(group).getByTestId("module-parts") as HTMLInputElement;
    expect(parts.checked).toBe(true);
    expect(parts.disabled).toBe(false);
    expect(group.textContent).toContain("The storeroom: the parts catalog");

    fireEvent.click(parts);
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        // contracts §156.2: the write that creates `modules` pins People reports to what the
        // plant read (on: no `modules` at all), so turning Parts off never changes it
        expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
          anonymous_reports: false,
          modules: { people_reports: true, parts: false },
        }),
      SLOW,
    );
    await waitFor(() => expect(parts.checked).toBe(false));

    fireEvent.click(parts);
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
          anonymous_reports: false,
          modules: { people_reports: true, parts: true },
        }),
      SLOW,
    );
  });

  it("a manager sees the switch but cannot flip it", async () => {
    const rig = await createAdminRig(464, { role: "manager" });
    render(
      <rig.App
        path="/settings/modules"
        routes={<Route path="/settings/modules" element={<ModulesPage />} />}
      />,
    );
    const group = await screen.findByTestId("modules-setting", {}, SLOW);
    expect((within(group).getByTestId("module-parts") as HTMLInputElement).disabled).toBe(true);
  });
});
