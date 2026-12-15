import { render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetServerPlatform } from "../components/SetupContinueNote.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, type FakeCall } from "./admin-rig.tsx";

/** The admin API of a server on `platform`: nobody has a password, one backup exists. */
function serverApi(platform: string) {
  return (call: FakeCall) => {
    if (call.path === "/api/admin/people") {
      return { status: 200, body: { people: [] } };
    }
    if (call.path === "/api/admin/snapshots") {
      return {
        status: 200,
        body: {
          dir: "/d",
          snapshots: [{ name: "a.db", file: "/d/a.db", size: 1, created_at: 1 }],
        },
      };
    }
    // Contracts §45 item 4: the platform decides where the setup continues.
    if (call.path === "/api/admin/server") {
      return { status: 200, body: { version: "0.0.0", instance_id: "01I", epoch: "e", platform } };
    }
    return undefined;
  };
}

describe("Dashboard first-steps checklist (plan 5.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    resetServerPlatform();
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows five steps with lamps for an admin until the setup is completed", async () => {
    const api = serverApi("darwin");
    const rig = await createAdminRig(110, { api });
    render(<rig.App path="/" routes={<Route path="/" element={<DashboardPage />} />} />);
    const list = await screen.findByTestId("setup-checklist");
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    // the stand's org is "Test org" (named) and there are several people; the backup exists
    await waitFor(() => expect(within(list).getByText("3/5")).toBeTruthy());
    expect(within(list).getByText("Name the plant").closest("li")?.getAttribute("data-done")).toBe(
      "1",
    );
    expect(
      within(list).getByText("Set your password").closest("li")?.getAttribute("data-done"),
    ).toBe("0");
    // on macOS the setup itself lives in the desktop app on the server computer
    expect(await within(list).findByText(/LineKeeper Up app on the server computer/)).toBeTruthy();
    expect(within(list).queryByRole("link")).toBeNull();
  });

  // ----- contracts §45 item 4: the server's platform -----
  it("on a Windows server the note names the Assistant and keeps the settings screens and the guide", async () => {
    const rig = await createAdminRig(113, { api: serverApi("win32") });
    render(<rig.App path="/" routes={<Route path="/" element={<DashboardPage />} />} />);
    const list = await screen.findByTestId("setup-checklist");
    const note = await within(list).findByTestId("setup-continue");
    expect(note.getAttribute("data-platform")).toBe("win32");
    // contracts §129 (W6): the installer puts the Assistant in the Start menu
    expect(note.textContent).toContain("Open the LineKeeper Up Assistant from the Start menu");
    expect(note.textContent).not.toContain("app on the server computer");
    const hrefs = within(note)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/settings/organization",
      "/settings/people",
      "/settings/devices",
      "https://github.com/zritel17/linekeeper-up/blob/main/docs/INSTALL.md",
    ]);
    expect(rig.calls.filter((c) => c.path === "/api/admin/server")).toHaveLength(1);
  });

  it("Settings → Organization says the same by platform", async () => {
    const rig = await createAdminRig(114, { api: serverApi("linux") });
    render(
      <rig.App
        path="/settings/organization"
        routes={<Route path="/settings/organization" element={<OrganizationPage />} />}
      />,
    );
    const state = await screen.findByTestId("setup-state");
    const note = await within(state).findByTestId("setup-continue");
    expect(state.textContent).toContain("The first-run setup is not complete.");
    expect(note.getAttribute("data-platform")).toBe("linux");
    expect(within(note).getByRole("link", { name: "People" }).getAttribute("href")).toBe(
      "/settings/people",
    );
    // the address setting on the same page asks the server too; the note asks at most once
    expect(rig.calls.filter((c) => c.path === "/api/admin/server").length).toBeLessThanOrEqual(2);
  });

  it("is absent for a manager and once the org is marked complete", async () => {
    const manager = await createAdminRig(111, { role: "manager" });
    const first = render(
      <manager.App path="/" routes={<Route path="/" element={<DashboardPage />} />} />,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
    expect(await screen.findByTestId("home-counters")).toBeTruthy();
    expect(screen.queryByTestId("setup-checklist")).toBeNull();
    first.unmount();

    const admin = await createAdminRig(112);
    const org = [...admin.authority.store.scan("org")][0];
    await admin.node.localWrite({
      entity: "org",
      entity_id: org?.entity_id ?? "",
      kind: "update",
      payload: { setup_completed_at: 1 },
    });
    await admin.loop.syncNow();
    render(<admin.App path="/" routes={<Route path="/" element={<DashboardPage />} />} />);
    expect(await screen.findByTestId("home-counters")).toBeTruthy();
    expect(screen.queryByTestId("setup-checklist")).toBeNull();
  });
});
