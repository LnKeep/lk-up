// Contracts §95.1 on the rendered app: a page of a module turned off says so (a manager gets the
// way to Settings → Modules, a technician does not); a section of a module leaves the asset page;
// the Settings hub drops the cards of the modules that are off and offers Modules; Settings →
// Modules lists the core and every switch, the admin's switch writes `settings.modules` keeping
// the other keys, and Approvals off clears the approval amount.

import { newOrgModules, ORG_MODULES } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { PmPage } from "../pages/PmPage.tsx";
import { SettingsPage } from "../pages/SettingsPage.tsx";
import { ModulesPage } from "../pages/settings/ModulesPage.tsx";
import { ModuleGate } from "../shell/ModuleGate.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function orgOf(rig: { authority: Rig["authority"] }) {
  const org = [...rig.authority.store.scan("org")][0];
  if (!org) throw new Error("the stand has no org");
  return org;
}

/** The system admin writes `org.settings` (a switch flipped on another device). */
async function setSettings(rig: Rig, settings: Record<string, unknown>): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("org", orgOf(rig).entity_id, "update", { settings }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

const GATED = (
  <Routes>
    <Route
      path="/pm"
      element={
        <ModuleGate>
          <PmPage />
        </ModuleGate>
      }
    />
    <Route path="/settings/modules" element={<h1>Module settings</h1>} />
  </Routes>
);

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  clearSessionToken();
});

describe("module switches (contracts §95.1)", { timeout: 40_000 }, () => {
  it("a page of a module that is off says so; a manager gets the way to Settings → Modules", async () => {
    const tech = await createRig(9501, "technician");
    await setSettings(tech, { modules: newOrgModules() });
    const first = render(<tech.App path="/pm">{GATED}</tech.App>);
    const off = await screen.findByTestId("module-off", {}, SLOW);
    expect(off.getAttribute("data-module")).toBe("pm");
    expect(off.textContent).toContain("Preventive maintenance is turned off for this organization");
    expect(within(off).queryByRole("link")).toBeNull();
    first.unmount();
    clearSessionToken();

    const manager = await createRig(9502, "manager");
    await setSettings(manager, { modules: { pm: false } });
    const second = render(<manager.App path="/pm">{GATED}</manager.App>);
    const link = await screen.findByRole("link", { name: "Turn it on in Settings" }, SLOW);
    expect(link.getAttribute("href")).toBe("/settings/modules");
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "Module settings" })).toBeTruthy();
    second.unmount();

    // on again (absent = on): the page itself
    await setSettings(manager, { modules: { pm: true } });
    render(<manager.App path="/pm">{GATED}</manager.App>);
    await waitFor(() => expect(screen.queryByTestId("module-off")).toBeNull(), SLOW);
  });

  it("the Documents and Meters sections leave the asset page while their modules are off", async () => {
    const rig = await createRig(9503, "technician");
    const { system } = rig.stand;
    const assetId = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("asset", assetId, "create", {
        site_id: SITE_1,
        name: "Press",
        code: "A-0001",
        kind: "machine",
        status: "operational",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const routes = (
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    );
    const on = render(<rig.App path={`/assets/${assetId}`}>{routes}</rig.App>);
    await screen.findByTestId("asset", {}, SLOW);
    expect(screen.getByRole("heading", { level: 2, name: "Documents" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Meters" })).toBeTruthy();
    on.unmount();

    await setSettings(rig, { modules: { documents: false, meters: false } });
    render(<rig.App path={`/assets/${assetId}`}>{routes}</rig.App>);
    await screen.findByTestId("asset", {}, SLOW);
    await waitFor(() =>
      expect(screen.queryByRole("heading", { level: 2, name: "Documents" })).toBeNull(),
    );
    expect(screen.queryByRole("heading", { level: 2, name: "Meters" })).toBeNull();
    // the core stays
    expect(screen.getByRole("heading", { level: 2, name: "Work orders" })).toBeTruthy();
  });

  it("the Settings hub of a new plant offers Modules and none of the cards of modules that are off", async () => {
    const rig = await createAdminRig(9504);
    const org = orgOf(rig);
    await rig.node.localWrite({
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: { settings: { modules: newOrgModules() } },
    });
    await rig.loop.syncNow();
    render(
      <rig.App path="/settings" routes={<Route path="/settings" element={<SettingsPage />} />} />,
    );
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    await waitFor(() => expect(within(nav).queryByRole("link", { name: /^Teams/ })).toBeNull());
    expect(within(nav).getByRole("link", { name: /^Modules/ })).toBeTruthy();
    for (const name of ["Skills", "Shifts", "Vendors", "Asset templates"]) {
      expect(within(nav).queryByRole("link", { name: new RegExp(`^${name}`) }), name).toBeNull();
    }
    // the core's and the always-there cards stay
    for (const name of ["Organization", "Categories", "People", "Templates"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(`^${name}`) }), name).toBeTruthy();
    }
    expect(screen.queryByTestId("settings-my-certificates")).toBeNull();
  });

  it("Settings → Modules: the core and every switch; the admin's switch keeps the other keys, Approvals off clears the amount", async () => {
    const rig = await createAdminRig(9505);
    const org = orgOf(rig);
    await rig.node.localWrite({
      entity: "org",
      entity_id: org.entity_id,
      kind: "update",
      payload: {
        settings: {
          anonymous_reports: false,
          approval_over: 500,
          modules: { ...newOrgModules(), approvals: true },
        },
      },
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
    expect(within(group).getByTestId("module-core").textContent).toContain("Always on");
    for (const key of ORG_MODULES) {
      const box = within(group).getByTestId(`module-${key}`) as HTMLInputElement;
      expect(box.disabled, key).toBe(false);
      // every switch has its line
      expect(box.getAttribute("aria-describedby"), key).toBeTruthy();
    }
    await waitFor(() =>
      expect((within(group).getByTestId("module-approvals") as HTMLInputElement).checked).toBe(
        true,
      ),
    );
    const pm = within(group).getByTestId("module-pm") as HTMLInputElement;
    expect(pm.checked).toBe(false);

    fireEvent.click(pm);
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
          anonymous_reports: false,
          approval_over: 500,
          modules: { ...newOrgModules(), approvals: true, pm: true },
        }),
      SLOW,
    );
    await waitFor(() => expect(pm.checked).toBe(true));

    fireEvent.click(within(group).getByTestId("module-approvals"));
    window.dispatchEvent(new Event("online"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("org", org.entity_id)?.fields.settings).toEqual({
          anonymous_reports: false,
          modules: { ...newOrgModules(), pm: true },
        }),
      SLOW,
    );
  });

  it("a manager reads the switches but cannot flip them", async () => {
    const rig = await createAdminRig(9506, { role: "manager" });
    render(
      <rig.App
        path="/settings/modules"
        routes={<Route path="/settings/modules" element={<ModulesPage />} />}
      />,
    );
    const group = await screen.findByTestId("modules-setting", {}, SLOW);
    for (const key of ORG_MODULES) {
      expect((within(group).getByTestId(`module-${key}`) as HTMLInputElement).disabled, key).toBe(
        true,
      );
    }
    expect(group.textContent).toContain("Only an administrator turns modules on and off.");
  });
});
